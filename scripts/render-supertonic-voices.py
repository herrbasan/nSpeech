"""Render every imported Supertonic style so it can be judged by ear.

Structural validation (fetch-supertonic-voices.py) only proves the tensors have
the right shape; a style can be well-formed and still sound like nothing. One
short phrase per voice in English and German, written to
logs/supertonic-eval/voices/.

    venv/supertonic/env/Scripts/python.exe scripts/render-supertonic-voices.py
"""
import os
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUT = PROJECT_ROOT / "logs" / "supertonic-eval" / "voices"
VOICE_DIR = PROJECT_ROOT / "venv" / "supertonic" / "voices"

os.environ.setdefault("NSPEECH_ENGINE", "supertonic")
os.environ.setdefault("NSPEECH_VOICE_DIR", str(VOICE_DIR))
os.environ.setdefault("NSPEECH_MODEL_DIR", str(PROJECT_ROOT / "venv" / "supertonic" / "models"))
sys.path.insert(0, str(PROJECT_ROOT / "src"))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402

from nspeech.engines.supertonic import SupertonicAdapter  # noqa: E402

PHRASES = {
    "en": "The workshop lights stayed on long after everyone had gone home. Nobody had told her how quiet a room could get.",
    "de": "Die Werkstatt blieb noch lange hell, nachdem alle anderen gegangen waren. Niemand hatte ihr gesagt, wie still ein Raum werden kann.",
}


def main() -> int:
    adapter = SupertonicAdapter()
    imported = sorted(p.stem for p in VOICE_DIR.glob("*.json"))
    if not imported:
        print(f"no styles in {VOICE_DIR} — run scripts/fetch-supertonic-voices.py first")
        return 1
    OUT.mkdir(parents=True, exist_ok=True)

    for voice in imported:
        for language, phrase in PHRASES.items():
            t0 = time.perf_counter()
            pieces = [
                tensor.numpy()
                for tensor, _final in adapter.generate(
                    phrase, voice_name=voice, language=language, total_step=8
                )
            ]
            wall = time.perf_counter() - t0
            pcm = np.concatenate(pieces)
            audio = len(pcm) / adapter.OUT_SR
            sf.write(OUT / f"{voice}_{language}.wav", pcm, adapter.OUT_SR)
            print(
                f"  {voice:24} {language}  audio={audio:6.2f}s wall={wall:5.2f}s "
                f"rtf={audio / wall:5.2f}x peak={np.abs(pcm).max():.3f}"
            )
    print(f"\n{len(imported)} voices, {len(imported) * 2} renders -> {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
