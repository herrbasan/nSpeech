"""Smoke test: the Supertonic adapter resolved the way the worker resolves it.

Goes through `nspeech.tts.get_engine` (name -> module -> class), not a direct
import, so a naming or registration mistake fails here rather than at the first
client request. Checks the worker contract: 1-D float32 torch tensors at 24 kHz,
`is_final` on the last chunk only, and the typed errors the HTTP layer maps.

    venv/supertonic/env/Scripts/python.exe scripts/smoke-supertonic.py
"""
import os
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
os.environ.setdefault("NSPEECH_ENGINE", "supertonic")
os.environ.setdefault("NSPEECH_VOICE_DIR", str(PROJECT_ROOT / "venv" / "supertonic" / "voices"))
os.environ.setdefault("NSPEECH_MODEL_DIR", str(PROJECT_ROOT / "venv" / "supertonic" / "models"))
sys.path.insert(0, str(PROJECT_ROOT / "src"))

import torch  # noqa: E402
from nspeech.tts import get_engine  # noqa: E402

TEXT = (
    "A short check is enough to prove the contract. "
    "Two sentences, so the generator must stop exactly once."
)


def main() -> int:
    engine = get_engine("supertonic")
    print(f"adapter: {type(engine).__name__}")

    voices = engine.list_voices()
    ids = {v["voice_id"] for v in voices}
    builtin = {"F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"}
    assert builtin <= ids, f"missing built-ins: {builtin - ids}"
    assert all(v["category"] == "builtin" for v in voices if v["voice_id"] in builtin)
    assert all(v["category"] == "cloned" for v in voices if v["voice_id"] not in builtin)
    print(f"voices:  {len(ids)} total — built-ins ok, {len(ids) - len(builtin)} imported")

    chunks = list(engine.generate(TEXT, voice_name="default", language="en", total_step=4))
    assert chunks, "generator produced nothing"
    finals = [final for _tensor, final in chunks]
    assert finals[-1] is True and not any(finals[:-1]), f"is_final flags wrong: {finals}"
    for tensor, _final in chunks:
        assert isinstance(tensor, torch.Tensor), type(tensor)
        assert tensor.dtype == torch.float32, tensor.dtype
        assert tensor.dim() == 1, tensor.shape
    total = sum(t.shape[-1] for t, _ in chunks) / 24000
    print(f"audio:   {total:.2f}s across {len(chunks)} chunk(s), final flag on the last only")
    assert 3 < total < 20, f"implausible duration {total:.2f}s"

    try:
        list(engine.generate("Hello.", voice_name="NOPE", language="en"))
    except FileNotFoundError as e:
        print(f"unknown voice -> FileNotFoundError (404): {str(e)[:60]}...")
    else:
        raise AssertionError("unknown voice did not raise FileNotFoundError")

    try:
        list(engine.generate("Hello.", voice_name="M1", language="xx"))
    except ValueError as e:
        print(f"bad language -> ValueError (400): {str(e)[:60]}...")
    else:
        raise AssertionError("bad language did not raise ValueError")

    short = list(engine.generate("Hi.", voice_name="M1", language="en", total_step=4))
    short_s = sum(t.shape[-1] for t, _ in short) / 24000
    print(f"short text: {short_s:.2f}s (trimming must not eat a one-word render)")
    assert 0.3 < short_s < 4, short_s

    emoji = list(engine.generate("Fine 🙂. Really.", voice_name="M1", language="en", total_step=4))
    emoji_s = sum(t.shape[-1] for t, _ in emoji) / 24000
    print(f"emoji stripped without raising: {emoji_s:.2f}s")
    assert emoji_s > 0.3, emoji_s

    def encodable(char: str) -> bool:
        try:
            engine._encode(f"a{char}b", "en")
            return True
        except ValueError:
            return False

    unmapped = next((c for c in "‽⁇⅀☃⚑♠⁂⁑" if not encodable(c)), None)
    assert unmapped, "expected at least one unmapped symbol among the candidates"
    try:
        list(engine.generate(f"Hello {unmapped} fine.", voice_name="M1", language="en", total_step=4))
    except ValueError as e:
        print(f"unencodable U+{ord(unmapped):04X} -> ValueError (400): {str(e)[:52]}...")
    else:
        raise AssertionError(f"U+{ord(unmapped):04X} was accepted without a mapping")

    zero_width = list(engine.generate("Zwei\u200bWörter im Satz.", voice_name="M1",
                                      language="de", total_step=4))
    zw_s = sum(t.shape[-1] for t, _ in zero_width) / 24000
    print(f"zero-width characters stripped: {zw_s:.2f}s")
    assert zw_s > 0.3, zw_s

    # An imported style is just a JSON in the engine's voice dir — the only path
    # to a new voice this engine has (no speaker encoder in the release).
    voice_dir = Path(os.environ["NSPEECH_VOICE_DIR"])
    imported = voice_dir / "imported_style.json"
    imported.write_bytes((engine.style_dir / "M1.json").read_bytes())
    try:
        assert "imported_style" in [v["voice_id"] for v in engine.list_voices()]
        audio = list(engine.generate("Imported voice check.", voice_name="imported_style",
                                     language="en", total_step=4))
        imported_s = sum(t.shape[-1] for t, _ in audio) / 24000
        print(f"imported style usable: {imported_s:.2f}s")
        assert imported_s > 0.3, imported_s
    finally:
        imported.unlink(missing_ok=True)

    assert getattr(engine, "supports_cloning", True) is False
    print("cloning: advertised as unsupported (worker answers 501 before writing)")

    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
