"""
nSpeech Worker Routes — Phase 1

Engine-native HTTP endpoints exposed by each worker process.
These are NOT OpenAI-compatible — Node translates the OpenAI surface
to these endpoints in Phase 3.

Endpoints:
    GET  /health              — readiness (warming vs ready)
    GET  /v1/voices           — list voices for this engine
    POST /v1/audio/speech     — synthesize (streams audio)
    POST /v1/voices/clone     — persist a cloned voice
    POST /v1/voices/preview   — temporary clone + preview audio
    POST /v1/voices/mix       — blend two voices
    DELETE /v1/voices/{id}    — delete a voice
"""
import gc
import io
import os
import time
import asyncio
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, UploadFile, File, Form, Request
from fastapi.responses import StreamingResponse, Response, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
import torch

from nspeech import config
from nspeech.logger import get as get_logger, info, error
from nspeech.tts import get_engine, _engine_cache
from nspeech.audio_formats import (
    normalize_to_wav,
    encode_stream,
    get_media_type,
    is_supported_output_format,
    generate_wav_header as _generate_wav_header,
    tensor_to_pcm_bytes as _tensor_to_pcm_bytes,
)


# ── Audio helpers — re-exported for backward compat with any callers ──────

def _ensure_wav(audio_bytes: bytes, suffix: str = ".wav") -> bytes:
    """Convert any audio format to WAV (PCM 16-bit, mono). Wraps ValueError as HTTP 422."""
    try:
        return normalize_to_wav(audio_bytes, suffix)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


def _voice_dir() -> Path:
    return Path(config.NSPEECH_VOICE_DIR)


# ── Request models ──────────────────────────────────────────────────────────

class SpeechRequest(BaseModel):
    text: str
    voice_name: str = "default"
    output_format: str = "wav"
    speed: Optional[float] = None  # None = engine default (F5 uses 0.9, Kokoro 1.0)
    exaggeration: float = 0.5
    instruct_text: Optional[str] = None
    language: Optional[str] = None
    model: Optional[str] = None
    seed: Optional[int] = None
    offline: bool = Field(False, alias="batch")  # deprecated: use 'batch' in extra_body instead
    extra_body: dict = {}


class MixVoiceRequest(BaseModel):
    name: str
    voice_a: str
    voice_b: str
    ratio: float = 0.5


# ── App factory ─────────────────────────────────────────────────────────────

def create_app(engine_name: str) -> FastAPI:
    """Create a FastAPI app bound to a specific engine."""
    app = FastAPI(title=f"nSpeech Worker — {engine_name}", docs_url=None)

    # ── Startup preload (NSPEECH_PRELOAD_MODEL=true) ────────────────────────
    # Loads the model at worker start instead of on first request. Eliminates
    # the multi-second warmup on the first generation after engine switch.
    if config.NSPEECH_PRELOAD_MODEL:
        @app.on_event("startup")
        async def preload_model():
            def _preload():
                adapter = get_engine(engine_name)
                # Adapters with a preload() warm everything they need
                # (e.g. F5TtsAdapter.preload loads BOTH bilingual checkpoints).
                # Others load lazily behind a property — touch it.
                if hasattr(adapter, "preload"):
                    adapter.preload()
                elif hasattr(adapter, "model"):
                    _ = adapter.model
                info(
                    f"model preloaded: {engine_name}",
                    meta={"engine": engine_name},
                    category="worker",
                )
            await asyncio.to_thread(_preload)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    log = get_logger()

    # ── POST /admin/unload ──────────────────────────────────────────────────

    @app.post("/admin/unload")
    async def unload_model():
        """Release model weights and free VRAM. Called by Node before SIGKILL.

        On Windows, SIGTERM maps to TerminateProcess (immediate kill) so the
        Python worker never gets a chance to clean up CUDA contexts. Node sends
        this HTTP request first, waits for it to complete, then kills the
        process. Without this step, VRAM accumulates across engine switches.
        """
        engine_name_str = engine_name
        log_info = get_logger()

        # 1. Call adapter-level unload if implemented.
        adapter = _engine_cache.get(engine_name_str)
        if adapter is not None and hasattr(adapter, "unload"):
            try:
                adapter.unload()
                log_info.info(
                    f"adapter unloaded: {engine_name_str}",
                    extra={"meta": {"engine": engine_name_str}, "category": "worker"},
                )
            except Exception as e:
                log_info.warn(
                    f"adapter unload error (non-fatal): {e}",
                    extra={"meta": {"engine": engine_name_str, "error": str(e)}, "category": "worker"},
                )

        # 2. Drop the cached engine reference.
        _engine_cache.pop(engine_name_str, None)

        # 3. Force Python GC to collect the adapter and any dangling tensor refs.
        gc.collect()

        # 4. Tell PyTorch to return cached blocks to the OS.
        #    This is the critical step — without it, CUDA holds VRAM even after
        #    all Python references are gone.
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            allocated_mb = torch.cuda.memory_allocated() / (1024 * 1024)
            reserved_mb = torch.cuda.memory_reserved() / (1024 * 1024)
            log_info.info(
                f"CUDA memory after unload: allocated={allocated_mb:.1f}MB reserved={reserved_mb:.1f}MB",
                extra={"meta": {"engine": engine_name_str, "allocated_mb": allocated_mb, "reserved_mb": reserved_mb},
                       "category": "worker"},
            )

        return {"status": "unloaded", "engine": engine_name_str}

    # ── GET /health ─────────────────────────────────────────────────────────

    @app.get("/health")
    async def health():
        """Readiness check. Reports 'warming' until the model is loaded."""
        try:
            engine = get_engine(engine_name)
            loaded = True
            if hasattr(engine, "is_loaded"):
                loaded = engine.is_loaded()
            status = "ready" if loaded else "warming"
        except Exception:
            status = "warming"

        return {"status": status, "engine": engine_name}

    # ── GET /v1/voices ──────────────────────────────────────────────────────

    @app.get("/v1/voices")
    async def list_voices():
        """List voices available for this engine."""
        try:
            engine = get_engine(engine_name)
        except Exception as e:
            raise HTTPException(status_code=503, detail=f"Engine not ready: {e}")

        voices = []

        # Engine-native voice list (if adapter implements list_voices)
        if hasattr(engine, "list_voices"):
            try:
                voices = engine.list_voices()
            except Exception as e:
                error(f"list_voices failed: {e}", meta={"engine": engine_name}, category="worker")

        # Always scan voice directory for cloned/blended/preview voices and
        # merge with the native list. Previously this was gated on
        # `if not voices:` which meant engines with built-in voices (Kokoro's
        # 54) never showed their blended/cloned voices.
        voice_dir = _voice_dir()
        voice_dir.mkdir(parents=True, exist_ok=True)
        existing = {v.get("voice_id") or v.get("name") for v in voices}

        # .wav files (cloned voices)
        # For Chatterbox variants, a .wav is just raw reference audio — not a
        # usable voice until the adapter extracts conditionals into a .pt file.
        # Only list .wav files that have a corresponding .pt cache.
        is_chatterbox = engine_name.startswith("chatterbox")
        # Engines that require a transcript sidecar next to the ref wav —
        # a bare .wav is unusable for them.
        transcript_sidecars = {"f5tts": ".f5tts.txt", "f5tts-german": ".f5tts.txt"}
        sidecar_ext = transcript_sidecars.get(engine_name)
        for wav_path in voice_dir.glob("*.wav"):
            base = wav_path.stem
            if base.startswith("__preview__"):
                continue
            if base in existing:
                continue
            if is_chatterbox:
                pt_check = wav_path.with_suffix(".pt")
                if not pt_check.exists():
                    continue
            if sidecar_ext:
                # Transcript sidecar required — a bare .wav is unusable.
                if not (voice_dir / f"{base}{sidecar_ext}").exists():
                    continue
            voices.append({"voice_id": base, "name": base, "category": "cloned", "voice_type": "cloned"})
            existing.add(base)

        # .pt cache files (blended, engine-specific, or preview)
        # Chatterbox variants (chatterbox-turbo/eng/mtl) each have their own
        # voice directory and use a plain .pt extension. Other engines use
        # the .{engine_name}.pt pattern (e.g. .kokoro.pt).
        if engine_name.startswith("chatterbox"):
            pt_glob = "*.pt"
            base_slice = lambda p: p.stem
        else:
            pt_glob = f"*.{engine_name}.pt"
            base_slice = lambda p: p.stem.rsplit(".", 1)[0]

        for pt_path in voice_dir.glob(pt_glob):
            base = base_slice(pt_path)
            if base in existing:
                continue
            if base.startswith("__preview__"):
                voices.append({"voice_id": base, "name": base, "category": "preview", "voice_type": "preview"})
            else:
                voices.append({"voice_id": base, "name": base, "category": "blended", "voice_type": "blended"})
            existing.add(base)

        # Transcript sidecars (.f5tts.txt files)
        for txt_path in voice_dir.glob("*.f5tts.txt"):
            base = txt_path.name[:-len(".f5tts.txt")]
            if base not in existing:
                voices.append({"voice_id": base, "name": base, "category": "cloned", "voice_type": "cloned"})
                existing.add(base)

        return {"voices": voices, "engine": engine_name}

    # ── POST /v1/audio/speech ───────────────────────────────────────────────

    @app.post("/v1/audio/speech")
    async def speech(request: Request, req: SpeechRequest):
        """Synthesize speech. Streams audio chunks."""
        start_time = time.time()

        try:
            engine = await asyncio.to_thread(get_engine, engine_name)
        except Exception as e:
            raise HTTPException(status_code=503, detail=f"Engine load failed: {e}")

        # ── Voice resolution: blend overrides voice_name ────────────────────
        # If extra_body.blend is present, compute a weighted blend of voice
        # styles and inject it as a synthetic voice. This is engine-specific
        # (currently only Kokoro supports style extraction + blending).
        blend_spec = req.extra_body.get("blend") if req.extra_body else None
        if blend_spec and isinstance(blend_spec, list) and len(blend_spec) > 0:
            if not hasattr(engine, "pipeline") or not hasattr(engine.pipeline, "get_voice_style"):
                return JSONResponse(
                    status_code=400,
                    content={"error": {"message": "Current engine does not support per-request voice blending", "type": "invalid_request_error", "code": "blend_not_supported"}},
                )

            def _do_blend():
                import hashlib
                # Deterministic synthetic name from blend spec
                blend_key = "|".join(f"{b.get('voice_id')}:{b.get('weight',50)}" for b in blend_spec)
                blend_hash = hashlib.md5(blend_key.encode()).hexdigest()[:12]
                synthetic_name = f"__blend_{blend_hash}"

                # Check cache first
                with engine._voice_lock:
                    if synthetic_name in engine.active_voices:
                        return synthetic_name

                # Compute weighted blend
                total_weight = sum(b.get("weight", 50) for b in blend_spec)
                if total_weight == 0:
                    raise ValueError("Total blend weight is zero")

                blended = None
                for b in blend_spec:
                    vid = b.get("voice_id")
                    weight = b.get("weight", 50) / total_weight
                    style = engine.pipeline.get_voice_style(vid)
                    if not isinstance(style, torch.Tensor):
                        style = torch.from_numpy(style)
                    if blended is None:
                        blended = style * weight
                    else:
                        blended = blended + style * weight

                with engine._voice_lock:
                    engine.active_voices[synthetic_name] = blended
                return synthetic_name

            try:
                synthetic_voice = await asyncio.to_thread(_do_blend)
                req.voice_name = synthetic_voice
            except Exception as e:
                return JSONResponse(
                    status_code=400,
                    content={"error": {"message": f"Blend failed: {e}", "type": "invalid_request_error", "code": "blend_failed"}},
                )

        # Load voice if specified (skip if we just synthesized a blend)
        if req.voice_name and req.voice_name != "default" and not blend_spec:
            def _load_voice():
                try:
                    import inspect
                    sig = inspect.signature(engine.load_voice)
                    if "model" in sig.parameters or any(
                        p.kind == inspect.Parameter.VAR_KEYWORD
                        for p in sig.parameters.values()
                    ):
                        engine.load_voice(req.voice_name, model=req.model)
                    else:
                        engine.load_voice(req.voice_name)
                except FileNotFoundError:
                    # Try implicit compile from .wav
                    wav_path = _voice_dir() / f"{req.voice_name}.wav"
                    if wav_path.exists():
                        engine.clone(str(wav_path), req.voice_name)
                        engine.load_voice(req.voice_name)
                    else:
                        raise

            try:
                await asyncio.to_thread(_load_voice)
            except Exception as e:
                return JSONResponse(
                    status_code=404,
                    content={"error": {"message": f"Voice not found: {req.voice_name}", "type": "invalid_request_error", "code": "voice_not_found"}},
                )

        # Merge extra_body into kwargs
        gen_kwargs = dict(
            voice_name=req.voice_name,
            exaggeration=req.exaggeration,
            instruct_text=req.instruct_text,
            language=req.language,
            model=req.model,
            seed=req.seed,
            offline=req.offline,
        )
        # Pass speed through only when the client sent one — otherwise the
        # engine's own default applies (F5: 0.9, Kokoro: 1.0).
        if req.speed is not None:
            gen_kwargs["speed"] = req.speed
        # Engine-specific params (steps, guidance_scale, blend, ...) ride in
        # extra_body. Merge them into kwargs so each adapter picks what it needs
        # via **kwargs; unknown keys are ignored.
        if req.extra_body:
            gen_kwargs.update(req.extra_body)
        # Remove blend from gen_kwargs — already handled above
        gen_kwargs.pop("blend", None)

        # Offline path: buffer all, validate, return single response
        if req.offline:
            audio_bytes = await asyncio.to_thread(_collect_audio, engine, req, gen_kwargs)
            if not audio_bytes:
                raise HTTPException(status_code=500, detail="TTS engine produced empty audio")

            try:
                media_type = get_media_type(req.output_format)
            except ValueError as e:
                raise HTTPException(status_code=400, detail=str(e))
            info(
                f"offline speech complete: {len(req.text)} chars",
                meta={"ms": int((time.time() - start_time) * 1000), "bytes": len(audio_bytes)},
                category="worker",
            )
            return Response(content=audio_bytes, media_type=media_type)

        # Streaming path: peek first chunk, then stream.
        #
        # The peek exists so a failure BEFORE any audio is produced can still
        # become a typed HTTP error. Once the StreamingResponse has started the
        # status is already on the wire, so anything raised inside the
        # generator reaches the client as a bare 500 or a truncated body
        # (issue #2: Kokoro's worker crashed with an unhandled ASGI exception
        # on voice:'default').
        gen = engine.generate(req.text, **gen_kwargs)
        try:
            first_tensor, first_final = await asyncio.to_thread(next, gen)
        except StopIteration:
            raise HTTPException(status_code=500, detail="TTS engine produced empty audio")
        except FileNotFoundError as e:
            # Adapters raise FileNotFoundError for a voice that cannot be
            # resolved — no catalog entry, no voice cache, no transcript
            # sidecar. That is an invalid request, not an engine failure.
            error(f"voice resolution failed at generation: {e}",
                  meta={"engine": engine_name, "voice": req.voice_name}, category="worker")
            return JSONResponse(
                status_code=404,
                content={"error": {"message": f"Voice not found: {req.voice_name}", "type": "invalid_request_error", "code": "voice_not_found"}},
            )

        if first_tensor.numel() == 0:
            raise HTTPException(status_code=500, detail="TTS engine produced empty audio")

        try:
            media_type = get_media_type(req.output_format)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return StreamingResponse(
            _stream_audio(req, first_tensor, first_final, gen, request, start_time),
            media_type=media_type,
        )

    # ── POST /v1/voices/clone ───────────────────────────────────────────────

    @app.post("/v1/voices/clone")
    async def clone_voice(
        audio: UploadFile = File(...),
        name: str = Form(...),
        model: str = Form(None),
        exaggeration: float = Form(0.5),
        prompt_text: str = Form(None),
    ):
        """Clone a voice and persist the cache."""
        try:
            engine = await asyncio.to_thread(get_engine, engine_name)
        except Exception as e:
            raise HTTPException(status_code=503, detail=f"Engine load failed: {e}")

        # Refuse before writing: a stray <name>.wav in the voice dir is listed
        # as a cloned voice by the cache scan, and this engine could never
        # synthesise it. Same guard as preview — see the adapter's
        # `supports_cloning` note.
        if getattr(engine, "supports_cloning", True) is False:
            return JSONResponse(
                status_code=501,
                content={"error": {
                    "message": f"{engine_name} does not support voice cloning: the "
                               f"open-weight release publishes no speaker encoder. "
                               f"Import a voice-style JSON instead.",
                    "type": "invalid_request_error",
                    "code": "cloning_not_supported",
                }},
            )

        voice_dir = _voice_dir()
        voice_dir.mkdir(parents=True, exist_ok=True)
        wav_path = voice_dir / f"{name}.wav"

        raw_bytes = await audio.read()
        suffix = Path(audio.filename or "").suffix.lower() or ".wav"
        wav_bytes = _ensure_wav(raw_bytes, suffix)
        with open(wav_path, "wb") as f:
            f.write(wav_bytes)

        def _do_clone():
            clone_kwargs = {"exaggeration": exaggeration}
            if model:
                clone_kwargs["model"] = model
            if prompt_text:
                clone_kwargs["prompt_text"] = prompt_text
            return engine.clone(audio_path=str(wav_path), voice_name=name, **clone_kwargs)

        try:
            metadata = await asyncio.to_thread(_do_clone)
            return JSONResponse(content=metadata)
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Clone failed: {e}")

    # ── POST /v1/voices/preview ─────────────────────────────────────────────

    @app.post("/v1/voices/preview")
    async def preview_voice(
        audio: UploadFile = File(...),
        prompt_text: str = Form(None),
        preview_text: str = Form(None),
        language: str = Form(None),
        model: str = Form(None),
        offline: bool = Form(False),
        output_format: str = Form("pcm"),
    ):
        """Clone temporarily and stream a test phrase.

        Always emits raw PCM (s16le, 24kHz, mono). Node transcodes to
        whatever format the browser needs (mp3 for MediaSource). This
        matches the /v1/audio/speech path where the worker returns PCM
        and Node owns all codec output.
        """
        try:
            engine = await asyncio.to_thread(get_engine, engine_name)
        except Exception as e:
            raise HTTPException(status_code=503, detail=f"Engine load failed: {e}")

        # Force PCM — Node handles all transcoding via ffmpeg.
        output_format = "pcm"

        if getattr(engine, "supports_cloning", True) is False:
            return JSONResponse(
                status_code=501,
                content={"error": {
                    "message": f"{engine_name} does not support voice cloning: the "
                               f"open-weight release publishes no speaker encoder. "
                               f"Import a voice-style JSON instead.",
                    "type": "invalid_request_error",
                    "code": "cloning_not_supported",
                }},
            )

        import tempfile
        tmp_wav = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        try:
            raw_bytes = await audio.read()
            suffix = Path(audio.filename or "").suffix.lower() or ".wav"
            wav_bytes = _ensure_wav(raw_bytes, suffix)
            tmp_wav.write(wav_bytes)
            tmp_wav.close()

            preview_name = f"__preview__{os.urandom(4).hex()}"

            # Redirect cache to previews dir. MUST stay redirected until the
            # generate() generator is fully consumed — engines like F5-TTS
            # resolve their reference files (wav + transcript) from cache_dir
            # lazily at generation time, not at clone/load time.
            saved_cache = getattr(engine, "cache_dir", None)
            previews_dir = _voice_dir() / "previews"
            previews_dir.mkdir(parents=True, exist_ok=True)
            engine.cache_dir = previews_dir
            # Capture the transcript used for cloning (either user-provided
            # or auto-transcribed). Exposed via X-STT-Transcript header so
            # the dashboard can show what Whisper heard.
            stt_transcript = prompt_text or ""
            try:
                clone_kwargs = {}
                if model:
                    clone_kwargs["model"] = model
                if prompt_text:
                    clone_kwargs["prompt_text"] = prompt_text
                clone_meta = await asyncio.to_thread(
                    engine.clone, str(Path(tmp_wav.name)), preview_name, **clone_kwargs
                )
                # If clone returned a transcript (dots does), use it.
                if isinstance(clone_meta, dict) and clone_meta.get("prompt_text"):
                    stt_transcript = clone_meta["prompt_text"]
                await asyncio.to_thread(engine.load_voice, preview_name)
            except Exception:
                if saved_cache is not None:
                    engine.cache_dir = saved_cache
                raise
        finally:
            os.unlink(tmp_wav.name)

        phrase = preview_text or "This is a preview of the cloned voice."
        gen_kwargs = {}
        if model:
            gen_kwargs["model"] = model
        if language:
            gen_kwargs["language"] = language
        gen_kwargs["voice_name"] = preview_name
        gen = engine.generate(phrase, **gen_kwargs)

        # Track preview cache files for cleanup after streaming completes.
        preview_cache_files = []
        if previews_dir.exists():
            preview_cache_files = list(previews_dir.glob(f"{preview_name}*"))

        def _cleanup_preview():
            """Clean up preview cache files — previews are temporary."""
            if saved_cache is not None:
                engine.cache_dir = saved_cache
            for cache_file in preview_cache_files:
                try:
                    cache_file.unlink()
                except Exception:
                    pass
            # Also remove the in-memory spk2info entry if present
            try:
                spk = getattr(engine.model, "frontend", None)
                if spk is not None and hasattr(spk, "spk2info"):
                    spk.spk2info.pop(preview_name, None)
            except Exception:
                pass

        # Build headers exposing the STT transcript (if any) for the dashboard.
        preview_headers = {}
        if stt_transcript:
            preview_headers["X-STT-Transcript"] = stt_transcript

        # Offline path: buffer all audio, return single response.
        # Matches the /v1/audio/speech offline behavior.
        if offline:
            try:
                audio_bytes = b"".join(encode_stream(gen, output_format))
            finally:
                _cleanup_preview()
            if not audio_bytes:
                raise HTTPException(status_code=500, detail="TTS engine produced empty audio")
            return Response(
                content=audio_bytes,
                media_type=get_media_type(output_format),
                headers=preview_headers,
            )

        # Streaming path
        def stream_preview():
            try:
                for chunk in encode_stream(gen, output_format):
                    yield chunk
            finally:
                _cleanup_preview()

        return StreamingResponse(
            stream_preview(),
            media_type=get_media_type(output_format),
            headers=preview_headers,
        )

    # ── POST /v1/voices/mix ─────────────────────────────────────────────────

    @app.post("/v1/voices/mix")
    async def mix_voices(req: MixVoiceRequest):
        """Blend two voices (engine-specific, currently Kokoro only)."""
        try:
            engine = await asyncio.to_thread(get_engine, engine_name)
        except Exception as e:
            raise HTTPException(status_code=503, detail=f"Engine load failed: {e}")

        if not hasattr(engine, "pipeline") or not hasattr(engine.pipeline, "get_voice_style"):
            raise HTTPException(status_code=400, detail="Current engine does not support voice blending")

        def _do_mix():
            style_a = engine.pipeline.get_voice_style(req.voice_a)
            style_b = engine.pipeline.get_voice_style(req.voice_b)
            blended = style_a * req.ratio + style_b * (1 - req.ratio)
            if not isinstance(blended, torch.Tensor):
                blended = torch.from_numpy(blended)
            voice_dir = _voice_dir()
            if req.name.startswith("_preview_"):
                voice_dir = voice_dir / "cache"
            voice_dir.mkdir(parents=True, exist_ok=True)
            cache_path = voice_dir / f"{req.name}.{engine.engine_name}.pt"
            torch.save(blended, str(cache_path))
            return {
                "voice_id": req.name,
                "name": req.name,
                "category": "blended",
                "engine": engine_name,
                "cache_file": str(cache_path),
            }

        try:
            result = await asyncio.to_thread(_do_mix)
            return JSONResponse(content=result)
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Blend failed: {e}")

    # ── DELETE /v1/voices/{voice_id} ────────────────────────────────────────

    @app.delete("/v1/voices/{voice_id}")
    async def delete_voice(voice_id: str):
        """Delete a cloned or blended voice."""
        voice_dir = _voice_dir()
        deleted = []
        for dir_path in (voice_dir, voice_dir / "previews"):
            for ext in (".wav", ".pt", ".f5tts.txt"):
                p = dir_path / f"{voice_id}{ext}"
                if p.exists():
                    p.unlink()
                    deleted.append(p.name)

        # Also remove engine-specific .pt files
        for pt_path in voice_dir.glob(f"{voice_id}.*.pt"):
            pt_path.unlink()
            deleted.append(pt_path.name)

        if not deleted:
            raise HTTPException(status_code=404, detail=f"Voice '{voice_id}' not found")

        return {"deleted": voice_id, "files": deleted}

    return app


# ── Audio collection / streaming helpers ────────────────────────────────────

def _collect_audio(engine, req: SpeechRequest, gen_kwargs: dict) -> bytes:
    """Collect all audio into a single buffer for offline mode.

    Uses the standardized encode_stream so all formats (wav, pcm, pcm_f32,
    mp3, opus) go through the same code path. Format errors are converted
    to HTTP 400 with a clear message.
    """
    from nspeech.audio_formats import is_supported_output_format, OUTPUT_FORMATS
    if not is_supported_output_format(req.output_format):
        raise HTTPException(
            status_code=400,
            detail=f"Unknown output format: {req.output_format}. Supported: {list(OUTPUT_FORMATS.keys())}",
        )
    gen = engine.generate(req.text, **gen_kwargs)
    try:
        return b"".join(encode_stream(gen, req.output_format))
    except (RuntimeError, ValueError) as e:
        raise HTTPException(status_code=400, detail=str(e))


async def _stream_audio(req, first_tensor, first_final, gen, request: Request, start_time: float):
    """Stream audio chunks. Checks for client disconnect between chunks.

    Uses the standardized encode_stream so all formats (wav, pcm, pcm_f32,
    mp3, opus) go through the same code path. The encoder is built once
    after the first tensor peek (we know output_format at that point),
    then fed the remaining tensors incrementally.
    """
    from nspeech.audio_formats import get_format_info, AudioEncoder

    # NOTE: do not name this `info` — it shadows the module-level `info` logger
    # imported from nspeech.logger, which would make the disconnect log calls
    # below raise `TypeError: 'dict' object is not callable`.
    fmt = get_format_info(req.output_format)
    is_raw = fmt.get("is_raw", False)
    sample_format = fmt.get("sample_format", "s16")

    # Build the compressed encoder once, after the format is known.
    enc = None
    if not is_raw:
        enc = AudioEncoder(req.output_format)

    try:
        # Yield the WAV header once at the start for raw WAV output
        if req.output_format == "wav":
            yield _generate_wav_header(fmt["sample_rate"])

        for tensor, is_final in _chain(first_tensor, first_final, gen):
            if await request.is_disconnected():
                info("client disconnected mid-stream", meta={"ms": int((time.time() - start_time) * 1000)}, category="worker")
                if enc is not None:
                    try:
                        enc._container.close()
                    except Exception:
                        pass
                return

            if is_raw:
                if sample_format == "f32":
                    yield tensor.squeeze().cpu().numpy().astype("float32").tobytes()
                else:
                    yield _tensor_to_pcm_bytes(tensor)
            else:
                chunk = enc.encode_chunk(tensor)
                if chunk:
                    yield chunk

        # Flush remaining compressed packets
        if enc is not None:
            trailer = enc.finish()
            if trailer:
                yield trailer

    except GeneratorExit:
        info("client disconnected (GeneratorExit)", meta={"ms": int((time.time() - start_time) * 1000)}, category="worker")
        return


def _chain(first_tensor, first_final, gen):
    """Yield a pre-peeked chunk, then delegate to the generator."""
    yield first_tensor, first_final
    yield from gen
