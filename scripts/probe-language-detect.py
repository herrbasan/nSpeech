"""Probe: f5tts language detection — the checkpoint router, offline.

    venv/f5tts/env/Scripts/python.exe scripts/probe-language-detect.py

The detector decides which of F5's two checkpoints renders a request. English
is the base model, so German runs only on a strict majority of German
evidence; a tie or an empty scan is English.

The cases below are the ones that motivated the rewrite (2026-10-31): a
25/32-word scorer that only split on `, . ! ?` matched nothing in short German
lines, scored 0–0, and rendered them through the English checkpoint. Five of
the six recorded misroutes were that shape; the sixth was a German paragraph
quoting a longer English passage (7–7 tie).
"""
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))
os.environ.setdefault("NSPEECH_ENGINE", "f5tts")
os.environ.setdefault("NSPEECH_VOICE_DIR", str(ROOT / ".probe-voices"))
os.environ.setdefault("NSPEECH_MODEL_DIR", str(ROOT / ".probe-models"))

from nspeech.engines import f5tts  # noqa: E402

CASES = [
    # ── the recorded misroutes: short German with no umlaut ────────────────
    ("de", "Wir starten jetzt."),
    ("de", "## Kapitel 1: Anfang"),
    ("de", "Morgen wird es besser."),
    ("de", "Kapitel, Abschnitt, Anhang"),
    ("de", "12 kg, 40 Grad, 3 Minuten"),
    ("de", "Der Abgrund blickt zurück."),
    ("de", "Das ist gut."),
    ("de", "Nicht jetzt."),
    ("de", "Er hat keine Zeit."),
    ("de", "Die Maschine rechnet."),
    ("de", "Wir müssen reden."),
    # ── German that always worked ─────────────────────────────────────────
    ("de", "Der Zug fährt heute um acht Uhr über die lange Brücke."),
    ("de", "Die Frage ist nicht, ob Maschinen denken können, sondern ob wir "
           "bereit sind, die Antwort zu hören."),
    ("de", "„Das ist gut“, sagte er, „und wir bleiben.“"),
    ("de", "Die Nicht-Regierungs-Organisation tagt in der Hauptstadt."),
    ("de", "## Die Idee\n\nEin Satz.\n\n## Die Methode\n\nNoch ein Satz."),
    ("de", "Donaudampfschifffahrtsgesellschaft"),  # morphology, no function words
    ("de", "Freundlichkeit und Genauigkeit"),      # -keit / -heit morphology
    # ── English that must not flip ────────────────────────────────────────
    ("en", "The train leaves today at eight over the long bridge."),
    ("en", "We start now."),
    ("en", "The question is not whether machines can think, but whether we "
           "are willing to hear the answer."),
    ("en", 'Nietzsche wrote about the "Übermensch" as a goal.'),
    ("en", "Goethe's Faust is a strange book, and the translation is stranger."),
    ("en", "## The idea\n\nSome text.\n\n## The method\n\nMore text."),
    ("en", "Hello world, this is a test."),
    ("en", "Good morning, how are you today?"),
    ("en", "Two plus two equals four."),
    ("en", "Press the button to continue."),
    ("en", "THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG"),
    # ── typos and dialect: the spell checker's hard case ──────────────────
    ("de", "Ich weiss nicht, was isch sagen soll."),
    ("de", "Das ist nciht richtig."),
    ("de", "Wir müssen eien Entscheidung treffen."),
    ("en", "Ths is a tset of teh gate."),
    ("en", "The questoin is wether machines can thnik."),
    # ── code-switched: the opening establishes the language ───────────────
    ("de", "Der Autor zitiert eine Passage aus einem englischen Essay: The "
           "question is not whether machines can think. Danach schweigt der "
           "Text, und das Schweigen ist der Kommentar. Wer weiterliest, merkt, "
           "dass die zitierten Sätze nur als Kontrast dienen und die Argumentation "
           "im Deutschen geführt wird."),
    ("en", "The essay opens in English and then quotes one German line — "
           "„Wir starten jetzt“ — before returning to the argument."),
    # English dominating the evidence wins: a single checkpoint has to be
    # chosen, and the German framing of one sentence does not outweigh the body.
    ("en", "Der Autor zitiert: The question is not whether machines can think, "
           "but whether we are willing to hear the answer. Danach schweigt der Text."),
    # ── degenerate input: no evidence either way → English base model ─────
    ("en", ""),
    ("en", "12345"),
    ("de", "ACHTUNG"),      # -ung morphology; German, even capitalised
    ("de", "Herr Müller"),  # umlaut only, but the text IS German
]

failures = 0
for want, text in CASES:
    got = f5tts.detect_language(text)
    scores = f5tts.score_language(text)
    mark = "ok  " if got == want else "FAIL"
    if got != want:
        failures += 1
    label = text[:58].replace("\n", "\\n")
    print(f"{mark} want {want}  got {got}  de={scores['de']:<5} en={scores['en']:<5} {label}")
    if got != want:
        print(f"     text={text!r}")

# The word lists must not contain a word that scores for both sides.
overlap = f5tts._DE_WORDS & f5tts._EN_WORDS
if overlap:
    failures += 1
    print(f"FAIL word-list overlap: {sorted(overlap)}")
else:
    print(f"ok   word lists disjoint ({len(f5tts._DE_WORDS)} de / {len(f5tts._EN_WORDS)} en)")

print(f"\n{'ALL PASS' if failures == 0 else f'{failures} FAILED'}  {len(CASES)} cases")

# ── Per-language default voice (defaults.json `voice_by_language`) ─────────
# The language is only known after routing, so the voice is chosen here, not in
# Node. An explicit request voice must always win.
print()
VOICE_CASES = [
    ("explicit voice wins over the map", {"voice_name": "Herrbasan_EN", "voice_by_language": {"en": "Melon 3", "de": "Simon_DE"}}, "de", "Herrbasan_EN"),
    ("map picks the detected language (de)", {"voice_by_language": {"en": "Melon 3", "de": "Simon_DE"}}, "de", "Simon_DE"),
    ("map picks the detected language (en)", {"voice_by_language": {"en": "Melon 3", "de": "Simon_DE"}}, "en", "Melon 3"),
    ("sentinel 'default' still consults the map", {"voice_name": "default", "voice_by_language": {"en": "Melon 3"}}, "en", "Melon 3"),
    ("no map, no voice → engine sentinel", {}, "en", "default"),
    ("map without this language → engine sentinel", {"voice_by_language": {"de": "Simon_DE"}}, "en", "default"),
    ("in-process caller passes extra_body", {"extra_body": {"voice_name": "Kimi", "voice_by_language": {"en": "Melon 3"}}}, "en", "Kimi"),
    ("in-process caller map via extra_body", {"extra_body": {"voice_by_language": {"en": "Melon 3"}}}, "en", "Melon 3"),
    ("malformed map is ignored, not guessed", {"voice_by_language": "Melon 3"}, "en", "default"),
]
for name, kwargs, lang, want in VOICE_CASES:
    got = f5tts.resolve_voice_name(kwargs, lang)
    ok = got == want
    if not ok:
        failures += 1
    print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}")

# Cost check: detection runs once per request, on the whole text. A 14K-char
# article must not add measurable time to a render that takes seconds.
import time  # noqa: E402

ARTICLE = " ".join([max((t for w, t in CASES if w == "de"), key=len)] * 40)[:14000]
start = time.perf_counter()
for _ in range(10):
    f5tts.detect_language(ARTICLE)
elapsed = (time.perf_counter() - start) / 10 * 1000
print(f"\n     {len(ARTICLE)} chars scored in {elapsed:.1f} ms (mean of 10)")

sys.exit(1 if failures else 0)
