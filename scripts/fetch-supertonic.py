"""Download the archived Supertonic 3 ONNX assets.

The repository and weights are archived (supertone-oss-archive), so every file
is fetched from a pinned HF revision: no `supertonic` SDK, no auto-download that
still points at the retired `Supertone` namespace.

    python scripts/fetch-supertonic.py
"""
import sys
import urllib.request
from pathlib import Path

REVISION = "aafc6e32416a594460b32413efc49d7fe4ce6d46"
BASE = f"https://huggingface.co/supertone-oss-archive/supertonic-3/resolve/{REVISION}"

PROJECT_ROOT = Path(__file__).resolve().parent.parent
TARGET = PROJECT_ROOT / "venv" / "supertonic" / "models" / "supertonic-3"

FILES = [
    "onnx/duration_predictor.onnx",
    "onnx/text_encoder.onnx",
    "onnx/vector_estimator.onnx",
    "onnx/vocoder.onnx",
    "onnx/tts.json",
    "onnx/unicode_indexer.json",
    "voice_styles/F1.json",
    "voice_styles/F2.json",
    "voice_styles/F3.json",
    "voice_styles/F4.json",
    "voice_styles/F5.json",
    "voice_styles/M1.json",
    "voice_styles/M2.json",
    "voice_styles/M3.json",
    "voice_styles/M4.json",
    "voice_styles/M5.json",
]


def fetch(rel: str) -> None:
    dest = TARGET / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        print(f"[=] {rel} ({dest.stat().st_size / 1e6:.1f} MB)")
        return
    url = f"{BASE}/{rel}"
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"[*] {rel}")
    with urllib.request.urlopen(url) as resp, tmp.open("wb") as fh:
        total = int(resp.headers.get("content-length") or 0)
        done = 0
        while True:
            block = resp.read(1 << 20)
            if not block:
                break
            fh.write(block)
            done += len(block)
            if total:
                pct = done * 100 / total
                sys.stdout.write(f"\r    {pct:5.1f}%  {done / 1e6:7.1f} / {total / 1e6:.1f} MB")
                sys.stdout.flush()
    sys.stdout.write("\r" + " " * 60 + "\r")
    tmp.replace(dest)
    print(f"[+] {rel} ({dest.stat().st_size / 1e6:.1f} MB)")


def main() -> None:
    TARGET.mkdir(parents=True, exist_ok=True)
    for rel in FILES:
        fetch(rel)
    total = sum((TARGET / f).stat().st_size for f in FILES)
    print(f"\n[+] {len(FILES)} files, {total / 1e6:.1f} MB in {TARGET}")


if __name__ == "__main__":
    main()
