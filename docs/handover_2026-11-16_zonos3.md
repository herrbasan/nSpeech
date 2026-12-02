# Handover — Zonos3 integration (2026-11-16)

**Read this first, then `Agents.md`.** Status: **integrated and working**; one perceptual
question is unresolved and is the only reason this is a handover rather than a done
ticket. Everything below is measured, not assumed — numbers are from this session
unless attributed.

---

## 1. Where things stand

ZONOS3-Mini is a first-class nSpeech engine (`model: "zonos3"`) with cloning, a
steering-control surface, and dashboard pages. It builds and runs on Windows, on both
CPU and CUDA. Three engine-side defects were found and fixed along the way, one of them
in shared code and affecting every engine.

**Unresolved:** the user hears the voice "degrade within seconds, then sit in a slightly
muffled, slightly distorted state". Every stage I can measure is clean, and the
engine's own studio was reported *not* to degrade. This is the open item — see §5.

**Nothing is committed.** `git status` shows the Zonos3 work plus an older uncommitted
Gemini/Voxtral batch. Do not `git add -A`.

---

## 2. What is integrated

| piece | file |
|---|---|
| engine adapter (binary process) | `server/engine/zonos3.js` |
| registry entry | `server/engine/registry.json` (`kind: "binary"`) |
| launch spec + defaults | `config.json` → `engines.zonos3` |
| config loader | `server/config.js` (`config.engines`) |
| registry loader | `server/engine/registry.js` (binary entries, `venvExists`) |
| manager wiring | `server/engine/manager.js` (class chosen by `entry.kind`) |
| unload guard | `server/engine/worker.js` (`unload_endpoint: false`) |
| voice cache | `server/voice-cache.js` (binary refresh + no-empty-overwrite) |
| control catalogue route | `server/api/controls.js` → `GET /v1/controls?engine=` |
| transcode fix | `server/transcode.js` (mp3 96k, `dynaudnorm=f=500:g=31`) |
| dashboard | `web/pages/zonos3/{generate,voices}.html`, nav in `web/js/app.js` |
| provider doc | `docs/providers/zonos3.md` |
| probe | `scripts/probe-zonos3-adapter.js` (42 checks, all pass) |

Engine install (built from source, no prebuilt binaries exist):
`D:\DEV\zonos3-trial\ZONOS3-Mini\servers\ggml` — `build\` (CPU) and `build-cuda\`
(CUDA sm89). Weights in `gguf\`: `backbone-ptq.gguf` 632 MB, `zac-keep2.gguf` 431 MB,
`spk-encoder.gguf` 43 MB, `steer.gguf` 0.2 MB, German voices.

## 3. Operating it

- **Restart via nPM** (standing permission): `POST http://127.0.0.1:9333/api/services/nspeech/restart`.
  Never `npm start` / kill the process by name.
- **Engine port 1949**, fixed; spawned and killed by nSpeech. The engine's own studio is
  at `http://127.0.0.1:1949/studio` — useful as a known-good reference.
- **`--gpu` is mandatory** in the CUDA build; the default backend is CPU everywhere
  except Apple Silicon. Startup line `zonos3: backend = …` is the tell.
- Measured: CPU 2.4× RT, CUDA 4.9× RT, ~0.9 GB VRAM, 1.0–1.6 s cold start.

## 4. Model facts that govern the integration

**`language` is not optional.** `GenerateRequest.language` defaults to `en_us` and
selects the *text normaliser* only — never acoustics. Unset, German numerals are spoken
in English. Proven byte-identically: `"40"` + `de` ≡ `"vierzhig"` + `de`, ≠ `"40"` + `en_us`.
The adapter takes `extra_body.language`, else `engines.zonos3.default_language`, else
`400 language_required`.

**Speaker modes.** This checkpoint's default is `reference`, which needs
`zac-encoder.gguf` + `ssl-teacher.gguf` (5.5 GB, not shipped). **Embedding mode** works
from `spk-encoder.gguf` (43 MB) and is also the better clone path per Zyphra's own
evaluation (81.2 vs 69.8 similarity; 77.3 vs 58.1 in the wild). Clones are stored as
clips in `venv/zonos3/voices/` and sent inline — stateless, survives restarts.

**Raw-space controls need a concrete voice.** `who`/`texture`/`room`/`accent` move the
speaker embedding and only exist in embedding mode; with "Engine default" there is no
speaker, and the engine's message blames the mode. nSpeech answers
`400 voice_required_for_controls`. The adapter sends `speaker_mode: "embedding"` **only
when controls are present**, so unsteered renders keep the engine default.

**Controls are a 25-control UI layer, not 65 raw directions.** `GET /v2/controls` → `ui`
gives groups, labels, poles, ranges, safe zones and measured effect strings; the
dashboard builds itself from it. Doses compile as `v>0 → map["+"]×v`, `v<0 → map["-"]×|v|`.

## 5. The open problem — **RESOLVED 2026-11-16, see below**

**Symptom (user, repeated over several rounds):** the voice degrades within seconds of a
render starting, then stabilises in a slightly muffled, slightly distorted state; a new
chunk clears it. Observed with `Melon_EN` (their test voice) in the dashboard.

**What has been ruled out, with numbers:**

| hypothesis | result |
|---|---|
| clipping in the s16 conversion | peaks ≤0.80 on the raw f32 stream inside 45 s; 0 samples above full scale |
| the engine's −1 dBFS soft limiter | 0.00 % of samples within 0.15 of the knee throughout |
| quantisation / bf16 trunk | identical ×1.8–2.1 ramp on the fp32 CPU build |
| the decode path | prefix k=1, prefix complete-frame and whole-at-EOS give **identical** centroid traces (748→602 Hz, same per-second pattern) |
| the transcode | **this was a real bug and is fixed** — see §6 |
| nSpeech's request shape | inline clip vs uploaded speaker id: identical per-second profiles |
| the engine vs nSpeech bandwidth | >12 kHz energy is 0.69 % for a *shipped* voice and 0.00 % for Melon_EN |
| monotonic spectral decay | none measurable: the centroid trace is non-monotonic (251 Hz at 9 s, 834 Hz at 10 s) and follows phonemes |

**The one reproducible model behaviour:** RMS climbs ×1.6–2.1 within a single request
(measured on CUDA and CPU, every decode mode, every voice). Every request restarts at
the same level, so a chunk boundary resets it. Steady-state mitigations tested and
insufficient: `speaker_cfg_scale: 2.5` (×2.10 → ×1.58), `condition_values.loudness: -24`
(→ ×1.51), `headroom_db` (attenuates only).

**Why this is still open:** the user's own studio test with the same voice was reported
*stable*, but the studio's streamed output is measurably identical to the buffered
output my A/B files came from. Either that test differed (different text/voice, or a
short single line — the studio renders one line per request), or what is heard is the
level ramp rather than loss of definition.

**Next step that would settle it, and has not been done:** cut one 17 s render into
five-second pieces so each piece is a fresh request, and have the user compare that
against the single continuous render. If the pieces sound clean, the ramp is the cause
and `maxChars` is the knob. If they still degrade, the cause is inside a *single*
request and none of the above is it.

### Resolution (2026-11-16, later session)

The user's studio observation pointed at the mechanism: the studio **also**
starts slightly crisper and settles — but within a second, because it renders
one LINE per request (`studio/src/state/lines.ts`, `DEFAULT_GAP = 0.35` s,
confirmed in source). Every fresh request resets the drift; the studio's
requests are too short to accumulate much of it. nSpeech's 1200-char chunks
ran ~50 s each — long enough to drift deep and stay there.

Measured with two new tools (`scripts/analyze-spectrum.js` — ffmpeg
`aspectralstats`/`astats` per-second bins; `scripts/probe-zonos3-drift.js` —
renders both shapes direct against `/v2/generate`, same text + seed + voice):

| render | 4–9 kHz band ratio | verdict |
|---|---|---|
| Melon_EN clone, one 834-char request | −21.6 → **−24.3 dB** over ~17 s, plateau | the muffle the user heard |
| Melon_EN clone, sentence-per-request + 0.35 s gaps | **−20.5 ± 0.7 dB**, flat | studio shape, stable |
| Wolfgang (shipped, de), one 702-char request | HF flat, but RMS **−19.8 → −11.8 dB** (×2.5) | level ramp |
| Wolfgang, sentence-per-request | both metrics flat | studio shape, stable |

So the drift is real, spectral (not just the RMS ramp), voice-dependent in
which metric it hits — and reset by every request boundary. Cloning material
sets the voice's ceiling (§7) but is not the degradation. Note for the ruled-out
table above: "monotonic spectral decay: none measurable" was measured on
centroid, which follows phonemes — the **4–9 kHz band ratio** is the metric
that shows it cleanly.

**Fix:** registry `zonos3.maxChars: 150` + `chunk_strategy: "sentence"`
(exposed as `sentenceChunking` on the adapter). `chunking.js` gained a
`sentenceOnly` plan: sentences are never comma-split or hard-cut — one longer
than the budget stands as its own chunk — and stitch-mode overlap is forced to
0 at sentence scale. `probe-sentence-chunking.js` (7 checks) pins it;
`probe-chunk-gate.js` and `probe-chunk-overflow.js` still pass. Verified E2E
after restart: 834 chars → **10 one-sentence chunks** (log: `maxChars: 150`,
`chunkSizes [73,83,89,89,78,76,83,87,79,88]`, 350 ms gaps) and the output's
band ratio holds −19.6…−22.2 with no downward trend. Ear-test copies in
`logs/zonos3-eval/drift/`: `A-en-cont-DRIFTS.wav` (old shape),
`B-en-lines-STABLE.wav` (studio shape), `e2e-fixed-nspeech.wav` (the fix).

### Resolution addendum (2026-11-16, evening) — the "bright start" was the engine's silence prefill, not the model

David's ear verdict on sentence chunking: every chunk "starts bright and gets less
bright within a second or two" — the per-request startup transient itself. Measured
at 0.25 s bins (`scripts/probe-zonos3-transient.js`): the first quarter-second of a
default request is a **quiet HF noise burst** (band ratio −2.3 dB, flatness 0.83 =
noise, rms −38.7 — 16 dB under speech). Dose-response on `silence_prefill_frames`:
3 (engine default) and 2 → burst; **1 and 0 → clean**. `stream_decode: "whole"`
bursts identically, so it is not the prefix decoder — it is the codec-silence
prefill rows' decoded audio reaching the output. The studio has the same burst
(it uses the server default), which is why the studio also sounded "a bit crisper
at the start".

CFG (`speaker_cfg_scale` 2–3) and `condition_values.fmax` do NOT remove it — the
burst is upstream of conditioning.

**Fix:** the adapter now sends `silence_prefill_frames: 0` on every request
(`extra_body.silence_prefill_frames` overrides; clone previews too). With 0 the
model generates its own ~0.2–0.4 s soft pre-roll (renders get slightly longer —
that is breath, not noise). Residual early-second brightness was content-checked
across initial phonemes (/s/ −11 dB, /n/ −29, /t/ −21): it tracks the phoneme,
i.e. normal speech acoustics, not a model artifact. The adapter probe's WAV-oracle
duration check needed the same prefill (0) in its oracle request, else the
pre-roll difference reads as a resample error.

Ear files: `logs/zonos3-eval/transient/e2e-EN-no-burst.wav` and
`e2e-DE-no-burst.wav` (10/8 sentences, sentence-chunked, prefill 0, through
nSpeech). Adapter probe 42/42, sentence-chunking 7/7 after the change.

## 6. Defects found and fixed (do not regress these)

1. **The transcode was crushing the audio — shared, all engines.**
   `dynaudnorm=f=50:g=5:p=0.95:m=5:b=1` at 64 kbps rode the gain on a 50 ms window:
   crest 6.40 → **4.45**, peak **1.000**, **13 clipped samples** on a source with none.
   Now `dynaudnorm=f=500:g=31` (ffmpeg defaults) + MP3 96 kbps. Verified end to end:
   0 clipped samples.
2. **Silent truncation at `max_tokens` 2000 (133 s).** HTTP 200, valid WAV, text never
   spoken. The engine starts with `--max 6000`.
3. **Shipped voices vanished from the voice list.** `voice-cache` stored the empty
   catalogue produced before the engine was resident. Two fixes: never overwrite a
   non-empty list with an empty one, and refresh binary-engine voices inline whenever
   the engine is resident. The generate page also lists voices *after* the catalogue call,
   because that call is what makes the engine resident.

## 7. Voice reference bandwidth (explains the muffled clone)

99.9 % of each clip's energy sits below these ceilings:

| clip | centroid | 99.9 % below |
|---|---|---|
| `Melon_EN` (clone, user's test voice) | 526 Hz | **8 538 Hz** |
| `Melon.wav` original | 426 Hz | **7 992 Hz** |
| `herrbasan-de` (clone) | 562 Hz | 10 749 Hz |
| `Wolfgang` (shipped) | 1 122 Hz | 13 532 Hz |

A clone cannot exceed its reference. Melon's source is telephone-grade (~8 kHz), so that
voice is inherently dull; the model reproduces it faithfully. **If a brighter clone is
wanted, re-clone from a wideband source.**

## 8. Decisions taken (do not re-litigate without new data)

- **Do not raise the PCM contract to 44.1 kHz.** >12 kHz energy is 0.69 % for the
  brightest shipped voice and 0.00 % for the clone under discussion. A day of plumbing
  through `chunking.js`, `dialogue-audio.js` and `stt.js` would buy an inaudible delta.
- **`maxChars: 150` + `chunk_strategy: "sentence"`, `chunk_silence_ms: 350`** (supersedes
  the original `maxChars: 1200` paragraph-scale decision, 2026-11-16 — see §5 resolution;
  sentence scale is what the studio does and what the drift measurement demands).
  The original reasoning that 350 ms matches the engine's own studio `DEFAULT_GAP` stands.
  Sentence-scale chunking at **250 without** the sentence strategy broke sentences apart
  (comma/hard cuts on long sentences) and was reverted — the strategy flag is what makes
  small chunks safe.
- **`install.py` deliberately untouched.** This engine needs CMake + Ninja + MSVC +
  rustup (+ CUDA) to build from source — heavier than anything else in the project.
  The launch spec points at an existing build.
- **Not wired:** `mixVoices` (501), speech editing (Python worker + FuseAlign + 4 GB LoRA),
  `/v2/phonemize` (private lexicon).

## 9. Gotchas that cost time

- **PowerShell 5.1 reads `.ps1` as ANSI.** German literals inside a script become
  `hÃ¶rte` before reaching the engine, which produced a false "German is broken" verdict.
  Drive `curl.exe --data @body.json` with bodies written as UTF-8-no-BOM, or do the HTTP in
  Python.
- **`/v2/generate` fields:** `text` + `speaker_embedding_id`; `voice` and `input` are
  **not** fields there (they belong to `/v1/audio/speech`). Unknown fields are a 422.
- **`format: "wav"` requires `stream: false`**; streaming is always raw float32 44.1 kHz.
- **`response_format: "wav"` from nSpeech returns headerless s16le PCM** — a pre-existing
  bug of the same class as the documented `flac` case (advertised, not implemented).
  Not fixed.
- **`GET /v2/health` exists** (the ggml server's own liveness route) — `/health` does not.
- The engine's stream is ~4 bytes/sample; if that ever changes, `_toContractPcm`'s input
  format is wrong and the audio will be pitched.

## 10. Artefacts

- Probe: `node scripts/probe-zonos3-adapter.js` (42 checks; spawns the real binary).
- Audio in `logs/zonos3-eval/`: German defaults, the `herrbasan` clone, long-form,
  the truncated over-cap case, the five steering variants, `sentence-chunked.*`,
  `after-transcode-fix.mp3`, and the A/B set `ab-A-native-44k.mp3`,
  `ab-B-current-24k-dynaudnorm.mp3`, `ab-C-proposed-44k-dynaudnorm.mp3` (one take, three
  chains).
- Engine checkout and builds: `D:\DEV\zonos3-trial\ZONOS3-Mini\servers\ggml`.
- Reset state: `DELETE http://127.0.0.1:2233/v1/defaults/zonos3` removes the
  `chunk_silence_ms` dial-in.

## 11. Recommended order if this is picked up again

1. Settle §5 with the five-second-piece listen. Everything else is downstream of it.
2. If the ramp is the cause: expose `maxChars` per engine in the dashboard rather than
   editing `registry.json` between experiments.
3. If a clone sounds dull: check the reference's bandwidth first (§7) — it is the ceiling.
4. Only then consider Phase 3 from the original plan (word-span controls, voice design).
