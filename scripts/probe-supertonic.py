"""Supertonic 3 probe — real inference through the shipping adapter.

Runs `nspeech.engines.supertonic.SupertonicAdapter` (not a copy of it), so every
number describes the code a request would take: load time, time-to-first-chunk,
real-time factor, and the 44.1 kHz -> 24 kHz boundary the worker contract
requires. Writes the ear-test set to logs/supertonic-eval/ plus a manifest the
WER round-trip probe consumes.

    venv/supertonic/env/Scripts/python.exe scripts/probe-supertonic.py
    venv/supertonic/env/Scripts/python.exe scripts/probe-supertonic.py --threads
"""
import json
import os
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = PROJECT_ROOT / "logs" / "supertonic-eval"
MODEL_DIR = PROJECT_ROOT / "venv" / "supertonic" / "models"

# nspeech.config validates these at import; the Node gateway normally sets them.
os.environ.setdefault("NSPEECH_ENGINE", "supertonic")
os.environ.setdefault("NSPEECH_VOICE_DIR", str(PROJECT_ROOT / "venv" / "supertonic" / "voices"))
os.environ.setdefault("NSPEECH_MODEL_DIR", str(MODEL_DIR))
sys.path.insert(0, str(PROJECT_ROOT / "src"))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402

from nspeech.engines.supertonic import SupertonicAdapter  # noqa: E402


EN_LONG = (
    "The workshop lights stayed on long after everyone else had gone home. "
    "She listened to the old recorder wind down, then wrote three sentences she "
    "would delete in the morning. Outside, the rain had stopped, and the street "
    "smelled of wet stone and diesel. Nobody had told her how quiet a room could "
    "get once the machinery stopped. She took the long way back, past the harbour "
    "where the fishing boats lay tilted in the mud, and thought about the letter "
    "she had not answered. It was not a difficult letter. That was the problem. "
    "A difficult letter can be put aside with a clear conscience. This one asked "
    "only for a date, a place, and a promise that she would come."
)
DE_LONG = (
    "Die Werkstatt blieb noch lange hell, nachdem alle anderen gegangen waren. "
    "Sie hörte zu, wie das alte Tonband langsamer wurde, und schrieb dann drei "
    "Sätze, die sie am Morgen wieder löschen würde. Draußen hatte der Regen "
    "aufgehört, und die Straße roch nach nassem Stein und Diesel. Niemand hatte "
    "ihr gesagt, wie still ein Raum werden kann, wenn die Maschinen stehen. Sie "
    "nahm den langen Weg zurück, am Hafen vorbei, wo die Kutter im Schlick "
    "lagen, und dachte an den Brief, den sie nicht beantwortet hatte. Es war kein "
    "schwieriger Brief. Das war das Problem. Einen schwierigen Brief kann man "
    "mit gutem Gewissen liegen lassen. Dieser bat nur um ein Datum, einen Ort "
    "und das Versprechen, dass sie kommen würde."
)
NUMBERS_EN = (
    "The startup secured $5.2M in venture capital, up from a $450K seed round. "
    "You can reach the hotel front desk at (212) 555-0142 ext. 402. "
    "The drone battery lasts 2.3h when flying at 30kph with a full camera payload."
)
NUMBERS_DE = (
    "Die Runde lag bei 5,2 Millionen Euro, nach 450.000 Euro in der ersten "
    "Finanzierung. Die Rezeption ist unter 030 555 0142, Durchwahl 402, "
    "erreichbar. Der Akku hält 2,3 Stunden bei 30 km/h mit voller Kameralast."
)
TAGS_EN = (
    "It took me a moment <breath> to understand what she meant. "
    "<laugh> Of course he had taken the wrong train again."
)

EN_EXTRA = (
    "By the time the first ferry left, the fog had lifted enough to see the far "
    "shore, and the gulls had started arguing over something near the slipway. "
    "He counted the crates twice, wrote the number on the back of his hand, and "
    "then forgot it anyway. That was the trouble with numbers: they never stayed "
    "put unless you wrote them somewhere you would look again. The harbourmaster "
    "had a theory about it, which he explained at length every Thursday, and "
    "nobody had the heart to tell him it was mostly wrong."
)
DE_EXTRA = (
    "Als die erste Fähre ablegte, hatte sich der Nebel so weit gehoben, dass man "
    "das andere Ufer sehen konnte, und die Möwen stritten schon über irgendetwas "
    "an der Slipanlage. Er zählte die Kisten zweimal, schrieb die Zahl auf den "
    "Handrücken und vergaß sie trotzdem. Das war das Problem mit Zahlen: Sie "
    "blieben nie an ihrem Platz, wenn man sie nicht irgendwo notierte, wo man "
    "noch einmal hinsah. Der Hafenmeister hatte dazu eine Theorie, die er jeden "
    "Donnerstag ausführlich erklärte, und niemand brachte es übers Herz, ihm zu "
    "sagen, dass sie größtenteils falsch war."
)


def render(adapter, name, text, language="en", voice="M1", steps=8, speed=1.05):
    t0 = time.perf_counter()
    first = None
    pieces = []
    for tensor, _final in adapter.generate(
        text, voice_name=voice, language=language, speed=speed, total_step=steps
    ):
        if first is None:
            first = time.perf_counter() - t0
        pieces.append(tensor.numpy())
    wall = time.perf_counter() - t0
    pcm = np.concatenate(pieces)
    audio = len(pcm) / adapter.OUT_SR

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    sf.write(OUT_DIR / f"{name}_24k.wav", pcm, adapter.OUT_SR)
    print(
        f"  {name:30} chars={len(text):4d} chunks={len(pieces):2d} "
        f"audio={audio:6.2f}s wall={wall:6.2f}s rtf={audio / wall:5.2f}x "
        f"ttfc={first:5.2f}s"
    )
    return {
        "name": name,
        "wav": str(OUT_DIR / f"{name}_24k.wav"),
        "text": text,
        "language": language,
        "voice": voice,
        "steps": steps,
        "chunks": len(pieces),
        "audio_s": round(audio, 3),
        "wall_s": round(wall, 3),
        "rtf": round(audio / wall, 3),
        "ttfc_s": round(first, 3),
    }


def sweep_threads():
    """Same text, same steps, different thread counts — best of two each time.

    ONNX's default is one thread per physical core. On this engine the vector
    estimator is a small per-step matmul, so oversubscribing costs throughput.
    """
    print(f"text={len(EN_LONG)} chars, steps=8, speed=1.05")
    for threads in (0, 4, 8, 16, 32):
        os.environ["NSPEECH_SUPERTONIC_THREADS"] = str(threads)
        adapter = SupertonicAdapter()
        render(adapter, "warmup", EN_LONG[:120])
        best = min(render(adapter, "_warmup", EN_LONG)["rtf"] for _ in range(2))
        for name in ("warmup_24k.wav", "_warmup_24k.wav"):
            (OUT_DIR / name).unlink(missing_ok=True)
        label = "default" if threads == 0 else str(threads)
        print(f"  -> intra_op={label:7} best rtf={best:5.2f}x")
        del adapter
    del os.environ["NSPEECH_SUPERTONIC_THREADS"]


def run_long():
    """Long form: ~1,350 chars. The archive's claim is fewer repeat/skip
    failures on long utterances, so this is the case that would expose it."""
    adapter = SupertonicAdapter()
    cases = []
    for language, text in (("en", f"{EN_LONG} {EN_EXTRA}"), ("de", f"{DE_LONG} {DE_EXTRA}")):
        cases.append(render(adapter, f"long2_{language}", text, language=language))
    path = OUT_DIR / "manifest-long.json"
    path.write_text(json.dumps(cases, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n{len(cases)} renders -> {path}")


def inspect_joins():
    """Edge silence per chunk — decides whether back-to-back chunks need a gap.

    The worker streams tensors straight into the ffmpeg transcode pipe, so
    whatever silence each chunk carries IS the join. The archive's own chunker
    inserts 300 ms between chunks; if the model already ends a chunk with
    silence, adding more would double it.
    """
    adapter = SupertonicAdapter()
    window = int(0.02 * adapter.OUT_SR)  # 20 ms RMS windows, same as dialogue-audio.js

    def silent_ms(pcm):
        frames = len(pcm) // window
        rms = np.array([
            float(np.sqrt(np.mean(pcm[i * window:(i + 1) * window] ** 2)))
            for i in range(frames)
        ])
        loud = np.nonzero(rms > 0.008)[0]
        if not len(loud):
            return len(pcm) / adapter.OUT_SR * 1000, len(pcm) / adapter.OUT_SR * 1000
        head = loud[0] * window / adapter.OUT_SR * 1000
        tail = (len(pcm) - (loud[-1] + 1) * window) / adapter.OUT_SR * 1000
        return head, tail

    for language, text, voice in (("en", EN_LONG, "M1"), ("de", DE_LONG, "M1")):
        print(f"\n-- join inspection ({language}, {voice}) --")
        for tensor, final in adapter.generate(text, voice_name=voice, language=language):
            pcm = tensor.numpy()
            head, tail = silent_ms(pcm)
            print(f"  chunk {len(pcm) / adapter.OUT_SR:6.2f}s  head_silence={head:6.0f}ms "
                  f"tail_silence={tail:6.0f}ms  peak={np.abs(pcm).max():.3f}"
                  + ("  (final)" if final else ""))



def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    adapter = SupertonicAdapter()
    print(f"load={time.perf_counter() - t0:.2f}s  "
          f"voices={[v['voice_id'] for v in adapter.list_voices()]}")
    manifest = []

    print("\n-- voices, english ------------------------------------------------")
    for voice in ("M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"):
        manifest.append(render(adapter, f"voice_{voice}_en", EN_LONG[:260], voice=voice))

    print("\n-- voices, german ------------------------------------------------")
    for voice in ("M1", "F1", "M4", "F4"):
        manifest.append(render(adapter, f"voice_{voice}_de", DE_LONG[:260],
                               language="de", voice=voice))

    print("\n-- language tag: explicit vs agnostic (na) -----------------------")
    manifest.append(render(adapter, "lang_en", EN_LONG, language="en"))
    manifest.append(render(adapter, "lang_de", DE_LONG, language="de"))
    manifest.append(render(adapter, "lang_na_on_en", EN_LONG, language="na"))
    manifest.append(render(adapter, "lang_na_on_de", DE_LONG, language="na"))

    print("\n-- denoising steps -----------------------------------------------")
    for steps in (4, 8, 16, 32):
        manifest.append(render(adapter, f"steps{steps}_en", EN_LONG, steps=steps))

    print("\n-- speed (duration divisor) --------------------------------------")
    for speed in (0.8, 1.05, 1.3):
        manifest.append(render(adapter, f"speed{str(speed).replace('.', '')}_en",
                               EN_LONG, speed=speed))

    print("\n-- numbers and abbreviations -------------------------------------")
    manifest.append(render(adapter, "numbers_en", NUMBERS_EN))
    manifest.append(render(adapter, "numbers_de", NUMBERS_DE, language="de"))

    print("\n-- expression tags -----------------------------------------------")
    manifest.append(render(adapter, "tags_en", TAGS_EN))

    print("\n-- long form (adapter 200-char chunk target) ---------------------")
    manifest.append(render(adapter, "long_en", EN_LONG))
    manifest.append(render(adapter, "long_de", DE_LONG, language="de"))

    path = OUT_DIR / "manifest.json"
    path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n{len(manifest)} renders -> {OUT_DIR}")


if __name__ == "__main__":
    if "--threads" in sys.argv:
        sweep_threads()
    elif "--joins" in sys.argv:
        inspect_joins()
    elif "--long" in sys.argv:
        run_long()
    else:
        main()
