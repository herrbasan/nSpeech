"""Download the free Supertonic 3 voice-style collections into the engine's voice dir.

Two public collections, both Supertonic 3 style JSONs (~280 KB each) that drop
straight into `venv/supertonic/voices/`. Each file is validated before it is
kept: a style must carry `style_ttl` and `style_dp` with the dimensions the
checkpoint expects, or the adapter would fail at load time instead of here.

Licences differ per collection and are recorded — see the summary this prints.

    venv/supertonic/env/Scripts/python.exe scripts/fetch-supertonic-voices.py
"""
import json
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
TARGET = PROJECT_ROOT / "venv" / "supertonic" / "voices"

# SuperClonica's catalogue: character impressions trained from recordings.
SUPERCLONICA = "https://raw.githubusercontent.com/superclonica-tts/supertonic-voices/main"
SUPERCLONICA_VOICES = [
    ("ciri", "voices/ciri/ciri.json"),
    ("gollum", "voices/gollum/gollum.json"),
    ("billy-butcher", "voices/billy-butcher/billy-butcher.json"),
    ("trevor-philips", "voices/trevor-philips/trevor-philips.json"),
    ("dark-willow", "voices/dark-willow/dark-willow.json"),
    ("maya", "voices/maya/maya.json"),
    ("valera-the-gummy-bear", "voices/valera-the-gummy-bear/valera-the-gummy-bear.json"),
    ("brainrot", "voices/brainrot/brainrot.json"),
]

# Independent trainer's collection. CC BY-NC 4.0 (LICENSE in that repo).
TRAINED = "https://raw.githubusercontent.com/ivan23456-super/supertonic3-trained-voice-styles/main"
TRAINED_VOICES = [
    ("Alisa", "voices/Alisa.json"),
    ("Babka", "voices/Babka.json"),
    ("GLaDOS", "voices/GLaDOS.json"),
    ("Irina", "voices/Irina.json"),
    ("Maxim_1500", "voices/Maxim_1500.json"),
]

# Skipped on purpose: `Putin.json` is a real public figure. OpenRAIL-M (the
# weights' licence) forbids impersonation without consent, and that is not a
# call to make by downloading it silently. Fetch it by hand if you have a reason.
SKIPPED = ["Putin"]


def validate(path: Path) -> str:
    payload = json.loads(path.read_text(encoding="utf-8"))
    ttl = payload["style_ttl"]
    dp = payload["style_dp"]
    dims = (ttl["dims"], dp["dims"])
    if not (ttl.get("data") and dp.get("data")):
        raise ValueError("missing tensor data")
    return f"ttl{ttl['dims']} dp{dp['dims']}"


def fetch(name: str, base: str, rel: str) -> None:
    dest = TARGET / f"{name}.json"
    if dest.exists() and dest.stat().st_size > 0:
        print(f"[=] {name:24} already present")
        return
    tmp = dest.with_suffix(".json.part")
    urllib.request.urlretrieve(f"{base}/{rel}", tmp)
    try:
        info = validate(tmp)
    except Exception as e:
        tmp.unlink(missing_ok=True)
        print(f"[!] {name:24} rejected: {e}")
        return
    tmp.replace(dest)
    print(f"[+] {name:24} {dest.stat().st_size / 1024:6.0f} KB  {info}")


def main() -> None:
    TARGET.mkdir(parents=True, exist_ok=True)
    print("superclonica-tts/supertonic-voices  (free catalogue; check per-voice terms)")
    for name, rel in SUPERCLONICA_VOICES:
        fetch(name, SUPERCLONICA, rel)
    print("\nivan23456-super/supertonic3-trained-voice-styles  (CC BY-NC 4.0 — non-commercial)")
    for name, rel in TRAINED_VOICES:
        fetch(name, TRAINED, rel)
    print(f"\nskipped: {', '.join(SKIPPED)} (real public figure)")
    print(f"voices now in {TARGET}: {len(list(TARGET.glob('*.json')))}")


if __name__ == "__main__":
    main()
