"""WER round-trip over the Supertonic ear-test set.

Synthesize -> transcribe -> diff. This is the objective half of the ear test:
it catches the failure mode the archive claims to have fixed (repeats and
skipped words on long utterances), which no timing measurement can see.

Runs in the STT venv because that is where faster-whisper large-v3 lives.

    venv/stt/env/Scripts/python.exe scripts/probe-supertonic-wer.py
"""
import json
import re
import sys
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
MANIFESTS = [
    PROJECT_ROOT / "logs" / "supertonic-eval" / "manifest.json",
    PROJECT_ROOT / "logs" / "supertonic-eval" / "manifest-long.json",
]

# Only the long-form and number renders: short clips say nothing about repeats.
CASES = [
    "long_en", "long_de", "lang_en", "lang_de", "lang_na_on_en", "lang_na_on_de",
    "numbers_en", "numbers_de", "steps4_en", "steps8_en", "steps16_en", "steps32_en",
    "voice_M1_en", "voice_F1_en", "voice_M1_de", "voice_F1_de",
    "long2_en", "long2_de",
]


def normalise(text: str) -> list:
    text = unicodedata.normalize("NFKD", text.lower())
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[^\w\s]|_", " ", text)
    return [w for w in text.split() if w]


def wer(reference: list, hypothesis: list) -> float:
    if not reference:
        return 0.0
    matcher = SequenceMatcher(a=reference, b=hypothesis, autojunk=False)
    matches = sum(block.size for block in matcher.get_matching_blocks())
    return (len(reference) - matches) / len(reference)


def main():
    from faster_whisper import WhisperModel

    entries = {}
    for manifest in MANIFESTS:
        if manifest.exists():
            for entry in json.loads(manifest.read_text(encoding="utf-8")):
                entries[entry["name"]] = entry
    print("loading large-v3 int8 (CPU) ...")
    model = WhisperModel("large-v3", device="cpu", compute_type="int8")

    rows = []
    show = "--show" in sys.argv
    for name in CASES:
        entry = entries.get(name)
        if entry is None:
            print(f"  [!] {name} not in manifest")
            continue
        language = None if entry["language"] == "na" else entry["language"]
        segments, info = model.transcribe(entry["wav"], language=language, beam_size=5)
        hypothesis = normalise(" ".join(s.text for s in segments))
        reference = normalise(entry["text"])
        score = wer(reference, hypothesis)
        rows.append((name, score, len(reference), entry["audio_s"]))
        print(f"  {name:18} wer={score * 100:5.1f}%  words={len(reference):4d} "
              f"audio={entry['audio_s']:6.2f}s  lang={info.language}")
        if show or name.startswith("numbers"):
            print(f"      heard: {' '.join(hypothesis)}")

    print("\nsummary")
    by_case = {name: score for name, score, *_ in rows}
    for group, names in (
        ("long en/de", ("long_en", "long_de")),
        ("explicit tag", ("lang_en", "lang_de")),
        ("agnostic (na)", ("lang_na_on_en", "lang_na_on_de")),
        ("steps", ("steps4_en", "steps8_en", "steps16_en", "steps32_en")),
        ("numbers", ("numbers_en", "numbers_de")),
    ):
        scores = [by_case[n] for n in names if n in by_case]
        if scores:
            print(f"  {group:14} mean wer={sum(scores) / len(scores) * 100:5.2f}%")


if __name__ == "__main__":
    sys.exit(main())
