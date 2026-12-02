"""A/B the German F5 fine-tunes: aihpi 420k (current) vs marduk-ra 1.01M.
Same text + voice through the real adapter; checkpoint/vocab come from args.
Run under venv/f5tts/env from the repo root:
  python scripts/probe-f5-german-ab.py --out logs/f5german-ab/a.wav --ckpt venv/f5tts/models/F5-TTS-German/model_420000.safetensors
  python scripts/probe-f5-german-ab.py --out logs/f5german-ab/b.wav --ckpt venv/f5tts/models/F5-TTS-German-marduk/f5_tts_german_1010000.safetensors --vocab venv/f5tts/models/F5-TTS-German-marduk/vocab.txt
"""
import argparse
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))

os.environ.setdefault("NSPEECH_ENGINE", "f5tts")
os.environ.setdefault("NSPEECH_VOICE_DIR", str(Path("venv/f5tts/voices").resolve()))
os.environ.setdefault("NSPEECH_MODEL_DIR", str(Path("venv/f5tts/models").resolve()))

TEXT = ("Der Regen prasselt gegen die Fensterscheiben, während drinnen die Lampe "
        "ein warmes Licht wirft. Am 3. November 2026 erreichten über 3.200 Fahrgäste "
        "den Bahnhof auf Gleis 7.")

ap = argparse.ArgumentParser()
ap.add_argument("--out", required=True)
ap.add_argument("--nfe", type=int, default=64)
ap.add_argument("--ckpt", required=True)
ap.add_argument("--vocab", default=None)
ap.add_argument("--text-file", default=None, help="render this file's text instead of the built-in short passage")
a = ap.parse_args()

if a.text_file:
    TEXT = Path(a.text_file).read_text(encoding="utf-8").strip()

os.environ["NSPEECH_F5_CKPT_DE"] = str(Path(a.ckpt).resolve())
if a.vocab:
    os.environ["NSPEECH_F5_VOCAB_DE"] = str(Path(a.vocab).resolve())
else:
    os.environ.pop("NSPEECH_F5_VOCAB_DE", None)

from nspeech.engines.f5tts import F5TtsAdapter
import numpy as np
import soundfile as sf

ad = F5TtsAdapter()
chunks = []
total = 0.0
t0 = time.time()
for chunk, final in ad.generate(TEXT, voice_name="Simon_DE", nfe_step=a.nfe, extra_body={"language": "de"}):
    arr = chunk.detach().cpu().numpy() if hasattr(chunk, "detach") else np.asarray(chunk)
    chunks.append(arr)
    total += arr.shape[-1] / 24000
wall = time.time() - t0

audio = np.concatenate(chunks)
Path(a.out).parent.mkdir(parents=True, exist_ok=True)
sf.write(a.out, audio, 24000)
print(f"{a.out}: {total:.1f}s audio in {wall:.1f}s wall ({total / wall:.1f}x RT), peak={abs(audio).max():.3f}")
