"""Probe: Supertonic refuses voice cloning before it touches disk.

The worker's clone route used to accept any engine. For Supertonic that meant:
write `<name>.wav` into the voice dir, fail inside `clone()`, answer 500 — and
leave a wav that `voice-cache.js` lists as a *cloned voice* (no sidecar rule is
configured for this engine), which then fails at synthesis. This exercises the
real route handler, with the engine stubbed so no weights are loaded.

Controls:
  A. supports_cloning = False -> 501 cloning_not_supported, nothing written
  B. supports_cloning = True  -> the guard passes and clone() is called

    venv/supertonic/env/Scripts/python.exe scripts/probe-supertonic-routes.py
"""
import asyncio
import io
import os
import sys
import tempfile
import wave
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
VOICE_DIR = tempfile.mkdtemp(prefix="nspeech-supertonic-probe-")
os.environ.setdefault("NSPEECH_ENGINE", "supertonic")
os.environ.setdefault("NSPEECH_VOICE_DIR", VOICE_DIR)
os.environ.setdefault("NSPEECH_MODEL_DIR", str(PROJECT_ROOT / "venv" / "supertonic" / "models"))
sys.path.insert(0, str(PROJECT_ROOT / "src"))

from starlette.datastructures import UploadFile  # noqa: E402

from nspeech import worker_routes  # noqa: E402


def silence_wav(seconds: float = 0.2, sample_rate: int = 24000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(b"\x00\x00" * int(seconds * sample_rate))
    return buf.getvalue()


class FakeEngine:
    """Minimal stand-in: records whether clone() was reached."""

    def __init__(self, supports_cloning: bool):
        if not supports_cloning:
            self.supports_cloning = False
        self.cloned = []

    def clone(self, audio_path, voice_name, **kwargs):
        self.cloned.append(voice_name)
        return {"voice_name": voice_name, "cache_file": "fake"}


def endpoint(app, path: str):
    for route in app.routes:
        if getattr(route, "path", None) == path and "POST" in getattr(route, "methods", ()):
            return route.endpoint
    raise AssertionError(f"route {path} not found")


def upload(name: str = "ref.wav") -> UploadFile:
    return UploadFile(file=io.BytesIO(silence_wav()), filename=name)


def main() -> int:
    voice_dir = Path(VOICE_DIR)
    app = worker_routes.create_app("supertonic")
    clone = endpoint(app, "/v1/voices/clone")
    preview = endpoint(app, "/v1/voices/preview")

    print("A. engine without cloning")
    engine = FakeEngine(supports_cloning=False)
    worker_routes.get_engine = lambda _name: engine
    res = asyncio.run(clone(audio=upload(), name="MyClone", model=None,
                            exaggeration=0.5, prompt_text=None))
    assert res.status_code == 501, res.status_code
    body = res.body.decode()
    assert "cloning_not_supported" in body, body
    print(f"   clone -> 501 {res.status_code}: {body[:96]}…")
    assert engine.cloned == [], "clone() must not be reached"

    res = asyncio.run(preview(audio=upload(), prompt_text=None, preview_text=None,
                              language=None, model=None, offline=False,
                              output_format="pcm"))
    assert res.status_code == 501, res.status_code
    print("   preview -> 501 too")
    assert not list(voice_dir.glob("*.wav")), f"wrote {list(voice_dir.glob('*.wav'))}"
    print(f"   voice dir untouched: {list(voice_dir.iterdir())}")

    print("B. control — an engine that does support cloning")
    engine = FakeEngine(supports_cloning=True)
    worker_routes.get_engine = lambda _name: engine
    res = asyncio.run(clone(audio=upload(), name="RealClone", model=None,
                            exaggeration=0.5, prompt_text=None))
    assert res.status_code == 200, res.status_code
    assert engine.cloned == ["RealClone"], engine.cloned
    assert (voice_dir / "RealClone.wav").exists(), "control should write the wav"
    print(f"   clone -> 200, clone() called with {engine.cloned}, wav written")

    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
