"""
F5-TTS Engine Adapter

Flow-matching + Diffusion Transformer TTS from SWivid (Shanghai AI Lab).
Non-autoregressive — no hallucination/repetition risk. Natural prosody from
flow-matching architecture. Zero-shot voice cloning from 5-15s reference audio.

Output: 24kHz mono (matches nSpeech standard — no resampling needed).

Voice model: all voices are reference-audio-based (ref wav + transcript).
No native voice catalog. The "voice" is a directory containing:
  <voice_name>.wav        — reference audio (5-15s)
  <voice_name>.f5tts.txt  — transcript of the reference audio

STREAMING generate(): text is split with the library's own chunk_text()
(~135-char batches on sentence boundaries), all batches are submitted to the
ThreadPoolExecutor upfront (GPU-parallel, same speed as the batch path), and
each batch is yielded the moment it completes — cross-faded against the held
back tail of the previous batch. First audio after ~1 batch (~1-2s) instead
of after the full render.
"""
import gc
import os
import re
import time
from pathlib import Path
from typing import Tuple, Generator, Dict, Any

import torch
import torchaudio
import numpy as np
from nspeech import config
from nspeech.logger import info as log_info
from f5_tts.model.utils import seed_everything

# ── Language detection (en ↔ de) ───────────────────────────────────────────
# English is F5's base model, so German is the special case: it runs only when
# German evidence forms a strict majority. Four signals, in decreasing weight:
#
#   1. umlaut/ß occurrence, +2 each — absent from native English, present in
#      English text that quotes German (Übermensch, Straße), so weighted rather
#      than decisive.
#   2. function-word hits, +1 each — closed, hand-written lists. Only words
#      that are unambiguous in one language may appear; the overlap check at
#      the bottom of this block fails the import if that invariant breaks.
#      Homographs (in, an, am, so, also, will, was, war, hat, man, fast, bald,
#      halt, tag, kind, …) are excluded from BOTH lists: they carry no signal
#      and a wrong list membership biases every render.
#   3. German-only morphology, +1 per token — -ung/-keit/-heit/-schaft/-lich/
#      -isch/-tät/-iert… The English list carries no morphology: one-sided
#      evidence is correct under a "tie → English" policy.
#   4. mid-sentence capitalised nouns, +2 when they are ≥40% of the eligible
#      tokens (min 2). German capitalises nouns; English only does in titles,
#      where signal 2 usually already has the answer.
#
# The first 200 characters are scored twice. The opening sentence is what
# establishes a document's language, and a German paragraph that quotes a
# longer English passage must not be flipped by the quote.
#
# This replaced a 25/32-word scorer whose failure mode was silence: a short
# German line ("Wir starten jetzt.") matched nothing, scored 0–0, and fell to
# English — the German checkpoint rendered English phonetics. Measured before
# rewriting: 6 of 18 realistic inputs misrouted, 5 of them the 0–0 shape.
_DE_WORDS = frozenset((
    # determiners, pronouns
    "der die das den dem des ich du er sie es wir ihr mich dich sich uns euch "
    "mir dir ihm ihnen mein meine meiner meines dein deine deiner sein seine seiner "
    "unser unsere euer eure ein eine einen einem einer eines "
    # conjunctions and particles
    "und oder aber denn sondern doch dass wenn weil ob als wie damit obwohl "
    "während bevor nachdem seitdem "
    # negation
    "nicht kein keine keinen keinem keiner nichts nie niemals "
    # copulas and auxiliaries ('war' and 'hat' are English words too — excluded;
    # 'waren'/'hatte'/'haben' are not)
    "ist sind waren sein bist seid gewesen wird werden wurde wurden worden "
    "habe haben hast habt hatte hatten gehabt "
    # modals ('will' is an English modal — excluded)
    "kann können konnte konnten muss müssen musste mussten soll sollen sollte sollten "
    "wollen wollte wollten darf dürfen durfte durften mag mögen "
    # adverbs
    "auch noch schon nur sehr mehr meist oft immer wieder gern gerne hier dort "
    "dann jetzt heute gestern morgen sofort gleich bereits "
    # prepositions ('in', 'an', 'am', 'so' are English words too — excluded)
    "für über unter durch gegen ohne um ab aus bei mit nach von zu zum zur vom "
    "beim im ans ins auf hinter neben zwischen vor trotz wegen während seit bis "
    # question words
    "wer wo wann warum wieso weshalb welche welcher welches welchen "
    # quantity
    "jemand niemand etwas alles viele wenige einige mehrere "
    "ja nein eins zwei drei vier fünf sechs sieben acht neun zehn hundert tausend"
).split())
_EN_WORDS = frozenset((
    # determiners, pronouns
    "the a and or but if then than that this these those there here where when "
    "what which who whom whose why how i you he she it we they me him her us them "
    "my your his its our their mine yours ours theirs "
    # copulas and auxiliaries
    "is are were be been being do does did done have has had having "
    # modals
    "would shall should can could may might must "
    # negation and adverbs
    "not no nor never always often sometimes usually again still already yet soon "
    "now today tomorrow yesterday "
    # prepositions
    "of to on at by for with without from into over under between among through "
    "during before after above below about against along across behind beyond "
    "near since until upon within "
    # quantifiers and connectives
    "as such very more most much many few little some any all each every both "
    "either neither other another same own yes maybe perhaps however therefore "
    "because while although though unless whether "
    # numbers and greeting words
    "two three four five six seven eight nine ten first second next last "
    "hello thanks please sorry ok"
).split())

_overlap = _DE_WORDS & _EN_WORDS
if _overlap:
    # A word in both lists scores for both sides and decides nothing — it is
    # a data bug, not a runtime condition.
    raise RuntimeError(f"language word lists overlap: {sorted(_overlap)}")


def _by_length(words):
    """Length-bucketed index: a fuzzy match only looks at words whose length is
    within one, so a 2000-token text does not compare against the whole list."""
    index = {}
    for word in words:
        index.setdefault(len(word), []).append(word)
    return {length: tuple(bucket) for length, bucket in index.items()}


_DE_BY_LEN = _by_length(_DE_WORDS)
_EN_BY_LEN = _by_length(_EN_WORDS)


def _within_one(a: str, b: str) -> bool:
    """True when a and b differ by at most one edit (substitution, insertion or
    deletion). Taken from the spell checker's `spell@auto` gate
    (onnx-wrapper/manager.js), hardened there after a dialect test — typos
    target exactly the words a language gate reads, so exact matching alone
    under-votes on text that came out of a keyboard."""
    if abs(len(a) - len(b)) > 1:
        return False
    if len(a) == len(b):
        return sum(1 for x, y in zip(a, b) if x != y) <= 1
    shorter, longer = (a, b) if len(a) < len(b) else (b, a)
    i = j = 0
    skipped = False
    while i < len(shorter) and j < len(longer):
        if shorter[i] == longer[j]:
            i += 1
            j += 1
        elif skipped:
            return False
        else:
            skipped = True
            j += 1
    return True


def _fuzzy_hit(token: str, index) -> bool:
    for length in (len(token) - 1, len(token), len(token) + 1):
        for word in index.get(length, ()):
            if _within_one(token, word):
                return True
    return False


_UMLAUTS = ("ä", "ö", "ü", "ß")
_UMLAUT_WEIGHT = 2
_HEAD_CHARS = 200

# German-only suffixes with the token length below which they fire. The length
# guards keep English look-alikes out: "sung"/"clung"/"young" (5) never reach
# the -ung rule, "kitchen" never reaches a -chen rule (which is not used).
_DE_SUFFIXES = (
    ("ungen", 8), ("ung", 7), ("keiten", 9), ("keit", 8), ("heiten", 9),
    ("heit", 8), ("schaften", 10), ("schaft", 9), ("liche", 7), ("licher", 8),
    ("liches", 8), ("lich", 6), ("ische", 7), ("ischer", 8), ("isches", 8),
    ("isch", 6), ("itäten", 8), ("ität", 7), ("ierung", 9), ("ierten", 9),
    ("ierte", 8), ("ieren", 7), ("iert", 6),
)

# Letters only: digits, markup and every punctuation mark are dropped, so
# "**der**", "„der", "(der)" and "der:" all yield the same token. An internal
# apostrophe is kept (English contractions).
_TOKEN_RE = re.compile(r"[^\W\d_]+(?:['’][^\W\d_]+)*")
_SENTENCE_RE = re.compile(r"[^.!?\n]+")


def _is_noun_capitalised(token: str) -> bool:
    """Capitalised but not ALL-CAPS: German capitalises nouns, every language
    capitalises sentence starts and acronyms, so only this shape counts."""
    return token[0].isupper() and not token.isupper()


def _score_span(span: str) -> Tuple[int, int]:
    """German and English evidence in one span of text."""
    low = span.lower()
    de = sum(low.count(c) for c in _UMLAUTS) * _UMLAUT_WEIGHT
    en = 0
    for token in _TOKEN_RE.findall(low):
        # Exact stopword hit = 2 points, not 1: a handful of function words
        # must outweigh the noise from names and loanwords. The weighting and
        # the fuzzy rule are taken from the spell checker's `spell@auto` gate.
        if token in _DE_WORDS:
            de += 2
        elif token in _EN_WORDS:
            en += 2
        elif any(len(token) >= floor and token.endswith(suffix)
                 for suffix, floor in _DE_SUFFIXES):
            de += 1
        elif 4 <= len(token) <= 12:
            # A misspelled function word still votes — for the spell checker
            # this is the difference between routing correctly and not.
            # 3-letter tokens are excluded: "her" (en) sits one edit from
            # "der" (de), and short function words collide across languages.
            if _fuzzy_hit(token, _DE_BY_LEN):
                de += 1
            if _fuzzy_hit(token, _EN_BY_LEN):
                en += 1

    capitalised = eligible = 0
    heading = False
    for sentence in _SENTENCE_RE.findall(span):
        raw = _TOKEN_RE.findall(sentence)
        # [1:] — the first token of a sentence is capitalised in both languages.
        for token in raw[1:]:
            if len(token) < 3:
                continue
            eligible += 1
            if _is_noun_capitalised(token):
                capitalised += 1
        long_tokens = [t for t in raw if len(t) >= 3]
        # A heading in German noun style capitalises every content word
        # ("Kapitel, Abschnitt, Anhang") — short strings never reach the ratio
        # rule below, because they have too few non-initial tokens.
        if len(long_tokens) >= 2 and all(_is_noun_capitalised(t) for t in long_tokens):
            heading = True
    if heading:
        de += 2
    elif eligible >= 2 and capitalised / eligible >= 0.4:
        de += 2

    return de, en


def score_language(text: str) -> Dict[str, float]:
    """Language evidence for `text` — the numbers behind the verdict, so a
    misroute can be diagnosed from the log instead of guessed at."""
    de, en = _score_span(text)
    if len(text) > _HEAD_CHARS:
        head_de, head_en = _score_span(text[:_HEAD_CHARS])
        de += head_de
        en += head_en
    return {"de": de, "en": en}


def detect_language(text: str) -> str:
    """Detect 'de' vs 'en' for narration text. Default is ENGLISH: the German
    checkpoint only runs when German evidence forms a strict majority — a tie,
    an empty scan, or unparseable-in-both text (numbers, names) is English."""
    scores = score_language(text)
    return "de" if scores["de"] > scores["en"] else "en"


def resolve_voice_name(kwargs: dict, lang: str) -> str:
    """Pick the reference voice for a request.

    An explicit voice always wins. Otherwise the server's per-language default
    (`voice_by_language`, filled from defaults.json) applies to the DETECTED
    language — which is why this cannot happen in Node: the language is only
    known here, after routing. With neither, the 'default' sentinel stands and
    the adapter's own default reference is used.

    Same dual read as resolve_language: the worker flattens extra_body into the
    generate kwargs, in-process callers pass the extra_body dict.
    """
    voice = kwargs.get("voice_name")
    if voice is None:
        voice = (kwargs.get("extra_body") or {}).get("voice_name")
    if voice and voice != "default":
        return voice
    by_lang = kwargs.get("voice_by_language")
    if by_lang is None:
        by_lang = (kwargs.get("extra_body") or {}).get("voice_by_language")
    if isinstance(by_lang, dict):
        picked = by_lang.get(lang)
        if isinstance(picked, str) and picked.strip():
            return picked
    return "default"


def resolve_language(kwargs: dict, text: str) -> str:
    """Route a request to a checkpoint: explicit language wins, else detect.

    Reads the language the worker actually delivers — worker_routes.py merges
    extra_body into the generate kwargs (top-level 'language'), so the old
    kwargs['extra_body'] read never saw an explicit language through the
    server and silently fell back to detection. The extra_body dict form is
    kept for in-process callers (smoke scripts call the adapter directly).

    Contract (API_REFERENCE.md): 'de'/'en' pin the checkpoint, 'auto'/None
    detect from the text. Anything else raises — an unknown code used to
    silently load a second base checkpoint (~1.4GB VRAM per unknown code)
    and render English phonetics for a language the model doesn't speak.
    """
    lang = kwargs.get("language")
    if lang is None:
        lang = (kwargs.get("extra_body") or {}).get("language")
    if lang is None or (isinstance(lang, str) and lang.strip().lower() in ("", "auto")):
        scores = score_language(text)
        detected = "de" if scores["de"] > scores["en"] else "en"
        # The decision is logged with its evidence: a misroute used to be
        # invisible (the render simply sounded wrong, with nothing in the log
        # naming the checkpoint or the score behind it).
        log_info("language detected", meta={
            "lang": detected,
            "de": scores["de"],
            "en": scores["en"],
            "chars": len(text),
            "sample": text[:80].replace("\n", " "),
        })
        return detected
    if not isinstance(lang, str):
        raise ValueError(f"language must be 'de', 'en' or 'auto', got {type(lang).__name__}")
    norm = lang.strip().lower()
    if norm not in ("en", "de"):
        raise ValueError(
            f"F5-TTS speaks English and German only — language '{lang}' is not "
            "supported (use 'en', 'de' or 'auto')"
        )
    return norm



def _ensure_bigvgan_config(model_name: str) -> None:
    """Create configs/<model>.yaml for bigvgan variants when the installed
    f5_tts version doesn't ship it (identical to F5TTS_Base.yaml with
    mel_spec_type: bigvgan). Self-heals after a venv reinstall."""
    import f5_tts.api
    cfg_path = Path(f5_tts.api.__file__).parent / "configs" / f"{model_name}.yaml"
    if cfg_path.exists():
        return
    base = cfg_path.parent / "F5TTS_Base.yaml"
    text = base.read_text(encoding="utf-8")
    patched = text.replace("mel_spec_type: vocos", "mel_spec_type: bigvgan")
    if patched == text:
        raise RuntimeError(f"F5TTS_Base.yaml does not contain 'mel_spec_type: vocos' — cannot derive {model_name}.yaml")
    cfg_path.write_text(patched, encoding="utf-8")
    print(f"Synthesized {cfg_path.name} (bigvgan variant of F5TTS_Base.yaml)")


class F5TtsAdapter:
    """TTS engine adapter for F5-TTS (flow-matching, non-autoregressive)."""

    def __init__(self):
        self.engine_name = os.environ.get("NSPEECH_ENGINE", "f5tts")
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        # Bilingual: one checkpoint per language, lazy-loaded, both resident.
        # 'en' → base F5TTS_v1_Base; 'de' → German fine-tune (NSPEECH_F5_CKPT_DE).
        # The explicit f5tts-german registry engine pins NSPEECH_F5_MODEL/CKPT
        # and uses only that checkpoint.
        self._models = {}
        self.cache_dir = Path(config.NSPEECH_VOICE_DIR)
        self.cache_dir.mkdir(parents=True, exist_ok=True)

    @property
    def model(self):
        """Default model (back-compat: single-model engines / explicit override)."""
        return self._get_model("en")

    def _get_model(self, lang: str):
        """Lazy-load the checkpoint for a language. Both stay resident
        (~1.35GB each) — no reload penalty when language switches per request.

        Env overrides (set per-engine in registry.json):
          NSPEECH_F5_MODEL    — explicit engine: model config name (pins single model)
          NSPEECH_F5_CKPT     — explicit engine: local checkpoint path
          NSPEECH_F5_MODEL_DE — bilingual engine: German model config
                                 (F5TTS_Base = vocos, F5TTS_Base_bigvgan = bigvgan)
          NSPEECH_F5_CKPT_DE  — bilingual engine: German checkpoint path
          NSPEECH_F5_VOCAB_DE — bilingual engine: German vocab file. Required for
                                 checkpoints whose vocab extends the base 2545
                                 entries (e.g. marduk-ra 1.01M, 3124 entries):
                                 the embedding table is sized from the vocab file.
        """
        if lang in self._models:
            return self._models[lang]
        from f5_tts.api import F5TTS
        kwargs = {"device": self.device}
        if os.environ.get("NSPEECH_F5_MODEL"):
            # Explicit engine (f5tts-german): pinned single checkpoint.
            if os.environ.get("NSPEECH_F5_CKPT"):
                kwargs["ckpt_file"] = os.environ["NSPEECH_F5_CKPT"]
            kwargs["model"] = os.environ["NSPEECH_F5_MODEL"]
            label = kwargs["model"]
        elif lang == "de" and os.environ.get("NSPEECH_F5_CKPT_DE"):
            kwargs["model"] = os.environ.get("NSPEECH_F5_MODEL_DE", "F5TTS_Base")
            kwargs["ckpt_file"] = os.environ["NSPEECH_F5_CKPT_DE"]
            if os.environ.get("NSPEECH_F5_VOCAB_DE"):
                kwargs["vocab_file"] = os.environ["NSPEECH_F5_VOCAB_DE"]
            label = f"{kwargs['model']} + German ckpt"
        else:
            label = "F5TTS_v1_Base"  # base HF download
        if str(kwargs.get("model", "")).endswith("_bigvgan"):
            _ensure_bigvgan_config(kwargs["model"])
        print(f"Loading F5-TTS [{lang}] on {self.device} ({label}) ...")
        m = F5TTS(**kwargs)
        print(f"F5-TTS [{lang}] loaded.")
        self._models[lang] = m
        return m

    def preload(self):
        """Warm all checkpoints this engine will use (NSPEECH_PRELOAD_MODEL
        startup path). Bilingual f5tts loads BOTH en+de so the first request in
        either language doesn't pay the ~10-30s model load. Explicit single-
        checkpoint engines (f5tts-german) load their pinned model only."""
        if os.environ.get("NSPEECH_F5_CKPT_DE") and not os.environ.get("NSPEECH_F5_MODEL"):
            self._get_model("en")
            self._get_model("de")
        else:
            # Pinned engine (NSPEECH_F5_MODEL set) or no German ckpt: one model.
            self._get_model("en")

    def _voice_wav_path(self, voice_name: str) -> Path:
        return self.cache_dir / f"{voice_name}.wav"

    def _voice_text_path(self, voice_name: str) -> Path:
        # Fixed family suffix so voices (wav + transcript sidecar) are shared
        # across f5tts and f5tts-german — same voice dir, same sidecar names.
        return self.cache_dir / f"{voice_name}.f5tts.txt"

    def load_voice(self, voice_name: str, **kwargs) -> None:
        """Validate that reference audio + transcript exist for this voice."""
        wav_path = self._voice_wav_path(voice_name)
        text_path = self._voice_text_path(voice_name)
        if not wav_path.exists():
            raise FileNotFoundError(
                f"F5-TTS voice '{voice_name}' missing reference audio: {wav_path}"
            )
        if not text_path.exists():
            raise FileNotFoundError(
                f"F5-TTS voice '{voice_name}' missing transcript: {text_path}"
            )

    def _read_ref_text(self, voice_name: str) -> str:
        text_path = self._voice_text_path(voice_name)
        return text_path.read_text(encoding="utf-8").strip()

    def generate(self, text: str, **kwargs) -> Generator[Tuple[torch.Tensor, bool], None, None]:
        """
        Generate speech from text using F5-TTS flow-matching, STREAMING.

        Text is split with the library's chunk_text() (identical split to the
        batch path), batches are rendered SEQUENTIALLY, and each batch is
        yielded the moment it is rendered — cross-faded against the held-back
        tail of the previous batch. Audio starts flowing after the first
        batch (~1-2s). (Upfront threadpool submission does NOT lower TTFB:
        one CUDA context time-slices all concurrent batches, so every future
        completes at total-render time — chunks arrive together at the end.)

        Cross-fade increments are yielded with the HEAD of the next yield (the
        join exists only once both sides exist), so joins are never re-sent.

        Engine-specific kwargs:
            nfe_step: ODE steps (default 64). 16=faster, 64=audiobook quality.
                'inference_steps' is accepted as an alias.
            speed: duration divisor (default 0.9). 0.8 = 25% longer/slower.
            cfg_strength: guidance strength — the default depends on the routed
                language: 2.5 for EN (tightens the 'scattered' timbre vs 1.5)
                and 1.5 for DE (2.5 over-guides and sounds metallic — the
                German fine-tune uses an older F5TTS_Base arch).
            sway_sampling_coef: variation sampling (default -0.5; user-tuned
                2026-08-18 — audibly smoother than -1).
            cross_fade_duration: chunk cross-fade seconds (default 0.15).
            target_rms: loudness normalization target (default 0.1).
            seed: deterministic generation (default None = random).
        """
        from f5_tts.infer.utils_infer import (
            chunk_text as f5_chunk_text,
            preprocess_ref_audio_text,
        )

        nfe_step = kwargs.get("nfe_step", kwargs.get("inference_steps", 64))
        speed = kwargs.get("speed", 0.9)
        seed = kwargs.get("seed")
        sway_sampling_coef = kwargs.get("sway_sampling_coef", -0.5)
        cross_fade_duration = kwargs.get("cross_fade_duration", 0.15)
        target_rms = kwargs.get("target_rms", 0.1)

        # Language routing: explicit language wins ('de'/'en'); 'auto'/unset
        # detects from the text. Unknown codes raise (see resolve_language).
        lang = resolve_language(kwargs, text)
        # The voice is picked AFTER the language: a bilingual engine needs one
        # default reference per language, and detection only happens here.
        voice_name = resolve_voice_name(kwargs, lang)
        requested_voice = kwargs.get("voice_name") or (kwargs.get("extra_body") or {}).get("voice_name")
        if requested_voice and requested_voice != "default":
            voice_source = "request"
        elif voice_name != "default":
            voice_source = "voice_by_language"
        else:
            voice_source = "engine_default"
        # Which reference a render used was previously only inferable from the
        # library's own "ref_text" line, which prints only when the reference
        # has to be re-converted — an absent line is not evidence of anything.
        log_info("voice resolved", meta={
            "voice": voice_name, "lang": lang, "source": voice_source,
        })
        wav_path, ref_text = str(self._voice_wav_path(voice_name)), self._read_ref_text(voice_name)
        # cfg defaults differ per model family (user-tuned by ear):
        #  - EN v1 base: 2.5 (tightens 'scattered' timbre vs 1.5, 2026-08-18)
        #  - DE fine-tune (older F5TTS_Base arch): 1.5 — 2.5 over-guides and
        #    sounds metallic (user verdict 2026-08-29)
        cfg_strength = kwargs.get("cfg_strength", 1.5 if lang == "de" else 2.5)
        m = self._get_model(lang)
        if seed is not None:
            seed_everything(seed)
        else:
            seed_everything(torch.randint(0, 2**31 - 1, (1,)).item())
        ref_file, ref_text = preprocess_ref_audio_text(wav_path, ref_text)
        audio, sr = torchaudio.load(ref_file)
        if audio.shape[0] > 1:
            audio = torch.mean(audio, dim=0, keepdim=True)

        # Loudness normalization of the reference (identical to infer_batch_process)
        rms = torch.sqrt(torch.mean(torch.square(audio)))
        if rms < target_rms:
            audio = audio * target_rms / rms
        if sr != 24000:
            audio = torchaudio.transforms.Resample(sr, 24000)(audio)
        audio = audio.to(self.device)

        if len(ref_text[-1].encode("utf-8")) == 1:
            ref_text = ref_text + " "

        # Same batch split the library's batch path uses (ref-length-derived
        # max_chars, sentence boundaries, rolling suffix).
        audio_dur = audio.shape[-1] / 24000
        max_chars = int(len(ref_text.encode("utf-8")) / audio_dur * (22 - audio_dur) * speed)
        batches = f5_chunk_text(text, max_chars=max_chars)

        from f5_tts.model.utils import convert_char_to_pinyin

        hop = 256
        ref_len_frames = audio.shape[-1] // hop
        ref_text_len = max(len(ref_text.encode("utf-8")), 1)

        def infer_batch(gen_text: str) -> np.ndarray:
            """One batch render — same math as _infer_basic()."""
            local_speed = 0.3 if len(gen_text.encode("utf-8")) < 10 else speed
            text_list = [ref_text + gen_text]
            final_text_list = convert_char_to_pinyin(text_list)
            gen_len = len(gen_text.encode("utf-8"))
            duration = ref_len_frames + int(ref_len_frames / ref_text_len * gen_len / local_speed)
            with torch.inference_mode():
                generated, _ = m.ema_model.sample(
                    cond=audio,
                    text=final_text_list,
                    duration=duration,
                    steps=nfe_step,
                    cfg_strength=cfg_strength,
                    sway_sampling_coef=sway_sampling_coef,
                )
                generated = generated.to(torch.float32)  # fp16 mel → fp32 for vocoder
                mel = generated[:, ref_len_frames:, :].permute(0, 2, 1)
                # vocos exposes .decode(mel); bigvgan is a forward call
                wave = m.vocoder.decode(mel) if m.mel_spec_type == "vocos" else m.vocoder(mel)
                if rms < target_rms:
                    wave = wave * rms / target_rms
                arr = wave.squeeze().cpu().numpy()
                # BigVGAN runs hotter than vocos — peak-limit to avoid
                # hard clipping distortion downstream (s16 conversion).
                peak = np.abs(arr).max()
                if peak > 0.95:
                    arr = arr * 0.95 / peak
                return arr

        # SEQUENTIAL batch loop. A naive "submit all upfront" pipeline does
        # NOT lower TTFB: all batches share one CUDA context, the GPU
        # time-slices kernels round-robin, and every future completes at
        # roughly the total render time — chunks arrive together at the end.
        # Sequential = batch i is yielded the moment it is rendered.
        fade_samples = int(cross_fade_duration * 24000)
        held_tail = None  # tail of the previous batch, reserved for the next join
        for idx, gen_text_i in enumerate(batches):
            wave = infer_batch(gen_text_i)
            is_last = idx == len(batches) - 1

            if held_tail is not None:
                # Join: fade-out held tail + fade-in new head, then this
                # join rides with the current yield (sent exactly once).
                xf = min(fade_samples, len(held_tail), len(wave))
                if xf > 0:
                    t = np.linspace(0, 1, xf)
                    joined = held_tail[-xf:] * (1 - t) + wave[:xf] * t
                    out = np.concatenate([joined, wave[xf:]])
                else:
                    out = wave
            else:
                out = wave

            if is_last:
                yield torch.from_numpy(out).float().cpu().flatten(), True
            else:
                hold = min(fade_samples, len(out) // 2)
                yield torch.from_numpy(out[:-hold]).float().cpu().flatten(), False
                held_tail = out[len(out) - hold:]

    def list_voices(self) -> list:
        """F5-TTS has no native voice catalog — all voices are user-created."""
        return []

    def clone(self, audio_path: str, voice_name: str, **kwargs) -> Dict[str, Any]:
        """
        Create a voice from reference audio.
        Saves the reference wav and auto-transcribes it for the transcript.

        F5-TTS needs an accurate transcript of the reference audio for best
        quality. If prompt_text is provided, use it; otherwise auto-transcribe.
        """
        start_time = time.time()

        prompt_text = kwargs.get("prompt_text") or kwargs.get("instruct_text") or ""

        # Copy reference audio to voice directory. The Node clone route writes
        # the wav to the target path BEFORE calling clone() — skip the copy
        # when source and destination are the same file.
        dest_wav = self._voice_wav_path(voice_name)
        if Path(audio_path).resolve() != dest_wav.resolve():
            import shutil
            shutil.copy2(audio_path, dest_wav)

        # F5-TTS clips reference audio to ~12s internally. If the stored wav is
        # longer, the transcript no longer matches the clipped audio and the
        # chars/sec rate estimate distorts (fast speech, oscillating pace).
        # Trim to 12s (at a low-energy point to avoid cutting mid-phoneme),
        # resample to 24kHz mono, and re-transcribe if no prompt given.
        import soundfile as sf
        import numpy as np
        data, sr = sf.read(str(dest_wav))
        if data.ndim > 1:
            data = data.mean(axis=1)
        max_samples = 12 * sr
        if len(data) > max_samples:
            # Find the quietest 50ms window near the 12s mark to cut cleanly
            window = int(0.05 * sr)
            scan_start = max_samples - int(2 * sr)
            scan_end = max_samples
            energies = np.array([np.abs(data[i:i+window]).mean() for i in range(scan_start, scan_end, window)])
            cut_offset = int(energies.argmin()) * window
            data = data[:scan_start + cut_offset + window]
            prompt_text = ""  # force re-transcribe of the trimmed audio
        if sr != 24000:
            from scipy.signal import resample
            data = resample(data, int(len(data) * 24000 / sr)).astype("float32")
            sr = 24000
        sf.write(str(dest_wav), data, sr)

        if not prompt_text:
            from nspeech.transcribe import transcribe
            prompt_text = transcribe(str(dest_wav))

        # Save transcript
        text_path = self._voice_text_path(voice_name)
        text_path.write_text(prompt_text, encoding="utf-8")

        clone_time_ms = int((time.time() - start_time) * 1000)
        return {
            "voice_name": voice_name,
            "engine": self.engine_name,
            "cache_file": str(text_path),
            "source_file": dest_wav.name,
            "prompt_text": prompt_text,
            "clone_time_ms": clone_time_ms,
        }

    def is_loaded(self) -> bool:
        return len(self._models) > 0

    def unload(self) -> None:
        """Release F5-TTS models and free VRAM."""
        self._models = {}
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
