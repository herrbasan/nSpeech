"""Supertonic 3 TTS Engine Adapter.

On-device ONNX TTS: four CPU sessions (duration predictor, text encoder, flow
vector estimator, vocoder) plus fixed speaker-style JSON files. 99M params,
~380 MB of weights, no GPU, no clone step — see docs/providers/supertonic.md.

Pipeline is a port of the archive's own `py/helper.py` (MIT). The four details
that are easy to get wrong and are NOT obvious from the model files:

  * Text is wrapped in literal `<lang>…</lang>` tags by the *text processor*,
    not by the language being "passed to the model". An unknown code is an
    error, `na` is the model's own language-agnostic mode.
  * `speed` divides the predicted duration — it is not a playback rate. It
    therefore changes both the pacing and the latent length.
  * The noise latent is drawn fresh per chunk (`np.random.randn`), so the same
    text is never byte-identical twice. The archive exposes no seed.
  * Native output is 44.1 kHz. nSpeech's worker contract is 24 kHz mono float32,
    so every chunk is resampled 80/147 (exact rational ratio, no drift).
"""
import json
import os
import re
from pathlib import Path
from typing import Generator, Tuple, Dict, Any
from unicodedata import normalize

import numpy as np
import onnxruntime as ort
import torch
from scipy.signal import resample_poly

from nspeech import config
from nspeech.logger import info

# Language codes accepted by the model. `na` is the language-agnostic mode; the
# other 31 select the language tag written into the text.
LANGUAGES = frozenset({
    "en", "ko", "ja", "ar", "bg", "cs", "da", "de", "el", "es", "et", "fi",
    "fr", "hi", "hr", "hu", "id", "it", "lt", "lv", "nl", "pl", "pt", "ro",
    "ru", "sk", "sl", "sv", "tr", "uk", "vi", "na",
})

# Sentence boundary, with the archive's abbreviation guards. Their chunker also
# re-splits on paragraph breaks first, which is what keeps headings sane.
_SENTENCE_SPLIT = re.compile(
    r"(?<!Mr\.)(?<!Mrs\.)(?<!Ms\.)(?<!Dr\.)(?<!Prof\.)(?<!Sr\.)(?<!Jr\.)"
    r"(?<!Ph\.D\.)(?<!etc\.)(?<!e\.g\.)(?<!i\.e\.)(?<!vs\.)(?<!Inc\.)"
    r"(?<!Ltd\.)(?<!Co\.)(?<!Corp\.)(?<!St\.)(?<!Ave\.)(?<!Blvd\.)"
    r"(?<!\b[A-Z]\.)(?<=[.!?])\s+"
)

_EMOJI = re.compile(
    "[\U0001f600-\U0001f64f\U0001f300-\U0001f5ff\U0001f680-\U0001f6ff"
    "\U0001f700-\U0001f77f\U0001f780-\U0001f7ff\U0001f800-\U0001f8ff"
    "\U0001f900-\U0001f9ff\U0001fa00-\U0001fa6f\U0001fa70-\U0001faff"
    "\u2600-\u26ff\u2700-\u27bf\U0001f1e6-\U0001f1ff]+"
)

_SYMBOLS = {
    "\u2013": "-", "\u2011": "-", "\u2014": "-", "_": " ",
    "\u201c": '"', "\u201d": '"', "\u2018": "'", "\u2019": "'",
    "\u00b4": "'", "`": "'", "[": " ", "]": " ", "|": " ", "/": " ",
    "#": " ", "\u2192": " ", "\u2190": " ",
}
# Zero-width characters carry no spoken content, and the checkpoint has no id for
# them — without this pass a text pasted from a browser or a PDF is refused.
_ZERO_WIDTH = re.compile("[\u200b-\u200d\u2060\ufeff]")
_EXPRESSIONS = {"@": " at ", "e.g.,": "for example, ", "i.e.,": "that is, "}


class SupertonicAdapter:
    """TTS engine adapter for Supertonic 3 (ONNX, CPU)."""

    engine_name = "supertonic"
    DEFAULT_VOICE = "M1"
    DEFAULT_STEPS = 8
    DEFAULT_SPEED = 1.05
    NATIVE_SR = 44100
    OUT_SR = 24000

    #: The open-weight release publishes no speaker encoder, so a reference
    #: recording cannot become a style. The worker refuses clone/preview before
    #: it writes anything, instead of leaving a wav that would then be listed as
    #: a "cloned" voice it could never synthesise.
    supports_cloning = False

    def __init__(self):
        model_root = Path(config.NSPEECH_MODEL_DIR) / "supertonic-3"
        self.onnx_dir = model_root / "onnx"
        self.style_dir = model_root / "voice_styles"
        self.custom_style_dir = Path(config.NSPEECH_VOICE_DIR)
        if not (self.onnx_dir / "vector_estimator.onnx").exists():
            raise FileNotFoundError(
                f"Supertonic weights not found in {self.onnx_dir}. "
                f"Run: python scripts/fetch-supertonic.py "
                f"(the archive lives at huggingface.co/supertone-oss-archive/supertonic-3)."
            )

        cfgs = json.loads((self.onnx_dir / "tts.json").read_text(encoding="utf-8"))
        self._base_chunk_size = cfgs["ae"]["base_chunk_size"]
        self._chunk_compress_factor = cfgs["ttl"]["chunk_compress_factor"]
        self._latent_dim = cfgs["ttl"]["latent_dim"]
        self._indexer = json.loads(
            (self.onnx_dir / "unicode_indexer.json").read_text(encoding="utf-8")
        )

        # Thread count: ONNX's default is one thread per physical core, which
        # oversubscribes this model's small per-step matmuls. Measured on a
        # 16-core Ryzen 9 5950X at 8 steps: 8 threads 6.97x real-time vs 6.12x
        # for the default (quiet machine); 32 threads is always worse (4.99x
        # quiet, 4.09x loaded). Under background load the 8-vs-default gap
        # closes, so 8 is a ceiling rather than a win. See
        # scripts/probe-supertonic.py --threads.
        threads = int(os.environ.get(
            "NSPEECH_SUPERTONIC_THREADS", str(min(8, os.cpu_count() or 8))
        ))
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        providers = ["CPUExecutionProvider"]

        def session(name: str) -> ort.InferenceSession:
            return ort.InferenceSession(str(self.onnx_dir / name), opts, providers=providers)

        self._dp = session("duration_predictor.onnx")
        self._text_enc = session("text_encoder.onnx")
        self._vector_est = session("vector_estimator.onnx")
        self._vocoder = session("vocoder.onnx")

        self._styles: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        self.current_voice = self.DEFAULT_VOICE
        info("supertonic loaded", meta={
            "threads": threads,
            "voices": len(self._style_names()),
        }, category="supertonic")

    # ── styles ──────────────────────────────────────────────────────────

    def _style_names(self) -> list:
        """Style ids from the model snapshot plus any dropped in the engine's voice dir.

        A style is a 292 KB JSON of two tensors — nothing ties it to the model
        directory, and `venv/supertonic/voices/` is where an operator can add one
        without writing inside the model snapshot (the same directory the server
        already creates per engine).
        """
        names = {p.stem for p in self.style_dir.glob("*.json")}
        names |= {p.stem for p in self.custom_style_dir.glob("*.json")}
        return sorted(names)

    def _style_path(self, voice_name: str) -> Path:
        custom = self.custom_style_dir / f"{voice_name}.json"
        if custom.exists():
            return custom
        return self.style_dir / f"{voice_name.upper()}.json"

    def load_voice(self, voice_name: str) -> None:
        """Resolve a style JSON into the (ttl, dp) tensor pair used per request.

        Built-in styles are upper-case ids (`M1`); an imported style keeps its
        filename, so the id is matched verbatim first and only then case-folded.
        """
        name = voice_name or self.DEFAULT_VOICE
        if name in self._styles:
            self.current_voice = name
            return
        path = self._style_path(name)
        if not path.exists():
            name = name.upper()
            path = self._style_path(name)
        if not path.exists():
            raise FileNotFoundError(
                f"Supertonic voice {voice_name!r} not found. Available: "
                f"{', '.join(self._style_names())}"
            )
        payload = json.loads(path.read_text(encoding="utf-8"))
        ttl_dims = payload["style_ttl"]["dims"]
        dp_dims = payload["style_dp"]["dims"]
        ttl = np.array(payload["style_ttl"]["data"], dtype=np.float32).reshape(
            ttl_dims[1], ttl_dims[2]
        )[None]
        dp = np.array(payload["style_dp"]["data"], dtype=np.float32).reshape(
            dp_dims[1], dp_dims[2]
        )[None]
        self._styles[name] = (ttl, dp)
        self.current_voice = name

    def list_voices(self) -> list:
        """Speaker styles, marked by where they came from.

        The ten in the model snapshot are the engine's own catalog (`builtin`);
        a style dropped into the voice dir is a trained/imported voice, so it
        reports as `cloned` and a client can filter the two apart.
        """
        voices = []
        for name in self._style_names():
            from_snapshot = (self.style_dir / f"{name.upper()}.json").exists()
            voices.append({
                "voice_id": name,
                "name": name,
                "category": "builtin" if from_snapshot else "cloned",
                "voice_type": "builtin" if from_snapshot else "cloned",
            })
        return voices

    def clone(self, audio_path: str, voice_name: str, **kwargs) -> Dict[str, Any]:
        """The open-weight release ships fixed speaker styles only.

        Supertonic's voice cloning lived in the hosted Voice Builder service,
        which stopped issuing voice-style JSONs on 2026-08-31 when the project
        was archived. Refusing is the honest failure: a saved style JSON from a
        Voice Builder export is the only path to a custom voice, and it is
        already a JSON file — drop it in voice_styles/ rather than cloning.
        """
        raise NotImplementedError(
            "Supertonic has no local voice cloning. Place a Voice Builder style "
            f"JSON in {self.style_dir} and use its filename as the voice id."
        )

    # ── text ────────────────────────────────────────────────────────────

    @staticmethod
    def _chunk(text: str, language: str) -> list:
        """Split into ~200-char sentence groups.

        The archive's own chunker targets 300 chars; smaller groups are what the
        streaming contract wants, because the first group is the first audio the
        client hears. CJK gets 100 (the archive caps ko/ja at 120).
        """
        hard_cap = 120 if language in ("ko", "ja") else 300
        target = 100 if language in ("ko", "ja") else 200

        chunks = []
        for paragraph in re.split(r"\n\s*\n+", text.strip()):
            paragraph = paragraph.strip()
            if not paragraph:
                continue
            current = ""
            for sentence in _SENTENCE_SPLIT.split(paragraph):
                sentence = sentence.strip()
                if not sentence:
                    continue
                if len(sentence) > hard_cap:
                    for part in _hard_split(sentence, target):
                        if current:
                            chunks.append(current)
                            current = ""
                        chunks.append(part)
                    continue
                if current and len(current) + 1 + len(sentence) > target:
                    chunks.append(current)
                    current = sentence
                else:
                    current = f"{current} {sentence}".strip()
            if current:
                chunks.append(current)
        return chunks or [text.strip()]

    def _encode(self, text: str, language: str) -> Tuple[np.ndarray, np.ndarray]:
        """Port of the archive's UnicodeProcessor: NFKD, symbol pass, lang tags."""
        text = normalize("NFKD", text)
        text = _EMOJI.sub("", text)
        text = _ZERO_WIDTH.sub("", text)
        for src, dst in _SYMBOLS.items():
            text = text.replace(src, dst)
        text = re.sub(r"[\u2665\u2606\u2661\u00a9\\]", "", text)
        for src, dst in _EXPRESSIONS.items():
            text = text.replace(src, dst)
        for pattern in (r" ,", r" \.", r" !", r" \?", r" ;", r" :", r" '"):
            text = re.sub(pattern, pattern[-1], text)
        while '""' in text:
            text = text.replace('""', '"')
        while "''" in text:
            text = text.replace("''", "'")
        text = re.sub(r"\s+", " ", text).strip()
        if not re.search(r"[.!?;:,'\"')\]}…。」』】〉》›»]$", text):
            text += "."
        tagged = f"<{language}>{text}</{language}>"

        values = [ord(c) for c in tagged]
        ids = []
        for char, value in zip(tagged, values):
            mapped = self._indexer[value] if value < len(self._indexer) else -1
            if mapped < 0:
                raise ValueError(
                    f"Supertonic has no symbol for {char!r} (U+{value:04X}) — "
                    f"it would be fed to the model as an invalid id. Clean the "
                    f"text (extra_body.clean) or use a different engine."
                )
            ids.append(mapped)
        ids = np.array(ids, dtype=np.int64)
        mask = (np.arange(len(ids), dtype=np.int64)[None, :]
                < np.array([len(ids)], dtype=np.int64)[:, None]).astype(np.float32)
        return ids[None], mask.reshape(1, 1, -1)

    # ── inference ───────────────────────────────────────────────────────

    def _infer(self, text: str, language: str, ttl: np.ndarray, dp: np.ndarray,
               total_step: int, speed: float) -> np.ndarray:
        text_ids, text_mask = self._encode(text, language)
        duration = self._dp.run(None, {
            "text_ids": text_ids, "style_dp": dp, "text_mask": text_mask,
        })[0] / speed
        text_emb = self._text_enc.run(None, {
            "text_ids": text_ids, "style_ttl": ttl, "text_mask": text_mask,
        })[0]

        wav_len = float(np.max(duration)) * self.NATIVE_SR
        wav_lengths = (duration * self.NATIVE_SR).astype(np.int64)
        latent_size = self._base_chunk_size * self._chunk_compress_factor
        latent_len = int(np.ceil(wav_len / latent_size))
        latent = np.random.randn(
            1, self._latent_dim * self._chunk_compress_factor, latent_len
        ).astype(np.float32)
        latent_lengths = (wav_lengths + latent_size - 1) // latent_size
        latent_mask = (
            np.arange(latent_len, dtype=np.int64)[None, :]
            < latent_lengths[:, None]
        ).astype(np.float32).reshape(-1, 1, latent_len)
        latent *= latent_mask

        total_step_np = np.array([total_step], dtype=np.float32)
        for step in range(total_step):
            latent = self._vector_est.run(None, {
                "noisy_latent": latent,
                "text_emb": text_emb,
                "style_ttl": ttl,
                "text_mask": text_mask,
                "latent_mask": latent_mask,
                "current_step": np.array([step], dtype=np.float32),
                "total_step": total_step_np,
            })[0]

        wav = self._vocoder.run(None, {"latent": latent})[0]
        return wav[0]

    def generate(self, text: str, **kwargs) -> Generator[Tuple[torch.Tensor, bool], None, None]:
        """Synthesize chunk by chunk, yielding 24 kHz mono float32.

        Each chunk is one full flow-matching pass, so the first chunk is the
        first audio — no need to wait for the whole text.
        """
        voice_name = kwargs.get("voice_name") or self.current_voice
        if not voice_name or voice_name == "default":
            voice_name = self.current_voice or self.DEFAULT_VOICE
        self.load_voice(voice_name)
        ttl, dp = self._styles[self.current_voice]

        language = (kwargs.get("language") or "na").lower()
        if language not in LANGUAGES:
            raise ValueError(
                f"Supertonic does not support language {language!r}. "
                f"Supported: {', '.join(sorted(LANGUAGES))}"
            )

        speed = kwargs.get("speed")
        speed = self.DEFAULT_SPEED if speed is None else float(speed)
        if speed <= 0:
            raise ValueError(f"speed must be positive, got {speed}")

        total_step = kwargs.get("total_step", self.DEFAULT_STEPS)
        total_step = int(total_step)
        if not 1 <= total_step <= 128:
            raise ValueError(f"total_step must be 1..128, got {total_step}")

        chunks = self._chunk(text, language)
        info("supertonic synthesize", meta={
            "voice": self.current_voice,
            "language": language,
            "speed": speed,
            "total_step": total_step,
            "chars": len(text),
            "chunks": len(chunks),
        }, category="supertonic")

        for index, chunk in enumerate(chunks):
            is_final = index == len(chunks) - 1
            wav = self._infer(chunk, language, ttl, dp, total_step, speed)
            pcm = resample_poly(wav, 80, 147).astype(np.float32)
            pcm = _limit_peak(_trim_edges(pcm, self.OUT_SR))
            yield torch.from_numpy(pcm), is_final

    # ── lifecycle ───────────────────────────────────────────────────────

    def is_loaded(self) -> bool:
        return getattr(self, "_vocoder", None) is not None

    def unload(self) -> None:
        self._dp = None
        self._text_enc = None
        self._vector_est = None
        self._vocoder = None
        self._styles.clear()


def _trim_edges(pcm: np.ndarray, sample_rate: int,
                head_guard_ms: int = 20, tail_keep_ms: int = 250) -> np.ndarray:
    """Cut the model's built-in edge silence down to a natural join.

    Measured on this engine: every chunk opens with ~600 ms of silence and closes
    with ~700-800 ms. Back-to-back chunks (which is what the worker's PCM stream
    is — there is no assembly step downstream) would therefore carry ~1.3 s dead
    air at every join plus 600 ms before the first word. Trimming to a 20 ms head
    guard and a 250 ms tail keeps the inter-chunk pause near 270 ms.

    Threshold and 20 ms window are the ones measured in server/dialogue-audio.js
    (RMS < 0.008), so both paths agree on what "silence" means.
    """
    window = max(1, int(0.02 * sample_rate))
    frames = len(pcm) // window
    if frames < 3:
        return pcm
    rms = np.sqrt(np.mean(pcm[: frames * window].reshape(frames, window) ** 2, axis=1))
    loud = np.nonzero(rms > 0.008)[0]
    if not len(loud):
        return pcm

    start = max(0, loud[0] * window - int(head_guard_ms / 1000 * sample_rate))
    end = min(len(pcm), (loud[-1] + 1) * window + int(tail_keep_ms / 1000 * sample_rate))
    trimmed = pcm[start:end].copy()

    fade = min(int(0.005 * sample_rate), len(trimmed) // 2)
    if fade:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        trimmed[:fade] *= ramp
        trimmed[-fade:] *= ramp[::-1]
    return trimmed


def _limit_peak(pcm: np.ndarray, ceiling: float = 0.95) -> np.ndarray:
    """Scale down a chunk that exceeds full scale.

    The ten shipped styles peak around 0.4-0.6, but the free trained
    collections are mastered far hotter — measured up to 1.5 on eight of the
    fourteen imported styles. `audio_formats._soft_limit` does not guarantee
    output <= 1.0 (a 1.5 peak comes back at 1.14), so without this the int16
    cast overflows and the result distorts. Same threshold and formula as the
    F5 adapter, which hit the same problem with BigVGAN.
    """
    peak = float(np.abs(pcm).max()) if pcm.size else 0.0
    if peak > ceiling:
        return pcm * (ceiling / peak)
    return pcm


def _hard_split(sentence: str, target: int) -> list:
    """Break a sentence that no boundary rule can cut, preferring commas."""
    parts = []
    current = ""
    for piece in re.split(r"(?<=,)\s+", sentence):
        if len(piece) <= target:
            if current and len(current) + 1 + len(piece) > target:
                parts.append(current)
                current = piece
            else:
                current = f"{current} {piece}".strip()
            continue
        if current:
            parts.append(current)
            current = ""
        words = piece.split(" ")
        for word in words:
            if current and len(current) + 1 + len(word) > target:
                parts.append(current)
                current = word
            else:
                current = f"{current} {word}".strip()
    if current:
        parts.append(current)
    return parts
