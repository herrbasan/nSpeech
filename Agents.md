# nSpeech — Project Aims & Activity Log

**Purpose:** This file describes what nSpeech is trying to achieve and tracks significant decisions, changes, and discoveries. It is NOT a technical specification — for that, see [nSpeech_Spec.md](nSpeech_Spec.md).

---

## Project Aims

### Primary Goal

A reliable, consistent TTS **and STT** service with a simple, powerful API that can drive multiple speech engines — local GPU models and cloud providers — behind a single OpenAI-compatible interface. Transcription and text-constrained forced alignment run locally on CPU, independent of any GPU engine lifecycle.

### Engine Strategy (2026-08-16)

| Engine | Role | VRAM | Status |
|--------|------|------|--------|
| **Kokoro** | Always-available workhorse | ~500MB | Primary CPU/slim GPU option |
| **Supertonic 3** | CPU, 31 languages, 44.1 kHz, 10 fixed voices | 0 VRAM (382MB RAM/disk) | Active (2026-11-05) — archived upstream; no cloning |
| **F5-TTS** | Primary GPU quality engine — bilingual EN/DE | ~1-2GB (EN) + 1.35GB (DE) | **User verdict: "fast and better than Chatterbox"** (2026-08-16); German "quite good" at cfg 1.5 (2026-08-29) |
| **Chatterbox Turbo** | GPU alternative | ~2GB | Paralinguistic tags, exaggeration param |
| **VibeVoice** | Multi-speaker dialogue | ~4-6GB | Parked — works but flat delivery. Unique value: multi-speaker |
| **MiniMax** | High-quality cloud | — | Active |
| **ElevenLabs** | Premium cloud | — | Active |
| **Gemini** | Instruction-driven style | — | Active |
| **xAI** | Alternative cloud | — | Active |
| **Voxtral TTS 3** | Cheapest cloud per char ($13/M), 35+ languages | — | Active (2026-10-31) — direct API with cloning; OpenRouter as the no-key fallback |

**F5-TTS notes:** voices are `name.wav` + `name.f5tts.txt` transcript sidecar (both required). Clone auto-trims ref to ~12s at a silence, resamples to 24kHz, auto-transcribes (faster-whisper). Internal chunking with cross-fade — pass full text, single yield. Tunables via `extra_body`: `speed` (duration divisor, 0.8=25% slower), `nfe_step` (16=fast, 64=audiobook), `cfg_strength`, `sway_sampling_coef`, `seed`. Render ~4-7× real-time on 4090.

**VibeVoice notes:** batch-only, no streaming. Script format strictly `Speaker N: text` (numeric IDs). Multi-speaker voice mapping via `extra_body.voices: {1: "Alice", 2: "Bob"}`. flash-attn has no Windows wheel → sdpa default; opt-in via `NSPEECH_VIBEVOICE_ATTN=flash_attention_2`. Model at `venv/vibevoice/models/VibeVoice` (5GB). VRAM exceeds TTS budget if another GPU engine resident.

**Hardware constraint:** BADKID server, RTX 4090 (24GB VRAM). 12GB reserved for Gemma 4 27B LLM, ~1GB for STT service. **TTS budget: 4-6GB VRAM.** F5 (EN+DE bilingual, both checkpoints resident ~3-4GB) + Kokoro fit within budget simultaneously.

**Switching policy (target):** Kokoro always resident. F5-TTS preferred GPU engine. Cloud providers stateless.

### Voice Model

Clients see a flat voice list with three categories:

- **native** — engine built-in voices (Kokoro's 54, Gemini's 30, MiniMax's 332)
- **cloned** — created via dashboard from reference audio
- **preset** — saved voice configuration (voice + instructions + settings)

The dashboard is the **admin UI** — voice creation, preset management, engine switching are admin operations, not client operations. Clients only list voices and generate speech.

### API Philosophy

- OpenAI-compatible where possible, nSpeech extensions where necessary
- `extra_body` for engine-specific tuning (optional, silently ignored if unsupported)
- Per-request blend for on-the-fly voice mixing (no saved voice needed)
- Streaming first, batch optional

---

## Activity Log

### 2026-12-02 — Engine update sweep; F5-TTS upgraded 1.1.22 → 1.2.0

**Asked:** "check if there is updates to the engines we are using." Swept PyPI pins, HF models, GitHub repos, and the free cloud model-listing endpoints (`_scratch/check-engine-updates.cjs`, reusable). Findings: F5-TTS 1.2.0 (2026-11-26), 5 ZONOS3-Mini upstream PRs after our Nov-13 build, a new Mistral `voxtral-mini-tts-2603` beside `voxtral-mini-tts-3-0`, and a VibeVoice community-fork sync with upstream (Nov 28). Everything else current: Kokoro (v1.0 model; only kokoro-onnx 0.5→0.6.1), Chatterbox 0.1.7, faster-whisper 1.2.1, MiniMax (2.8 still flagship), ElevenLabs, Gemini 3.8, xAI (Grok Voice 2.0 was S2S-only), Supertonic (archived, frozen by design). **David: "ignore everything but the F5 updates for now"** — the rest is parked, recorded in workshop memory #7608.

**F5 1.2.0 fixes that matter here:** rope-buffer precision during inference — can infer to the maximum length seen in training (this engine has no chunk gate, so long-form is the beneficiary); step-t precision under bf16 (high-nfe renders); PyTorch 2.6 device detection. 1.1.23 fixed **speed being ignored on short text** outside streaming — directly our `speed` param.

**Done:** `f5-tts==1.2.0` pip-installed in `venv/f5tts` (the adapter imports only `f5_tts.model.utils.seed_everything` — unchanged API); [requirements/f5tts.txt](requirements/f5tts.txt) pinned exact; restarted through nPM. **Verified:** `scripts/smoke-f5-bilingual.py` — DE 6.7 s / EN 5.9 s, identical to the 2026-08-29 baseline, both checkpoints resident at 1.4 GB; live speed A/B through `/v1/audio/speech` on a 19-char German sentence: speed 1.0 → 1.27 s, speed 0.8 → 1.59 s, **ratio 1.252 ≈ 1/0.8** — the short-text speed fix confirmed end to end. Ear files: `logs/bilingual-{de,en}.wav`.

**Parked (deliberate):** ZONOS3 rebuild — its top-p nucleus fix (PR #7, sampling now matches the reference implementation exactly) is the interesting one for the CUDA/CPU divergence we measured; Voxtral 2603 probe is paid. Both await David's go.

### 2026-12-02 (later) — German fine-tune A/B: marduk-ra 1.01M rejected by ear; aihpi 420k confirmed

**Asked:** "can we try this older german fine-tune?" — the `marduk-ra/F5-TTS-German` alternative found in the sweep (1.01M training steps vs our 420k, Emilia dataset, CC-BY-NC, last touched Nov 2024).

**Mechanics that mattered:** marduk's `vocab.txt` is the base 2545 entries **plus 579 appended** — the checkpoint's embedding table is sized from the vocab file, so it cannot load without an explicit `vocab_file`. The adapter gained `NSPEECH_F5_VOCAB_DE` (mirrors `NSPEECH_F5_CKPT_DE`; unset for the current checkpoint, so behavior is unchanged). Reusable A/B probe: `scripts/probe-f5-german-ab.py` (`--ckpt/--vocab/--text-file/--nfe`).

**Measured before the ear:** both checkpoints rendered the same text/voice at nfe 64 — short passage: 12.3 s each, 1.3× RT; 1099-char narration: 76.8 s each, 3.7–3.9× RT, peak 0.95. ASR round-trip clean on both (no vocab corruption; "3. November 2026" perfect; a "3.200" reading diverged between them — one data point, not a verdict).

**Verdict (David, on the 76.8 s narration pair): "Marduk is a lot worse."** Longer training ≠ better delivery. Trial closed: checkpoint + vocab deleted (1.35 GB reclaimed), scratch files removed. Winner's ear file kept: `logs/f5german-ab/long-a-aihpi-420k.wav`. The `NSPEECH_F5_VOCAB_DE` support stays — tested, generic, and the install path for any future fine-tune whose vocab extends the base. No restart needed (the env is unset everywhere; the worker picks the adapter change up at its next restart).

### 2026-11-17 — Dashboard engine switcher was dead: a stranded guard flag ate every switch

**Reported:** "the change you made doesnt honor the CPU always available but one GPU engine being selected as running", then "I can't switch to F5 tho it is set as default", plus "the voice options it gives me are the options for F5".

**Two separate things.** (1) The resting state *was* wrong — my fault: parking the engine on Kokoro last night to unload Zonos3 left a CPU engine holding the `current` slot with no GPU engine running. Correct invariant: Kokoro+Supertonic (`gpu:false`) always resident AND one GPU engine current. Restored by switching f5tts (current+default+loaded, both CPU engines still loaded — `getWorker`'s GPU exclusion never unloads `gpu:false` engines, so the invariant machinery was never broken). (2) The dashboard **could not** switch: reproduced live — dropdown accepts F5, value moves, popup closes, and **no request leaves the page** (zero entries in the server log all day).

**Root cause, a race + fail-loud interacting.** `initNav()` (runs immediately) fetches `/engine` and calls `syncEngineSwitcher(dashboard)` — while `populateEngineSwitcher()` is still awaiting `/v1/admin/engines`, so the select is empty. nui_wc2's `setValue()` (fail-loud since the 2026-09-10 submodule sync) **throws a RangeError** on unknown values → `syncingEngineSwitcher = true` is set before the throw and never reset (no try/finally) → **the guard is stranded at true** and the `nui-change` handler silently returns on every user switch for the rest of the session. The thrown error vanishes into `initNav`'s `.catch(() => buildNavigation('kokoro'))`. Whichever fetch answers first decides the session — which is why it's intermittent. "F5 voices shown anyway" was correct per-page behavior (pages address engines explicitly), which made the dead switcher look like an engine mix-up.

**Fix** (`web/js/app.js` `syncEngineSwitcher`): skip syncs whose value has no option yet (`getItems()` membership — the post-populate `initNav` re-syncs once options exist), and wrap `setValue` in try/finally so the guard can never outlive the call. **Verified live**: reload → real dropdown pick → `POST /v1/admin/engine` fires → cold start → `current=f5tts, default=f5tts`, kokoro+supertonic still loaded. The stale-tab case also can't hurt anymore: a page that loaded before a server restart simply 404s nothing — the switcher now always sends.

**Noted, not chased:** the server process bounced twice around 21:06–21:07 last night (nPM auto-restart, no error logged — hard crash in the end-of-session window with multiple probe processes and engine spawns). Up cleanly for 22 h since; the nPM error log shows nothing new.


### 2026-11-16 (final verdict) — Zonos3 within-request degradation is an upstream model limitation; nSpeech exonerated by the vendor's own studio

**David, after rendering in the engine's own studio:** "actually, the degradation is the same in the studio.. so its not us.. the tech is broken."

That is the decisive test — the same slow low-pass ramp in Zyphra's studio, in their default reference mode, with their shipped voices. Everything nSpeech-side has now been either fixed (transcode crush, prefill noise burst, seam level/noise, chunk scale, speaker mode) or proven irrelevant — the residual dulling is the model. This matches the lineage evidence gathered the same evening: Zyphra's tech report (embedding mode is a post-pretraining finetune; "potential problems with frozen speaker embeddings"), the 9/11-recurrent backbone, and the old Zonos folk-limit ("30 seconds is the limit", Zyphra/Zonos#98).

**Where this leaves the engine:** short-form is fine (quality, speed, 43 languages, cheap cloning). Long-form narration should stay on F5 / cloud engines per the engine strategy. The whole Zonos3 integration remains uncommitted trial work; the analysis tooling (`analyze-spectrum.js`, the drift/transient/matrix probes) is engine-agnostic and stays useful.

**Optionally offered (not done, public-facing):** file an upstream issue on Zyphra/ZONOS3-Mini with our measurements — the per-second spectral methodology, the reference-vs-embedding drift table, the minimal-pair design. Their issue tracker is empty; this data would be new to them. Awaiting David's go.


### 2026-11-16 (drift solved) — Within-request degradation measured and fixed: sentence-scale chunks

**Asked:** "our generations always degrade in quality after a few seconds, it does stabilize but at a degraded point." With the observation that the engine's own studio also starts slightly crisper but "is stable within a second and stays stable" — ours degrade longer and go more muffled. That observation was the key.

**The mechanism, confirmed from source + measurement.** The studio renders **one line per request** and joins them client-side with a 0.35 s gap (`studio/src/state/lines.ts` `DEFAULT_GAP`, `audio/render.ts` — read in the ZONOS3-Mini checkout). nSpeech sent ~1200-char (~50 s) chunks. The model drifts **within a single request**; every fresh request resets it. Short studio lines = drift never accumulates; our long chunks = drift deep and park there. The earlier "maxChars 1200 mirrors the studio" mirrored the gap, not the request scale.

**Measured with two new tools:**
- `scripts/analyze-spectrum.js` — per-second spectral bins via the bundled ffmpeg (`astats` RMS, 4–9 kHz band ratio, `aspectralstats` centroid/rolloff85/flatness); reads files or raw f32/s16.
- `scripts/probe-zonos3-drift.js` — same text + seed + voice rendered both ways, direct against `/v2/generate`.

| render | 4–9 kHz band ratio | verdict |
|---|---|---|
| Melon_EN clone, one 834-char request | −21.6 → **−24.3 dB** over ~17 s, plateau | the muffle |
| Melon_EN clone, sentence-per-request, 0.35 s gaps | **−20.5 ± 0.7 dB**, flat | studio shape |
| Wolfgang (shipped), one 702-char request | HF flat, RMS **×2.5** (−19.8 → −11.8 dB) | level ramp |
| Wolfgang, sentence-per-request | both flat | studio shape |

The drift is spectral on clones, level on shipped voices — voice-dependent — but a fresh request fixes both. Cloning material sets the ceiling (see the band-limit entry below) but is **not** the degradation. The earlier "no monotonic spectral decay" ruling had looked at centroid, which follows phonemes; the band-ratio metric shows the decay cleanly.

**Built:** registry `zonos3.maxChars: 1200 → 150` + `chunk_strategy: "sentence"`; adapter getter `sentenceChunking`; `chunking.js` `sentenceOnly` plan — sentences are never comma-split or hard-cut (an oversized sentence stands as its own chunk; the budget is a quality target, not a provider law), packing joins with a space, stitch-mode overlap forced to 0 at sentence scale. Other engines byte-identical in behavior (flag defaults false).

**Why the 2026-11-15 revert of "sentence-scale 250" doesn't apply:** that attempt used plain maxChars 250, which comma/hard-cut long sentences — the strategy flag is what makes small chunks safe.

**Verified:** `probe-sentence-chunking.js` 7/7 (packing, no cuts, lossless rejoin, overlap 0, stream plumbing, legacy hard-cut unchanged); `probe-chunk-gate.js` + `probe-chunk-overflow.js` still pass; `probe-zonos3-adapter.js` **42/42** (its maxChars check was stale at 4000 — updated to the sentence strategy; its "port released" check is skipped when the running server owns 1949). E2E after nPM restart: 834-char request → log `maxChars: 150, chunkCount: 10, chunkSizes [73…88]` (one sentence each), 350 ms gaps, and the delivered PCM's band ratio holds −19.6…−22.2 with **no downward trend**. Ear-test copies: `logs/zonos3-eval/drift/{A-en-cont-DRIFTS,B-en-lines-STABLE,e2e-fixed-nspeech}.wav`.

**Docs:** handover §5 marked RESOLVED with the table + fix; §8 decision superseded; `docs/providers/zonos3.md` drift section now states the sentence strategy and the measurement.

**Open:** David's ear verdict on the 800-char files (`logs/zonos3-eval/transient/e2e-800-{EN,DE}.wav`); `response_format: "wav"` still returns headerless PCM (pre-existing, documented).

### 2026-11-16 (night) — Ear verdicts drive the final shape: 800-char chunks, drift accepted

**Reported on the sentence-chunked files:** "the intonation is still very odd, you need to make longer way longer chunks. And there is an audible blib at the start and the voice sounds like fading in."

**Both points taken.** Sentence-per-request kills prosody: every sentence rendered with zero discourse context reads flat/odd. The studio gets away with line-per-request because its users *author* lines; arbitrary prose needs paragraph context. And the start artifacts: re-measured prefill dose table on a fresh seed — the artifact **character varies per render** (prefill 3 → bright noise, prefill 1 → a −46 dB low-frequency thump at flatness 0.94, prefill 0 → sometimes clean, sometimes a soft self-generated pre-roll that reads as fade-in). Per-prefill tuning is fragile; at paragraph scale the start is a once-per-minute event.

**Final shape:** registry `maxChars: 150 → 800` with `chunk_strategy: "sentence"` unchanged — paragraph-scale chunks (834 chars → `[745, 88]`, nine sentences of context in chunk 1), splits only between sentences, `silence_prefill_frames: 0` kept. E2E verified: head starts at speech level (no burst signature), HF drifts only ~1 dB over 30 s on the verification render, level ramp gentle (−21 → −19.5 dB). The within-request drift (2026-11-16 drift entry) returns at this scale — **accepted trade**: odd intonation was judged worse than slow tonal drift, which was never fully gone even in the studio.

**If the chunk-head artifact ever needs killing:** the next lever is a leading-silence/artifact trim per chunk (the RMS-window machinery exists in `dialogue-audio.js`), not more prefill tuning.

**Probes updated:** adapter check now pins maxChars 800; 42/42, sentence-chunking 7/7.

### 2026-11-16 (research + reference mode) — Drift root cause found in Zyphra's own architecture; reference mode is the fix and it's wired in

**Asked:** "can you research this .. it is a bit of a game breaking problem."

**Research findings (sources: Zyphra's tech report arXiv 2611.16525, the ZONOS3-Mini release blog, the ggml README, Zyphra/Zonos issue #98):**
- **Embedding mode is a short post-pretraining finetune; reference mode (up to 60 s of the clip's codec tokens in the prompt) is what the model was pretrained with.** Their report: embeddings win short-item similarity (81.2 vs 69.8) but "raw references carry prosody and recording conditions" — and they flag "potential problems with frozen speaker embeddings on target audio".
- The backbone is 9 Gated DeltaNet (recurrent) + 2 global-attention layers: one embedding row is a thin anchor over a long generation; an in-context token prefix is not.
- The old Zonos line had the same folk-limit ("30 seconds is the limit", issue #98) with client-side line chunking as the community answer — the studio does the same, in reference mode (the engine default).

**Measured (50 s renders, same text + seed):** reference mode removes the within-request brightness drift for wideband references — Wolfgang flat AND 4–5 dB brighter; Herrbasan_DE flat on both axes; **Melon_EN (8 kHz telephone clip) still drifts in both modes — the clip itself is the bottleneck**. The level ramp persists in both modes (seam smoothing already handles it). David supplied a longer clip (`scratch/Melon_3.mp3`, 35 s / 12 kHz) → cloned as `Melon_3` → **flat on both axes through the full nSpeech stack** (HF −20.8…−21.3, RMS ±0.6, seam included, 54.6 s in 3 s).

**Built:** the 5.6 GB encoder pair (`zac-encoder.gguf` + `ssl-teacher.gguf`) fetched into the engine's `gguf/`; `engines.zonos3.reference_encoder` config block (`server/config.js` + `server/engine/registry.js` pass-through); `cloneVoice` auto-encodes `<name>.codes.npy` via an **async** `zac-encoder-cli` spawn; clones with codes render in reference mode automatically (inline `speaker_reference_codes`, `readCodesNpy` parser in `server/engine/zonos3.js`); `extra_body.speaker_mode: "embedding"` and any `controls` force embedding; `deleteVoice` removes codes with the clip; voice listing carries `reference_codes`.

**Two production bugs found while wiring (both fixed):** `spawnSync` for the encoder froze the server's event loop for the 6 s model load (now async spawn); and the adapter probe spawned a second engine beside the resident one — the stillborn child + owner-exit EPIPE killed the resident engine under a live clone request, twice. The probe now *adopts* a resident engine (no spawn, no stop — "Worker is idle" fixed by setting state in the adoption branch). Adapter probe 41/41 in adoption mode, engine survives.

**Ear files:** `logs/zonos3-eval/refmode/melon3-e2e.wav` (the full stack), `melon-EN-reference-745.wav` (old clip, reference mode — still drifts), `herrbasan-DE-reference.wav`, `wolfgang-{embedding,reference}.wav`.

**Open:** David's ear verdict on `melon3-e2e.wav`; the old `Melon_EN` voice still exists with its codes (auto-encoded) — it now renders reference mode too but stays drift-prone; consider deleting it in favour of `Melon_3`.

### 2026-11-16 (late) — Seam smoothing: trim the pre-roll, flatten the ramp; drift confirmed a model limit

**Reported on v3:** "the break is extreme now because it had more time to degrade, at s 55-56… either doing something very wrong or a harsh limitation we don't understand."

**The break, quantified** (analyzer on the v3 file): the seam at ~53.6 s is a brightness jump — centroid 1824 Hz (chunk 1 end) → 4068 Hz (chunk 2 start) with a noise-like onset (flatness 0.53). Level was already flat in that render; the audible break = dull→bright contrast + noisy pre-roll + full-stop gap.

**Drift is a model limit, now from three directions.** (1) Prefill A/B at 50 s: the slow decay is NOT prefill-related (both values drift −1…−1.2 dB HF, +1.4–1.7 dB RMS, saturating ~20 s; the morning's −3 dB was a worse draw — depth varies per render). (2) Knob matrix at chunk scale (`scripts/probe-zonos3-drift-matrix.js`): cfg3 broke entirely (3 s render, early EOS), cfg2 darkens and ramps more, fmax-mid flattens HF but explodes the level ramp (+5.8 dB), fmax-hi decays worse. Nothing usable. (3) The engine's continuation machinery (LACI) needs alignment heads this server doesn't load (`laci_languages: []`). Zyphra's own issue #98 says the same: "30 seconds is the limit… the longer the generation the less it sounds like the clone."

**So the seam itself is engineered quiet** (`server/chunk-seams.js`, new): per chunk — head trimmed to 40 ms before first speech (kills the breath/noise pre-roll), tail trimmed past a 120 ms guard, and a ±6 dB-capped, 2 s-smoothed gain curve holds the chunk at its **opening** speech level (pauses skipped, never amplified). Registry `chunk_seams: "smooth"` → adapter `smoothChunkSeams` → applied in `generateChunkedStream` (chunked path only; single requests untouched). Verified: `probe-chunk-seams.js` 6/6 (synthetic ramp+noise fixture); E2E logs `chunk seams smoothed {trimmedMs: 640/627}` and the seam region measures **−19.0…−19.4 dB flat** with no noise onset. Ear files: `logs/zonos3-eval/transient/e2e-seams-{EN,DE}.wav`.

**Deliberately not corrected:** the HF tilt (1–3 dB, render-dependent) — needs a time-varying shelf, and level+noise dominate the audible break. That is the next lever if the seam still reads.

### 2026-11-16 (evening) — The repeated "bright start" was the engine's silence prefill burst, not the model

**Reported:** sentence chunking "just repeats the frequency reduction in every chunk, it always starts bright and gets less bright within a second or two… harder to listen to, always having this tonal transition at every sentence."

**Measured at 0.25 s bins** (`scripts/probe-zonos3-transient.js`, new): the first quarter-second of a default request is a **quiet HF noise burst** — band ratio −2.3 dB, flatness 0.83 (noise), rms −38.7 (16 dB under speech). Dose-response: `silence_prefill_frames` 3 (engine default, 0.2 s) and 2 → burst; **1 and 0 → clean** (step 19.2 → 8.2 dB). `stream_decode: "whole"` bursts identically → not the prefix decoder; it is the codec-silence prefill's own decoded audio reaching the output. The engine's studio uses the default, so the studio's "slightly crisper start" is the same burst. CFG 2–3 and `condition_values.fmax` (both probed) do nothing against it.

**Fix:** adapter sends `silence_prefill_frames: 0` on every request (extra_body overrides; clone-preview path too). The model then generates its own ~0.2–0.4 s soft pre-roll (renders slightly longer — breath, not noise). Residual early-second brightness is content: across initial phonemes /s/ −11 dB, /n/ −29, /t/ −21 (`_scratch` phoneme probe) — it tracks the phoneme.

**Verified:** adapter probe 42/42 (its WAV-duration oracle needed the same prefill 0 in the oracle request, else the pre-roll delta read as a resample error — fixed); sentence-chunking 7/7; E2E EN+DE renders through nSpeech confirm the delivered PCM starts at speech shape (no noise-flatness bin). Ear files: `logs/zonos3-eval/transient/e2e-{EN,DE}-no-burst.wav`.

### 2026-11-16 — Settled: the clone was band-limited, not the pipeline; don't raise the 24 kHz contract

**User's listening report on three A/B files derived from ONE untouched engine render:** "all three start with more definition and become more muffled as it goes along". Since every file shares one source WAV, the dulling could only be in the engine's own output — which reframed the whole investigation.

**Measured on that source (`ab-source-44k.wav`, 44.1 kHz, straight from the engine):** energy above 12 kHz is **0.000 % in every single one-second window, including the first**. Spectral centroid falls 570 → 409 Hz across 16.8 s (−28 %). So nSpeech's 24 kHz contract was never the cause of the muffling — the audio arriving at the adapter already had nothing above 12 kHz to discard.

**The cause is the reference clip.** 99.9 % of its energy sits below these ceilings:

| clip | centroid | 99.9 % below |
|---|---|---|
| `Melon_EN` (the voice the user tests) | 526 Hz | **8 538 Hz** |
| `Melon.wav` original | 426 Hz | **7 992 Hz** |
| `herrbasan-de` (clone) | 562 Hz | 10 749 Hz |
| `Wolfgang` (shipped) | **1 122 Hz** | **13 532 Hz** |

Melon's source is band-limited to ~8 kHz — telephone-grade. A voice clone cannot exceed its reference, so that voice is inherently dull, and the model reproduces it faithfully. The residual darkening over the request (−28 % centroid) is the model and matches everything else measured about per-request drift.

**Decision: do not raise the PCM contract.** Even a shipped voice carries only 0.69 % of its energy above 12 kHz, and the clone in question carries 0.00 %. A day of work plumbing a 44.1 kHz path through `chunking.js`, `dialogue-audio.js` and `stt.js` would buy an inaudible delta. Recorded here so it is not re-proposed.

**If a brighter clone is wanted:** re-clone from a wideband reference (44.1 kHz studio recording). `herrbasan-de` at 10.7 kHz is already better than Melon's 8 kHz.

### 2026-11-15 (root cause) — the "bit-crush" was nSpeech's transcode, not Zonos3

**User verdict:** "it degrades within seconds actually and the short chunks breaks apart sentences" — which killed the drift theory. Drift cannot show up in seconds, and the files I had measured were clean.

**The fault was mine, in `server/transcode.js`.** The playback chain encoded for the browser with `libmp3lame -b:a 64k -ar 32000` and **`dynaudnorm=f=50:g=5:p=0.95:m=5:b=1`**. A 50 ms frame with a 5-frame gaussian is a fast gain rider: it chases the signal, compresses dynamics and then drives the encoder into clipping. Measured on one render whose *source* was clean:

| chain | crest | HF% | peak | clipped |
|---|---|---|---|---|
| source PCM from the engine | 6.40 | 9.29 | 0.692 | **0** |
| current 64k + `f=50:g=5` | **4.45** | 6.79 | **1.000** | **13** |
| 64k, no dynaudnorm | 6.33 | 9.21 | 0.643 | 0 |
| `f=500:g=31` p=0.85, 96k | 6.47 | 8.80 | 0.868 | 0 |

So the model's audio was fine and the transcode was crushing it — on a schedule fast enough to read as "degrades within seconds", and reacting to level so it got worse as the voice pushed. It also explains why every model-side measurement I took looked healthy while the user heard damage: I was measuring the PCM, they were hearing the MP3.

**Fixed:** `buildLoudnessFilter` now uses ffmpeg's own defaults (`f=500:g=31`) with the configured peak, and MP3 at **96k**. The peak target matters too — dynaudnorm aims at it but the encoder overshoots, so 0.95 still clipped one sample; `config.json`'s 0.80 has headroom. Verified end to end on the MP3 the dashboard receives: 192.6 s, **0 clipped samples**.

**Chunking walked back to paragraph scale** (`maxChars` 250 → 1200, `chunk_silence_ms` 350 kept): the sentence-scale split was a reaction to a fault that turned out to be elsewhere, and it broke sentences apart. A 2 740-char passage now plans 3 chunks of ~1 100 chars. The measured in-request drift is real but slow and was never the loud symptom — this engine's `maxChars` is the knob if it ever becomes the loud one.

**Method note, worth keeping:** the user's "within seconds" was the fact that refuted a whole line of investigation. A drift theory that predicts minutes cannot explain a seconds-scale symptom, and no amount of per-window analysis of the correct file would have found it — the defect was one process downstream of everything I measured.

### 2026-11-15 (drift) — researched, and the answer is the engine's own sentence-per-request pattern

**Still degraded after chunking at ~45 s**, and the user's next observation reframed it: "it degrades within 20 s to the max and then resets". A fixed short period does not fit a slow ramp, so the model of the fault was wrong.

**Research, in the order it paid off:**

1. **Zyphra's own Zonos v0.1, issue #98** — "30 seconds is the limit. no matter the nr of words", and "I did also notice with the longer generations the less it sounds like the clone. Which is why they probably limit it to 30 seconds." The family is *known* to lose voice fidelity across a long generation; the 30 s cap is deliberate.
2. **Zonos3's own studio source says what the intended unit is.** `studio/src/state/lines.ts` — "a script split into lines… takes per line". `splitScript()` splits on line breaks **and sentence ends** (`/(?<=[.!?…])\s+(?=\S)/`); `renderLine()` sends *each line as its own `GenerateRequest`*; lines are assembled with `DEFAULT_GAP = 0.35` s. The author's unit is **one sentence per request** — not a 700-character block.
3. **sglang's Zonos3 cookbook** confirms streaming PCM differs from non-streaming WAV even at the same seed, which explains the 216 s vs 194 s split seen earlier and means cross-mode comparisons are meaningless here.
4. No ZONOS3-Mini issue or HF discussion reports it (searched both); PR #3 shows the soft limiter is applied on the HTTP path after gain, which is why limiter engagement had to be ruled out by measurement, not by reading.

**Ruled out by measurement before accepting "model drift":** clipping inside 45 s (peaks ≤0.80 on the raw float stream), the output limiter (`%` samples above 0.85 was 0.00 throughout), DC offset (mean ±0.00005), noise floor in pauses (erratic, not rising), and all three decode modes — prefix with k=1, prefix with complete frames, and whole-at-EOS are **identical**, so the decoder is not implicated. Both backends agree, so it is not bf16.

**Changed:** `maxChars` 4000 → 250 (one to three sentences) and this engine's default `extra_body` now carries `chunk_silence_ms: 350`, matching the studio's gap instead of nSpeech's 1 s default. A 2 740-char German passage now plans **16 chunks of 78–248 chars**; the level spread across the whole 190 s is 1.97× with no monotonic ramp, crest factor holds 4.1–7.8 (was compressed to 3.0–3.2), and clipping is **0 samples** (was 2–3).

**Listening copies:** `logs/zonos3-eval/sentence-chunked.{wav,mp3}`, plus `melon-en-long.{wav,mp3}` for Melon_EN, so the model can be judged outside the browser player.

### 2026-11-15 (final) — Zonos3 drifts within a request; chunking is the only fix

**Reported:** "the voice sounds partially distorted after a while and it gets worse over time" — then, decisively, "then eventually the new chunks makes it clear again... almost like a bit-crushed after 2 minutes."

> **Superseded by the entry above.** The diagnosis below (per-request drift, chunk as the fix) was right in kind but the chunk size was wrong: 700 characters is still far above the engine's intended sentence-per-request unit, which is why the degradation remained audible. The 4000 → 700 change here was a step, not the answer.

**Measured, on both backends, and it is the checkpoint.** RMS climbs steadily inside a single request and never recovers: 0.057 → 0.215 over 194 s on CUDA, and the *same* ×1.8–2.1 ramp on the fp32 CPU build, so it is not bf16 or the Q4_0 experts. Spectral flatness rises with it (0.0020 → 0.0053), and past ~2 minutes peaks reach full scale and hard-clip — that clipping is the "bit-crushed" edge.

**Nothing in the engine removes it.** All four candidates tested on identical text and seed:

| control | ramp (first→last window) |
|---|---|
| baseline | ×1.82 |
| `speaker_cfg_scale: 1.5` | ×2.12 |
| `speaker_cfg_scale: 2.5` | ×1.58 |
| `condition_values.loudness: -18` / `-24` | ×1.57 / ×1.51 |
| `headroom_db: 12` | ×1.82 (attenuates only) |

CFG at 2.5 helps most and still does not fix it. **Every request starts at the same level**, which is why the user's own observation is the fix: the drift is *per request*, so a chunk boundary resets it.

**Fixed by chunking shorter.** `maxChars` for this engine went 4000 → 700 (≈45 s at the measured 15 chars/s), inside the window the ear calls clean. Verified: a 2 740-char text now plans 5 chunks (589/538/498/571/520), the level sawtooths back down at each seam, and the clipped-sample count dropped to **0** from 2–3. Cost is a 15 ms fade plus a 1 s gap per seam — a one-number change if the seams ever outweigh the drift.

**Ruled out along the way** (worth knowing before blaming the pipeline again): the streaming s16 conversion does not clip inside 45 s (peaks ≤0.80 on the f32 stream, zero samples above full scale); there is no DC offset (mean ±0.00005); the CUDA and CPU builds agree on the ramp. nSpeech's output sits ~1.6× higher in RMS than the engine's own WAV at equal peaks — that is the 44.1→24 kHz contract dropping 12–22 kHz sibilance and rebalancing the bands, not a gain stage.

**Also found, unrelated and pre-existing:** `response_format: "wav"` returns **headerless s16le PCM**, not a RIFF container — the same class as the documented `flac` case (advertised, not implemented). A client asking for WAV gets raw PCM it cannot open by extension. Not fixed here.

### 2026-11-15 (late) — Zonos3 controls rebuilt as sliders, and it was the engine's own control layer that was missing

**Asked:** "the delivery controls are not very well implemented can you make these sliders." The old UI was a JSON textarea, and the complaint was correct — worse, the shape was wrong in a way that only reading the engine would reveal.

**The 65 directions are not the interface.** `GET /v2/controls` also returns a **`ui` block**: 25 controls in six groups (`who`, `accent`, `texture`, `room`, `delivery`, `mood`), each with a label, a bipolar/unipolar type, pole names, a `range`, a *safe* sub-range, a `collapse` threshold, a measured `identity` curve and — the best part — a measured `effect` string ("±2 flips the gender of every release voice; identity drops to ~0.5"). Above the primitives sits this layer; asking a user to hand-write doses was asking them to compile it themselves.

**The compile rule, read from the studio** (`studio/src/state/engine.ts`), not guessed: `v > 0 → map["+"] × v`, `v < 0 → map["-"] × |v|`, `span_only` drops out of whole-line requests, and `ui.request_defaults` is `{speaker_mode: "embedding", stream_decode: "prefix"}`. The page reimplements exactly that.

**New: `GET /v1/controls?engine=<name>`** (`server/api/controls.js`) — a passthrough of the engine's own catalogue, 501 `controls_not_supported` for engines without one. The dashboard builds its tabs, labels, ranges, steps, safe zones and preset dropdown entirely from it, so the UI cannot drift from what the engine supports.

**The UI** (`web/pages/zonos3/generate.html`): a pill-tab row for the six groups, sliders with a live value badge, pole labels (`masculine ← → feminine`), the safe zone, and the engine's measured effect text. Double-click resets one slider, "Clear all" resets the set, and the eight shipped presets (`Gravelly old man`, `BBC newsreader`, …) load a whole cast of values at once. Values outside the safe zone, or past `collapse`, turn red. A status line reports "N directions active across M sets" so a user can see a control took effect without listening.

**Two real bugs found while verifying, both fixed:**

1. **Raw-space controls were inert.** `who`, `texture`, `room` and `accents_*` move the speaker embedding and only exist in `speaker_mode: "embedding"`; the engine's default is `reference`. The adapter now sends `speaker_mode: "embedding"` **only when controls are present** — the engine's own default for controlled requests — so unsteered renders keep the exact sound that was already judged good. Verified: `texture.deep: 3` on an explicit voice returned 3.852 s of audio.
2. **Shipped voices vanished from the dropdown.** `voice-cache` stored the empty catalogue produced *before* the engine was resident, and nothing refreshed it (a binary engine has no disk state to scan). Two targeted fixes: never overwrite a non-empty voice list with an empty one, and for a `kind: "binary"` engine refresh inline whenever it is resident. The page also lists voices *after* the catalogue call, since that call is what makes the engine resident. Verified: the dropdown now shows 4 clones + Liesel + Wolfgang.

**One error message was misleading, so the adapter translates it.** With no speaker selected, a raw control fails with "…need speaker_mode=embedding" — true but not the cause. nSpeech answers `400 voice_required_for_controls` naming the real fix, and the panel says the same thing, because "Engine default" is not a speaker and there is no embedding to move.

**Docs:** `docs/providers/zonos3.md` §5 rewritten around the two layers, the compile rule, the raw-space/voice constraint and the mode switch; `API_REFERENCE.md` gained the route.

### 2026-11-15 (night) — Zonos3 Phase 1 integrated: a binary engine, the first of its kind

**Asked:** "How hard would it be to integrate it with all its features available in the dashboard so I can play around with it." Phase 1 = the engine in the switcher, `/v1/audio/speech` working, voices listed, a generate page. Built and verified; the remaining phases are scoped, not started.

**The structural change: nSpeech now has a second engine *kind*.** Every entry in `registry.json` was `venv_python` + `worker_module`; Zonos3 is a C++ process, so `kind: "binary"` was added. `registry.js` merges the launch spec from `config.json` `engines.<name>` (paths are per-machine and the build sits outside the repo, unlike every committed relative venv path), and `venvExists()` reports the executable instead of a venv so `getWorker()` keeps its single 503 path. `manager.js` picks the class on `entry.kind`; everything else is unchanged, and the four probes that cover that surface (`probe-engine-split`, `probe-voice-validation`, `probe-chunk-gate`, `probe-empty-audio`) all still pass — the refactor cost no behaviour.

**`server/engine/zonos3.js` extends `WorkerProcess` rather than duplicating it.** Spawn bookkeeping, crash detection, log fan-in, the stall-guarded `relay()`, the in-flight counter and the process-tree kill are shared with every Python engine; only three things are overridden:

1. **No port file, no `/health`** — the binary takes `--port` and only answers `/v2/capabilities` once backbone and decoder are loaded, which makes it a genuine readiness signal rather than a liveness one.
2. **PCM is float32 44.1 kHz**, and nSpeech's contract is s16le 24 kHz mono *hardcoded* in `chunking.js`, `dialogue-audio.js` and `stt.js`. ffmpeg is interposed on the stream, so first-audio stays progressive. Verified against the engine's own WAV output: durations agree within 5 %.
3. **`language` is never allowed to default.** It is taken from `extra_body.language`, else `engines.zonos3.default_language`, else a `400 language_required` naming the field — because the engine's own default is `en_us`, which is exactly the "numbers in English" bug.

**`--max 6000` closes the truncation trap at the source.** The 2000-frame default (133 s) truncates silently; the adapter now starts the engine past it (~400 s budget) and chunks at `maxChars: 4000` (~267 s), so no request can reach the ceiling.

**New: `scripts/probe-zonos3-adapter.js` — 42 checks, all pass, against the real binary.** Registry wiring (kind, path, port, default language, `--max`, `maxChars`); the language guard firing *before* any spawn; cold start 1.0–1.6 s on the configured port; voices with ids/names/categories and both German defaults; the PCM contract (even byte count, plausible duration, audible unclipped samples); **the resample verified against the engine's own WAV** rather than a guessed ratio; the default-language fallback; the full clone → list → render → delete cycle; a path-traversal voice name refused; and `mixVoices` still a typed 501. Clean shutdown, `isAlive()` false, port released.

**Cloning is wired, and it is stateless.** First cut answered `501 cloning_not_wired`, which was the wrong call — it is the feature that matters. Three facts, found by probing rather than reading, decided the design:

- This checkpoint's `speaker_mode_default` is **`reference`**, which needs `zac-encoder.gguf` + `ssl-teacher.gguf` (5.5 GB, not shipped) and 400s without them.
- Inline `speaker_embedding_base64` is **refused outright** — "this checkpoint conditions on raw reference audio and does not accept speaker embedding files".
- `speaker_mode: "embedding"` with an inline **clip** works from `spk-encoder.gguf` alone (43 MB), and the engine caches the encode: three identical requests each took ~1.27 s.

So nSpeech stores the reference clip (`venv/zonos3/voices/<name>.<ext>`, extension sniffed from magic bytes) and sends it inline per request — the Voxtral pattern, and stateless in the way that matters: no engine session to keep alive, nothing lost on restart, no TTL. `cloneVoice` **validates by rendering before storing**, so a clip the engine cannot condition on fails while the caller is present. `previewVoice` returns a PCM stream for the existing transcoders; `deleteVoice` unlinks and 404s when absent. `prompt_text` is accepted and ignored — this engine has no transcript concept, which is the honest difference from F5, stated on the page instead of offered as a dead field.

**Dashboard, rebuilt on the house pattern after a fair complaint.** The first pages invented a layout; they now follow F5-TTS. `voices.html` is the standard **Clone Voice** card (reference file, name, test phrase, Preview, Save Voice) over a **Cloned / Shipped** tab pair with per-row Play and Delete. `generate.html` follows the same order as every other engine page (voice, text, arena sample, language, engine-specific controls, seed, batch, cleaning, Generate). Both verified rendering in the integrated browser; the sidebar now shows the Zonos3 group with Generate and Voices.

**Verified live after restarting through nPM** (`POST :9333/api/services/nspeech/restart`, granted standing permission the same day): `/v1/voices/clone?engine=zonos3` with `herrbasan-de.wav` returned `{"voice_id":"herrbasan","voice_type":"cloned","clone_time_ms":1431}` in 2.5 s wall; `/v1/voices?engine=zonos3` then listed both shipped German voices plus `herrbasan`; `/v1/audio/speech` with that clone returned 122,976 bytes of MP3 (15.372 s) in 1.8 s wall, and the ASR round trip matched **word for word**, including "3. November 2026". In the browser: the Clone Voice card, the Cloned tab with `herrbasan` + Play/Delete, the Shipped tab with Liesel and Wolfgang, and the generate page's voice list showing `herrbasan (cloned)` alongside both shipped voices. Clone validation costs ~1.4 s, so a bad clip fails at save time rather than at first render.

**Not wired, and typed rather than faked:** `mixVoices` → `501 blend_not_wired`. Speech editing and `/v2/phonemize` are out of scope (Python worker + FuseAlign + 4 GB LoRA; private lexicon).

**`install.py` deliberately untouched.** Every other engine installs with pip into a venv; this one needs CMake + Ninja + MSVC + rustup (+ CUDA) to build from source, which is a heavier dependency than anything in the project. Phase 1 points at an existing build via `config.json`; automating the build is a decision, not a chore.

**Dashboard.** `web/pages/zonos3/{generate,voices}.html` (both, because the nav always links both), and a `zonos3` entry in the `ENGINES` map — see the house-pattern rebuild above.

**Docs:** `docs/providers/zonos3.md` written (architecture, the language trap with its byte-level proof, the full 65-direction control table, the cloning contract, the limits, and our measurements attributed with the date); engine rows added to `documentation/API_REFERENCE.md` and `nSpeech_Spec.md` §3.1; provider-doc table updated.

**Restart required:** registry, adapter, manager, config loader and the voice cache are all server-side. The pages are static and already live.

### 2026-11-15 (evening) — Zonos3 numbers were English; one missing request field, proven to byte level

**User verdict on the trial:** "German is OK, wolfgang and the cloned voice being the best. It has troubles with numbers and date (speaking them in english)." Performance judged promising (2.4× RT on CPU).

**The defect was mine, not the model's.** `GenerateRequest.language` defaults to **`en_us`**, and that field is the selector for the in-process Rust text normaliser (`resolve_language` → `gr.language` → `normalize_text` → `TTSTextNormalizer`). Every test in the trial omitted it, so `3.`, `2026` and `40` were expanded by the **English** grammar and then spoken by a German voice. Nothing in the model was broken.

**Proven at byte level, not inferred** (`servers/ggml/src/server/generate.cpp:127`, `:382`, `:478`):
- `40` with `language: "de"` → 0.867 s, 76 484 bytes, sha `1D7EA4968F6DF803`
- `vierzig` with `language: "de"` → **identical bytes, identical sha**
- `40` with `language: "en_us"` → 0.600 s, sha `FF0859…` (*forty*)
- Two identical `de` requests → byte-identical, so **CPU output is deterministic for a fixed seed**

Same text, `de` vs `en_us`: 9.73 s vs 7.87 s of audio — the German number expansion is materially longer ("zweitausendsechsundzwanzig" against "twenty twenty-six"). English-forced ASR on the German clone render heard the year as "2006 and 20", which is what a long German compound does to an English model.

**Architectural consequence for the adapter.** `gr.language` feeds *only* text normalisation, the LACI alignment-head lookup and the short-text prompt — never acoustic conditioning. The 43 languages come from the text itself. So `language` is a **text-processing selector that must be sent explicitly**, and its default is a silent trap of the same shape as the 2026-09-01 F5 defaults pin: a field left unset does not mean "detect", it means "English". nSpeech has an EN/DE detector; Zonos needs 43 languages, so either the adapter requires an explicit language or the detector has to grow before this engine is trustworthy.

**My verification was blind here and the user's ears were not.** `40` transcribes as `40` under both German and English ASR, so a WER round-trip cannot distinguish *vierzig* from *forty*. The numeral claim in the trial entry above was wrong for exactly this reason and has been amended. Numbers and dates are a category that needs either an ear or audio comparison against an explicit-word control — not transcription.

**Corrected renders** with `language: "de"`, in `logs/zonos3-eval/fix/`: Wolfgang and Liesel on the numerals passage, the `herrbasan-de` clone on the same passage, and the date sentence. Clone render was 1.64× RT on that run because the speaker encoder is re-encoded once per server process.

### 2026-11-15 (later) — ZONOS3-Mini built and run on Windows: it works, and it has one silent-truncation trap

**Asked:** "Try Zonos3 out." Done end to end on BADKID — built, rendered, cloned, streamed, steered, measured on both backends.

**There are no prebuilt binaries** (the repo has zero releases), so the ggml runtime was built from source. That worked on Windows without patching anything: CMake 4.3.1 + Ninja + MSVC 14.44, CUDA 13.2, three submodules (`servers/ggml/ggml`, `third_party/zyphra-textnorm`, `third_party/fusealign-multilingual`). The Rust text normaliser compiles as part of the CMake build, so rustup is mandatory. Two builds: CPU (`build/`) and CUDA sm89 (`build-cuda/`), ~265 targets each. **No Python is needed at runtime** — weights come as GGUF straight from HF.

**Model set that matters:** `backbone-ptq.gguf` 632 MB + `zac-keep2.gguf` 431 MB + `spk-encoder.gguf` 43 MB + `steer.gguf` 0.2 MB + the German voices = **1.1 GB total**. The 9 GB figure in the README is the CUDA/PyTorch path with the full-size decoder; the ggml path is a tenth of that. `--gpu` is required even in the CUDA build — the default backend is CPU everywhere except Apple Silicon, so a CUDA build started without it silently runs on CPU (`backend = CPU` in the startup line is the tell).

**German is real, and it verifies.** Round-tripped through nSpeech's own faster-whisper: 39/41 and 40/41 words for both shipped German voices (`Liesel` `default_09d206a5b067ae71`, `Wolfgang` `default_ec650ef042ed1f14`). Umlauts and ß are correct — "Straße", "öffnete", "hörte", "Über" all came back right. **The numeral claim in this paragraph was wrong and is corrected by the entry above it:** ASR writes `40` whether it was spoken as *vierzig* or *forty*, so that check could not see the defect. Numerals and dates were in fact spoken **in English** on every render, because the requests omitted `language` (which defaults to `en_us`). The only other miss is the invented proper noun "Zonos" → "Sonos".

**Cloning needs no transcript, and that is the structural win over F5.** `herrbasan-de.wav` (54 s, the Voxtral clone reference) went in as `speaker_audio_base64` with `speaker_mode: embedding`; the output transcribed **word for word, 100 %** on the first try. No `.f5tts.txt` sidecar, no auto-transcribe, no 12 s trim, no silence-boundary search. Speaker encoding is a one-time cost (first render dropped to 1.02× RT, then back to 2.5×).

| measurement | CPU (5950X) | CUDA (4090) |
|---|---|---|
| 1 369-char German passage | 91.2 s audio in 37.8 s = **2.41× RT** | 98.8 s in 20.3 s = **4.86× RT** |
| short clip | ~2.2–3.1× RT | — |
| first audio, streamed | **411 ms** (197 chunks) | — |
| footprint | 1 782 MB working set | **~0.7–0.9 GB VRAM** (total-used delta; per-process is N/A under WDDM, and the co-resident LLM drifts by >1 GB, so treat as approximate) |

Same seed on the two backends produced 91.2 s vs 98.8 s of audio — the quantised CUDA and CPU paths diverge in the sampling trajectory, so **output is not byte-stable across backends**.

**The trap: it truncates silently at `max_tokens = 2000`.** That is 133.3 s at 15 Hz. A 2 740-char text rendered 132.73 s of audio, returned **HTTP 200 with a valid WAV**, and simply never spoke the second half — the tail transcription ends mid-word. No error, no warning, no header. This is the class of defect this project has been bitten by before, and it means the chunk gate cannot be char-based guesswork: the frame budget must be derived from the request's own limit, or the server started with a higher `--max` (context is 32 768 positions, so `--max` can go far beyond 2 000).

**Steering is the capability nothing else in nSpeech has.** 65 directions across `identity`, `pitch`, 8 English + 7 L1 accents (including `accents_l1.deu`), `texture`, `room`, `delivery` (whisper/loud/tempo/pitch/conversational), `expressive`, `disfluency`, `mood` (valence/arousal/dominance/loudness/tempo/clarity/articulation), 24 named emotions and `emphasis_nv_nodur`. Wire format is a plain map: `controls: {"emotions.angry": 4.0}`. Five variants on one sentence all moved the audio measurably — whisper +25 % length, `delivery.tempo` 3.0 −31 %. Whether they *sound* right is an ear call, not a measurement.

**Two API-shape facts worth keeping.** The schema is strict and fails loud: an unknown field is a 422 naming it, and `format: "wav"` without `stream: false` is a 400. `/v2/generate` takes `text` + `speaker_embedding_id`; `voice` and `input` are *not* fields there (`voice` is the `/v1/audio/speech` spelling). Getting this wrong costs a round trip each time.

**Integration shape — it is not a worker engine.** Zonos3 is a C++ HTTP server exposing OpenAI-compatible `/v1/audio/speech` plus `/v2/*`, PCM streaming, and a speaker list. So it plugs into nSpeech the way a *cloud provider at 127.0.0.1* does — a Node-side adapter with a managed local process — not as a Python venv + `requirements/` entry + worker. That is a genuinely different integration path from every local engine so far, and worth deciding deliberately rather than by habit.

**Harness pitfall that cost a cycle (and would have produced a false verdict).** PowerShell 5.1 reads a `.ps1` as ANSI, so German literals inside a script became `hÃ¶rte` before ever reaching the model — the first renders were of mangled text and transcribed as "hierte die Strahliote". Every test in this session therefore drives `curl.exe --data @body.json` with bodies written as UTF-8-no-BOM by a file writer, never by a script literal.

**Incidental, pre-existing:** nSpeech's own STT aborts on ~91 s of audio (`api_error` / `stream_aborted`); transcribing a 32 s slice of the same file works. Not caused by this work, and not fixed here.

**Files:** checkout and both builds at `D:\DEV\zonos3-trial\ZONOS3-Mini\servers\ggml` (`build\` CPU, `build-cuda\` GPU); 15 ear-test WAVs in `logs/zonos3-eval/` — German defaults, the clone, the stream, long-form, the truncated over-cap case, and the five steering variants. Studio UI is the server's own at `http://127.0.0.1:1919/studio`.

### 2026-11-15 — Three candidates reviewed: ZONOS3-Mini is a TTS engine, the other two are a different product

**Asked:** review ZONOS3-Mini, Haru 4B and sophon-realtime as possible additions. Everything below is from the blog post, the HF model cards and the GitHub READMEs — nothing installed, nothing probed, no ear test.

**ZONOS3-Mini — the only genuine TTS engine of the three, and the strongest candidate since F5.** 800M total / ~100M active sparse MoE (latent MoE, 64 experts, top-2), 11 layers of Gated DeltaNet mixed with global attention, 15 Hz dual-codec frames rendered by a causal iSTFT head to **44.1 kHz**. Apache-2.0 weights, MIT runtimes. It is also the exact shape nSpeech's relay already speaks:

- **OpenAI-compatible by design** — `/v1/audio/speech` with `response_format: pcm|wav` and `stream: true`, `GET /v2/speakers` for the voice list, plus a native `/v2/generate`. A raw clip goes in as `speaker_audio_base64`; a stored voice is a speaker id.
- **Cloning without a transcript.** Two modes: clip-in-context (more natural, does not copy prosody exactly) and a 192-d MECT-B2 speaker embedding (does copy). That deletes the whole F5 clone apparatus — no `.f5tts.txt` sidecar, no auto-transcribe, no 12 s trim, no silence-boundary search.
- **43 languages including German**, with NeMo text normalisation covering German specifically. Two German default voices ship: `Liesel` and `Wolfgang`.
- **Delivery steering nothing in nSpeech can match** — emotion axes, pace, projection, liveliness, loudness, whisper targeted at a *word span*, plus voice design on age / gender / accent / texture, at utterance and word level. Every other engine here exposes at most one emotion field.
- **Speed is not F5's problem.** 80 ms median TTFA at 8 concurrent and 457 s of audio per second peak on an H100; <570 ms in-browser on a Pixel 9.

**Two risks, neither settled by reading.** (1) *The backends are Linux-first.* The CUDA server is Mini-SGLang with TileLang GDN kernels, stated tested on H100 only, and the weights are ~9 GB on disk. The Windows-relevant path is the **C++/ggml server** (CPU, CUDA, Metal, Vulkan; no Python at runtime) — unverified on Windows, and its CMake build compiles the text normaliser's Rust C library, so it needs rustup. (2) *Quality is vendor-benchmarked.* It ranks first among open models on Zyphra's own ZTTS2 index, ahead of Fish S2 Pro and MOSS, and the German question is an ear test, not a table. Inference VRAM is unmeasured in this entry; the trial above measured it at ~0.7–0.9 GB on the CUDA backend, well inside the budget.

**Second angle worth noting:** the ggml server is CPU-capable. This is the only candidate that could take Supertonic's role — always-resident CPU workhorse — *and* bring cloning, which Supertonic will never have.

**Haru 4B — not an engine, and it says so.** A full-duplex end-to-end S2S model: Qwen3.5-4B backbone, VibeVoice codec, 7.5 Hz frames, user audio + model audio + model text summed into one LM position every 133 ms. Apache-2.0 weights. **~12 GB VRAM** — more than the entire TTS budget, so it would evict F5 and cannot coexist with it. Its interface is a frame loop (`session.step(user_audio)` → `frame.audio`), not `/v1/audio/speech`; there is no seam to put it behind the relay. It also declares itself a **pretrained research base model, not instruction-tuned** — "not a reliable source of facts and does not follow instructions". Verdict: no action. It is a voice-assistant product, not a TTS engine, and this box cannot hold it.

**Sophon-Realtime — disqualified by hardware, not by quality.** A 32B brain behind three builds; Tag and E2E want **1 × 80 GB**, Flash needs 32 GB at 4-bit, MLX wants a 36 GB+ Mac. BADKID is 24 GB with 12 GB going to Gemma. It speaks the **OpenAI Realtime** protocol over WebSocket, so it is not even the same endpoint family. Apache-2.0 code and weights, German "ready for conversation" at 80–92 % of basic questions, zero-shot cloning from 3–10 s. Verdict: parked. The one usable piece is the hosted trial (3 hours free) if a Realtime / voice-assistant mode is ever wanted — it needs no local GPU.

**Next step, now taken:** the ggml variant was built on Windows the same day and run on both backends — see the entry above for measurements, the cloning result, and the silent-truncation limit.

### 2026-11-08 — Consent wording cannot be sidestepped; German statement wired in

**Asked:** "Does the consent text need to be the exact wording or can we sidestep this by giving it the transcript of the audio file?" then "will they ban me if that side-stepping is detected?", then "it would probably not work with my voices. They are voice designs (created with elevenlabs) but they are synthetic."

**Three answers, one shape.** (1) No transcript field exists — `consent_transcript`, `transcript`, `consent_phrase` and `consent_audio.transcript` all return `400 Unknown parameter`; the audio is the evidence. (2) Nothing to be banned for, because the request never passes validation; fabrication of the *recording* is the only real bypass and that is what SynthID/watermark rejection and same-speaker verification exist to catch. (3) **Replication cannot port a synthetic voice, and that is a category difference, not a technicality:** it reproduces a real person who can consent. An ElevenLabs design has no human behind it, so rendering it to supply as `source_audio` produces exactly the audio Google rejects — and a synthesised consent line would be a model asserting consent on someone's behalf.

**The two routes that do work**, now stated where the user meets them:
- **invented persona** → Voice design, describing the same character in prose. That is the direct analogue of ElevenLabs Voice Design, and nSpeech exposes it (`POST /v1/voices/design`). No audio, no consent, no cap on "does a human exist".
- **real speaker** → replication. David already has real recordings (`voices/mistral/herrbasan-*.wav`); the only missing piece is 15 seconds of him reading the German statement.

**Built the honest route properly.** `CONSENT_PHRASES` carries **10 locales verbatim** from Google's table (`de-DE` default, plus en-US/en-GB/fr-FR/es-ES/it-IT/nl-NL/pl-PL/pt-BR/ru-RU); the `consent_audio_required` error names the locales and prints the default statement. `GET /v1/voices/consent-phrases?engine=gemini` serves the same table so the dashboard holds no second copy — a character off and verification fails with nothing useful. The voice page gained a **consent-language selector** with copy-to-clipboard, and the Replicate card now says in the UI that synthetic audio — including another provider's renders — will not pass, with a pointer to Design.

**Docs:** `docs/providers/gemini.md` §2.3 gained the exact-wording rule, the no-transcript finding, the synthetic-voice exclusion, and Google's "same microphone, same room, both clips" best practice.

**Verified:** `probe-gemini-adapter.js` **26 checks, all pass**; `probe-voice-routes.js` **9 routes**; the page renders with the consent statement loading from the server (currently "unavailable — the server needs a restart", which is accurate).

**Restart required** for the adapter and the new route.

### 2026-11-08 — Gemini voice design, replication and the library wired up + dashboard

**Asked:** "Once you finished allowing for the new functionality, please integrate the features into the dashboard." The earlier entry ended with three voice features unbuilt and one decision open (`store: true` vs `store: false`). Answered by building both and letting the caller choose per voice.

**What was verified first, because it changed the design** (`scripts/probe-gemini-voice-lifecycle.js`, new):

| step | result |
|---|---|
| design create | `voice_u8vmonfq8gnj`, `type: prompted`, **`sample_audio` = 3.1 MB WAV** returned free |
| listing | appears under `GET /v1beta/voices?type=prompted` |
| synthesis | 1.52 s of audio with the new id — the whole point |
| delete | `DELETE /v1beta/voices/{id}` → 200, gone from the listing |
| replication payload | real human clip accepted as `source_audio`; next error is `consent_audio data is empty` — **field names confirmed** |
| wrong field name | `prompted.prompt` → `400 "Unknown parameter 'prompt' at 'voice.prompted'"`, so the field is **`prompted.input`** |

**Built (`server/cloud/gemini.js`).** `supports_cloning` + `requires_consent_audio`; `cloneVoice` (replicated, both clips, mime sniffed from magic bytes, `store` honoured from the multipart string); `designVoice` (`prompted.input`, optional `base_voice` = remixing, forwards the free `sample_audio` as a data URI); `deleteVoice` (only `voice_...`; `voicekey_...` and studio names are refused **by name**, not by a generic 400); `listVoices` now merges the project's custom voices ahead of the studio 30; new `listLibrary(filters)` for the 2 114-voice Extended Library. Nothing is written to disk — these are remote resources, unlike the Mistral/F5 clone store.

**Two deliberate refusals, both typed so a client can act:**
- `previewVoice` → **`501 preview_not_supported`**. A preview would have to create a real voice resource, and a `store: false` key **cannot be deleted** — it survives its 7-day TTL. Creating and previewing from the list is the workflow; a designed voice also returns a sample.
- `mixVoices` → `400`, pointing at `base_voice` (Gemini remixes by design, it does not blend).

**Routes (`server/api/voices.js`).** The clone handler now forwards `consent_audio`, `store` and `description` — engines that take no second clip ignore it. Two new routes: `POST /v1/voices/design` (JSON, `501 design_not_supported` elsewhere) and `GET /v1/voices/library` (filters `language`/`region`/`accent`/`gender`/`persona`/`context`/`page_size`/`page_token`, `501 library_not_supported` elsewhere). The library is a separate route on purpose: 2 114 voices merged into `/v1/voices` would bury the studio 30, and the filters are the value.

**Dashboard (`web/pages/gemini/voices.html`, rewritten).** Five cards: **Design a voice** (description, name, language, gender, optional base voice, store toggle → creates and plays the returned sample), **Replicate a voice** (source clip + consent clip uploads, with the consent sentence shown read-only and a copy button — the human has to record it, and the page says so), **Custom voices** (live from the provider, with expiry where present, preview and delete), **Voice library** (language/accent/gender filters, paginated results, per-voice preview and "Use as base" which drops the id into the design card), and the existing **presets** card. Nav untouched: the dashboard nav is Generate + Voices per engine, so the library lives inside the voices page rather than as a third entry.

**Verified:** `node scripts/probe-gemini-adapter.js` — **25 checks, all pass** (added: consent refusal naming the sentence, non-audio refusal, the exact replicated body with both mime types, `store=false`, `prompted.input` and `base_voice`, `voicekey_`/prebuilt delete refusals, `previewVoice` 501, `listVoices` merge and its degrade-with-a-warning path, `listLibrary` query mapping). `node scripts/probe-voice-routes.js` (new) — all 8 voice routes register, no duplicate method+path, so the restart cannot fail on a collision. `probe-gemini-live.js` still passes. The page was driven in the integrated browser: renders all five cards, 30 studio voices load into both selectors, presets list intact, no console errors.

**Not verified end to end, and cannot be by me:** the replication *create* call. It needs two genuine recordings of the same adult speaker — Google rejects synthetic and SynthID-watermarked input — and the consent clip does not exist until someone records it. The payload is confirmed up to the point the provider asks for that clip, and the formatting work happens in the browser, where the human is.

**Restart required:** the adapter and the two new routes are server-side. The page is static and already live.

### 2026-11-08 — Gemini 3.8 TTS integrated; voice replication exists but is not wired

**Asked:** "can you check if we support the latest models and features of gemini" (linking `aistudio.google.com/docs/speech-generation`), then "I think there is something like voice cloning now .. 'voice replication'".

**Both suspicions were right.** nSpeech advertised one model, `gemini-3.1-flash-tts-preview`, and had no voice management at all. Google now ships **Gemini 3.8 Flash TTS** (`gemini-3.8-flash-tts`) and **3.8 Flash-Lite TTS**, plus three ways to create a voice: **Voice design** (from a description), **Voice replication** (from recordings), **Voice remixing** (an existing `voice_...` as base), all via `POST /v1beta/voices`.

**Measured before touching anything** (`scripts/probe-gemini-models.js`, `-stream-deltas.js`, `-voices-live.js`, all new):

| fact | evidence |
|---|---|
| Both 3.8 models exist, 8 192 in / 16 384 out tokens | `GET /v1beta/models` |
| `GET /v1beta/voices` returns **2 114 prebuilt** voices with `language_code`, `region_code`, `accent`, `persona`, `description` | paginated live listing |
| Voice replication is callable on this project | `POST /v1beta/voices` → `400 "source_audio data is empty."` — a **payload** error, not a tier/permission one |
| Streaming deltas are `audio/l16` on **every** model incl. 3.8 | 32–91 `step.delta` blocks per render |
| **Unary 3.8 returns `audio/wav` with a RIFF header** | `mime_type: audio/wav`, body starts `RIFF` — our extractor pushed bytes raw |
| 3.1 **rejects** `speech_metadata` and rejects `mime_type: audio/l16` | `400 "Speech metadata is not supported for this model."` / `"Audio MIME type AUDIO_L16 is not supported"` |
| Library ids are lowercase (`achernar`) where the studio list capitalises (`Achernar`); **both synthesise** | live render of each |
| unknown `voice_...` → `404 "The voice was not found or the caller does not have permission to access it."` | live |

**Two bugs that would have shipped the moment 3.8 was registered.** Both were verified by measurement, not inference:

1. **The transcript is spoken literally.** `isStreamingModel` was `includes('3.1-flash-tts')`, so 3.8 would have taken the *batch* path and been sent the legacy `instructions + "Say: text"` prompt. On 3.8 that prompt is read aloud: `"Say: Hello there."` renders 1.64 s against 1.28 s for `"Hello there."`, and a director's note before it renders 3.48 s — 2.7×. 3.8 also rejects `speech_metadata`, so style has nowhere to go on 3.1 but *must* move there on 3.8.
2. **The unary WAV header would land in the PCM pipe.** Our `_extractPcmFromResponse` accepted any `audio/*` and pushed the bytes; on 3.8 that is a full RIFF container, so every non-streaming render would start with `RIFF` bytes interpreted as audio.

**Built** (`server/cloud/gemini.js`): a probed `MODEL_CAPS` table (per model: `speechMetadata`, `transcriptOnly`, `l16Unary`, `streaming`) with a generation-prefix fallback that warns rather than guessing; `buildInput()` exporting two prompt shapes — 3.8 verbatim transcript + `speech_metadata.style`, pre-3.8 the untouched director's-notes prompt — with `EMOTION_STYLES` (natural-language) beside the legacy `EMOTION_TAGS`; `response_format.mime_type: audio/l16` on the unary path wherever the model accepts it; the streaming gate now reads `caps.streaming`; `_extractPcmFromResponse` **fails loudly** on a non-`audio/l16` part instead of corrupting the pipe. Registry: both 3.8 models added, **`gemini-3.8-flash-tts` is the default**, 3.1 kept selectable, and `gemini_3_1_flash_tts*` aliases deliberately still resolve to **3.1** — a stored value must not silently change the audio.

**404 disambiguation, forced by custom voices.** The adapter mapped *every* synthesis 404 to `model_not_found`, which was defensible when a 404 could only mean a model. It no longer is: the code is now decided from the provider's own message (`/voice/i` → `voice_not_found`). `voice-validation.js` gained `OPAQUE_IDS` (`voice_...`/`voicekey_...` bypass catalogue membership — they are issued out of band) and `CASE_INSENSITIVE` for gemini, so a lowercase library id is not a false rejection.

**Verified:** `node scripts/probe-gemini-adapter.js` — **13 checks, all pass**, zero spend: registry/default/aliases; both prompt shapes; `audio/l16` only where accepted (and **not** on 3.1); flash-lite streaming; the WAV payload failing loudly; 404 → voice vs model; the 4 800 chunk gate; custom-id and case-insensitive voice validation. `node scripts/probe-gemini-live.js` (paid, a few short renders): 3.8 streamed, 3.8 with an instruction, 3.8 batch, 3.1 batch — all clean even-length s16le; **instruction/plain duration ratio 1.13× against the legacy shape's ~2.7×**, which is the proof that style reached `speech_metadata` instead of the transcript. `probe-voice-validation.js`, `probe-chunk-gate.js`, `probe-chunk-overflow.js`, `probe-engine-split.js`, `probe-elevenlabs-v4-routing.js` all still pass. Dashboard needed no change: the model selector is fed by `nspeechLoadModels`.

**Not built in this pass** — superseded later the same day by the entry above, which wires all three voice features plus the library listing into the adapter and the dashboard. What was true at this point: replication needs two recordings (a 10–30 s source clip AND the same speaker reciting a fixed consent sentence), design/remixing needed their own prompt surface, and `store: true` (200 voices/project, 1-year sliding TTL) versus `store: false` (`voicekey_...`, fixed 7-day TTL) was an open choice — it is now a per-voice parameter.

**Docs:** `docs/providers/gemini.md` rewritten around the two generations (models table with capability matrix, §1.4 prompt-shape trap with the measured durations, §2.1 studio / §2.2 library / §2.3 custom voices with all the TTL and consent rules, §5 limitations corrected — it still claimed "no voice cloning. Period." and a 32k context). `API_REFERENCE.md` engine table and `nSpeech_Spec.md` §3.1 + model-slug row updated.

**Restart required:** registry and adapter are server-side.

### 2026-11-08 — Voxtral: the 15 000-char budget was OpenRouter's; direct is 12 000/min, so chunking now paces

**Asked:** "Mistral seems to have issues with long texts. Do we have the chunking in place?" It was in place and wrong. A 12 488-char post (`logs/main-0.log`, 2026-11-08 09:20) went out as **one unchunked request** and answered `429 rate_limited` (code 1300) in 375 ms.

**Root cause — a limit copied across transports.** `MistralAdapter.maxChars` was a flat `15000`, taken from the 2026-10-31 OpenRouter measurement. Direct wins whenever `MISTRAL_API_KEY` exists, and the direct API has a lower ceiling, so the gate could never fire on anything Mistral would accept: 12 488 < 15 000, one request, refused.

**The real ceiling, measured (`scripts/probe-mistral-size-limit.js`, new).** Mistral documents **no** input-length limit for speech generation — the limits page lists only expressiveness, phonemes, tags and the reference clip. The cap is a rate limit the headers name:

```
x-ratelimit-limit-input-characters-minute: 12000
x-ratelimit-remaining-input-characters-minute: <12000 − spent>
```

| request | result |
|---|---|
| 500, then 4 000 | both 200; the second reports `remaining: 7500` (= 12 000 − 4 500) |
| 8 000 in that state | 429 — `remaining: 7500`, refused for being larger than the remainder |
| 12 000 from a fresh window | 429, `remaining: 11999` |
| 11 000, then 1 500 nineteen seconds later | first 200 in 19 s, second **429** with `remaining: 1000` |

So a single request is capped at 11 999 chars, and **accepted requests spend the window** — it is a budget, not a burst guard.

**Why a smaller `maxChars` alone would not have fixed it.** The last row is the whole design constraint: a chunk renders far faster than the window refills (11 000 chars → 1 272 s of audio in 19 s, ~64× real time), so the chunker's back-to-back submissions guarantee chunk 2 a 429 — *after* chunk 1 has been rendered and paid for. Lowering the budget converts "fails immediately" into "fails expensively", which is worse.

**Built:** `maxChars` is transport-aware — **11 000** direct (1 000 under the window: covers the delivery tags `tagText` adds to `input`, the field actually billed, plus a concurrent request), 15 000 OpenRouter (unchanged, still the verified size there). `windowWaitMs(entries, pending, limit, now)` is the pacing rule as pure arithmetic — oldest-first freeing, so the wait ends the moment enough of the window has aged out — and `_reserveChars()` spends the budget before `_directStream` fetches, sleeping when it does not fit and rejecting on abort. A request larger than a whole window throws rather than sleeping forever: that is an unreachable chunker bug, not a pacing problem. Pacing lives in the adapter because only the adapter knows the budget it is spending; `chunking.js` still submits chunks back to back (noted in its docblock).

**Verified:** `node scripts/probe-voxtral-adapter.js` — **50 checks, all pass**, including the new transport-aware limits (11 000 direct / 15 000 OpenRouter, and the reported 12 488-char text now chunking) and the pacing arithmetic (the 11 000-then-1 500 case waits 41 000 ms; two entries free the oldest one at its own expiry; a request over the limit throws). `node scripts/probe-mistral-chunking-live.js 12488` (new, directed at the real gate → planner → adapter path, ~$0.16): **2 chunks, 779 s of audio, 71 s wall** — chunk 1 alone is 19 s, so ~49 s of that was the deliberate wait, which is the pacing working.

**Docs:** `docs/providers/mistral.md` §9 rewritten (two ceilings, the four observations, the consequence that a 24 000-char document cannot finish in under two minutes either way) and its generation-speed row corrected — `~90× real time … streamed in ~1 s` was time-to-first-byte, not a full render. `API_REFERENCE.md` and `nSpeech_Spec.md` §4.5 state the split limit and the pacing.

**Restart required:** the adapter change is server-side.

### 2026-11-06 — Breeze TTS 2 evaluated and parked (German claimed, sounds bad)

**Asked:** look at `huggingface.co/BreezeBlue/Breeze-TTS-2`. **Verdict: parked, not integrated** — no code touched, no registry entry, no docs page. Recorded here so a future session does not re-run the evaluation.

It is a genuinely strong model — 3.47B BF16, #1 open-weight on the Artificial Analysis TTS Elo, <40 ms TTFA and 0.32 RTF on an H100 warm fast path, streaming mono 24 kHz s16le PCM (exactly nSpeech's PCM contract), a `/v1/audio/speech` multipart API, and clone / **voice design** (reference-free, from a natural-language description) / voice direction (clone + instruction) / inline vocal events (`(sigh)`, `(cough)` EN, `[笑]` ZH). Source is Apache-2.0; `requirements.txt` lists no flash-attn.

**German is claimed, not delivered — and that corrects an earlier reading of this evaluation.** The HF card says bilingual EN/ZH (`cardData.language: ["en","zh"]`, no `de` in the card or any example), but `breezeblue.ai/breeze-tts-2#multilingual-speech` advertises **51 languages with accent control** — on a page that sells the *hosted* BreezeBlue Creator and API (`voc_…` voice ids, WebSocket realtime SDK), not the open weights. The checkpoint has no architectural language gate either: `config.json` carries a **T5Gemma2 text encoder** (26 layers, `model_type: t5gemma2_text`) and **no language token, id, or embedding**, so the language is emergent from the text and nothing structurally restricts German. The decisive evidence is the ear, not the metadata: **the official German demo on that same page sounds bad** (David, 2026-11-06). A quality failure on the vendor's own hosted path is stronger evidence than an untested hope for the self-hosted one — and it is the path that gets the most tuning.

**Three blockers, hardest first:**

1. **German quality.** As above: supported by claim, rejected by ear. That is the gap Supertonic was adopted to close and F5's second checkpoint exists to serve, so Breeze cannot take the workhorse role and cannot replace F5 on this showing.
2. **~7.7 GiB VRAM eager** (12 GB GPU "minimum recommended"), **14.4 GiB** with `--fast-all` — against a 4–6 GB TTS budget. With 12 GB pinned to Gemma 27B on the 4090 there is ~11 GB free, so it would fit *alone*: it would have to be the only GPU engine resident, evicting F5. That contradicts the current policy (F5 preferred GPU engine, cloud stateless).
3. **License is stricter than CC-BY-NC in wording.** Code is Apache-2.0, weights are the custom *BreezeBlue Research and Non-Commercial License v1.1*, which explicitly excludes commercial use of **self-hosted Outputs** — not just the weights.

Declared Linux + CUDA with a sm90 Docker image as the tested path; Windows was never probed. flash-attn is absent from `requirements.txt` but the text encoder still declares `preferred_attn_implementation: flash_attention_2`, so the Windows question is open rather than answered — the VibeVoice parallel is suggestive, not decisive.

One more ceiling worth knowing if this is ever revisited: `generation_config.json` caps `max_new_tokens` at 750 against a Mimi codec at 12.5 frames/s, i.e. **~60 s of audio per request**. Long-form would go through nSpeech's chunker like any cloud engine.

**The one capability nSpeech has none of is voice design** — a voice invented from prose with no reference audio. That, or a future judgement that F5's English clone fidelity is insufficient, is what would reopen this. Note that notepad idea #80 (**Ming-3.0-tts**, MIT, native German) already targets the real gap — that one is the F5-replacement candidate, not this.

### 2026-11-05 — Supertonic 3 integrated (local, CPU, archived upstream)

**Asked:** try out `github.com/supertone-oss-archive/supertonic`.

**User verdict after listening (2026-11-05): F5-level quality, German out of the box.** Kokoro speaks no German at all, so the intent is that Supertonic becomes the Kokoro replacement — the always-resident CPU workhorse with real language coverage rather than a curiosity.

**What it is.** Supertonic 3 — Supertone's on-device TTS, ~99M params across four ONNX graphs (duration predictor 3.5 MB, text encoder 34.7 MB, flow vector estimator 244.7 MB, vocoder 96.7 MB = 382 MB total). CPU only, 31 languages from one checkpoint, 44.1 kHz native output, 10 fixed speaker styles, 10 inline expression tags. MIT code, **OpenRAIL-M weights**.

**The repository is archived and that changes the shape of the integration.** Development ended after a July-2026 notice; the hosted Voice Builder closed 2026-08-31. Consequences: no upstream fixes; the `supertonic` PyPI package is unusable (its auto-download still resolves the retired `Supertone` HF namespace), so nSpeech fetches pinned HF revision `aafc6e32…` with `scripts/fetch-supertonic.py` and runs the graphs itself; and **there is no cloning** — a voice is a JSON of two float tensors, and the service that produced custom ones no longer exists.

**Measured before wiring it in** (Ryzen 9 5950X, 16C/32T, ONNX Runtime 1.23.1):

| config | real-time factor | time to first audio |
|---|---|---|
| 4 steps | 8.7–11.5x | 0.8–1.0 s |
| 8 steps (archive default) | 5.0–6.1x | 1.5–1.9 s |
| 16 steps | 2.5–3.2x | 2.9–3.6 s |
| 32 steps | 1.25–1.6x | 5.8–7.3 s |

- **Threads:** quieter runs put 8 intra-op threads ahead of ONNX's default (one per physical core) — 6.97x vs 6.12x at 8 steps — but under background load the gap closes (4.89x vs 4.90x), and 32 threads is always worse. Adapter defaults to `min(8, cpu_count)`, `NSPEECH_SUPERTONIC_THREADS` overrides.
- **Ranges, not point estimates:** repeat runs on the same box varied ~20 % with incidental desktop load.
- **Model load 0.6 s.** Narration-sized request (1,162 chars English) → 66.0 s audio in 11.3 s wall; German 1,267 chars → 74.8 s in 12.3 s.
- **WER round trip** (faster-whisper large-v3 int8 over 18 renders): prose 0–3.3 %, the two long-form cases 0.9 % / 0.4 % over 214/228 words — **no repeat or skip failures**, which is the failure mode the archive claims to have fixed. Step count made no consistent difference. `na` scored 0.4 % mean vs 0.8 % for an explicit tag on the same texts (inside noise) but renders ~5 % longer audio.
- **Numbers are the weak spot and stay unverified.** The archive's own comparison claims correct reading of `$5.2M`, `(212) 555-0142 ext. 402`, `30kph`; the round trip read back `"5 2 ml"`, `"x for order 2"`, `"30k fee"`, and the German phone number as the wrong digits. Some of that is ASR artefact — separating the two needs an ear, so nothing is claimed.

**Two things the model does that would have shipped as bugs:**

1. **Every chunk arrives buried in silence** — ~600 ms leading, ~700–800 ms trailing. The worker streams tensors straight into the ffmpeg pipe, so back-to-back chunks would carry ~1.3 s of dead air at each join plus 600 ms before the first word. `_trim_edges()` cuts to a 20 ms head guard and 250 ms tail (RMS < 0.008 over 20 ms windows — the thresholds measured in `server/dialogue-audio.js`, so both paths agree on "silence"), with 5 ms fades. Measured before and after: joins went from ~1.35 s to ~270 ms.
2. **Language is text, not an input.** The processor wraps the sentence in literal `<de>…</de>` tags; there is no language tensor. An unset `language` therefore becomes `na` — the model's own language-agnostic mode — rather than a guess from nSpeech's EN/DE detector, because Supertonic knows far more languages than that detector does. An unknown code is a `400`, never a silently-unseen tag.

**Also:** `speed` is a duration divisor (1.3 renders ~24 % shorter audio), not a playback rate; `seed` is accepted by the API and **ignored** — the initial latent is fresh `np.random.randn` noise per call and the release exposes no seed, so identical requests are not byte-identical; a character missing from `unicode_indexer.json` raises naming the code point instead of being fed to the model as an invalid id.

**Built:** `src/nspeech/engines/supertonic.py` (adapter; pipeline ported from the archive's MIT `py/helper.py`, ~200-char sentence chunking so the first chunk is the first audio, 44.1→24 kHz via exact 80/147 `resample_poly`); `server/engine/registry.json` entry (`gpu:false`, so it survives GPU engine switches like Kokoro); `requirements/supertonic.txt`; `install.py` engine + `scripts/fetch-supertonic.py` wiring; `server/voice-validation.js` catalogue membership (the 10 styles are authoritative — a bad voice is a 404, not a 500); `web/js/app.js` nav; dashboard pages `web/pages/supertonic/{generate,voices}.html`; `docs/providers/supertonic.md`; API reference engine tables.

**Verified:** `scripts/smoke-supertonic.py` — resolves through `nspeech.tts.get_engine` (not a direct import), 10 styles, an imported custom style usable, 1-D float32 24 kHz tensors, `is_final` only on the last chunk, unknown voice → `FileNotFoundError` (404), bad language → `ValueError` (400), zero-width stripped, unencodable symbol named. `scripts/probe-supertonic-routes.py` — the real clone/preview handlers with a stubbed engine: 501 before any write, voice dir untouched, and a cloning-capable engine still passing through. `scripts/probe-supertonic.py` (30 renders + `--threads` / `--joins` / `--long`) and `scripts/probe-supertonic-wer.py`. Ear-test audio in `logs/supertonic-eval/`.

**Cloning: there is none, and the dashboard says so.** The archive README is explicit ("does not include an official voice-cloning pipeline"), the four published graphs contain no speaker encoder, and the hosted Voice Builder that turned a recording into a style JSON is gone — `supertonic.supertone.ai` answers **404** for every path, `supertone.ai` now serves an unrelated brand. The zero-shot demo pairs on the model card are the *hosted* model. So `POST /v1/voices/clone` answers **`501 cloning_not_supported`**, and the import path is the voice path.

**Guard, and the bug it exposed.** The worker's clone route accepted any engine: for Supertonic it wrote `<name>.wav` into the voice dir, failed inside `clone()`, and answered 500 — leaving a wav that `voice-cache.js` lists as a **cloned voice** (this engine configures no sidecar rule), which would then fail at synthesis. Fixed with `supports_cloning = False` on the adapter and a check in both `/v1/voices/clone` and `/v1/voices/preview` that returns 501 **before** the upload is written. Underneath that sat a second, pre-existing defect: `Worker.cloneVoice()` did `resp.json()` without checking `resp.ok`, so a typed 501 from the worker reached the client as **HTTP 200 with the error object inside** — the dashboard would have read the refusal as success. `previewVoice()` had always checked; clone did not. Both now raise a `WorkerError` carrying the status and the worker's own error code.

**Imported styles.** The adapter scans `voice_styles/` (the snapshot) *and* `NSPEECH_VOICE_DIR` (`venv/supertonic/voices/`, custom styles win on a name collision), so dropping a style JSON in creates a voice with no new endpoint and no write inside the model snapshot. Styles report `builtin` from the snapshot and `cloned` from the voice dir, so a client can tell them apart; the voices page groups by id shape instead, which works whether or not the worker has been restarted.

**The free collections, and a real bug they exposed.** `scripts/fetch-supertonic-voices.py` pulls 13 styles from `superclonica-tts/supertonic-voices` (8 character impressions) and `ivan23456-super/supertonic3-trained-voice-styles` (5, **CC BY-NC 4.0** — non-commercial). `Putin.json` is deliberately skipped: a real public figure, and OpenRAIL-M forbids impersonation without consent. Rendering all 26 samples found the collections are **mastered far hotter than the shipped styles** — built-ins peak 0.40–0.57, imports 0.84–1.50, five of them above full scale. `audio_formats._soft_limit` does not actually bound the output (a 1.5 peak returns 1.14), so the int16 cast would have overflowed and distorted. Fixed with `_limit_peak` at 0.95 — the same threshold and formula the F5 adapter already used for BigVGAN. After it, all 26 renders measure ≤ 0.95 and the built-ins are unaffected. The voices page had a matching flaw: it grouped by `startsWith('F')`/`startsWith('M')`, so lowercase ids like `maya` were dropped entirely; grouping is now by id shape with an "Imported / trained" bucket.

**Restart required:** registry, adapter, `/v1/models`, `/v1/voices`. Dashboard files are static.

**Verified live after the restart (2026-11-05, port 2233):** `/v1/models` advertises `supertonic`; `/v1/admin/engines` reports `gpu:false, is_loaded:true`; `/v1/voices?engine=supertonic` returns the 10 built-ins. `POST /v1/audio/speech` (`M1`, `language: de`, 8 steps) returned **48,960 bytes of MP3 — 6.12 s, mono 32 kHz 64 kb/s — in 1.54 s**, and ffprobe decoded it, so the transcode path is clean. `POST /v1/voices/clone` answered **501 `cloning_not_supported`** through the full Node→worker path and left the voice dir empty — the `Worker.cloneVoice()` status fix is what makes that visible, since without it the 501 would have arrived as HTTP 200. An unknown voice answered `404 voice_not_found` naming the valid ids. In the dashboard: the engine switcher lists Supertonic, the Home grid shows `cpu / loaded / ready` with a "make client default" checkbox, the Generate page rendered every control and produced **110 KB in 3.0 s (TTFB 2023 ms)**, and the voices page previews each style ("Playing M1").

**Open:** no ear test yet on the numbers/telephony cases — the round trip read `ext. 402` as "x for order 2" and mangled the German phone number, but it cannot separate synthesis error from ASR error; no cloning and no upstream maintenance by design; **style mixing** (weighted blend of two style tensors — the local analogue of Kokoro's blend, and the only "new voice from old ones" this engine allows) is untested and not shipped; `install.py` still lists the retired `dots` engine (pre-existing).


### 2026-10-31 — Voxtral TTS integrated; direct transport + real voice cloning

**Asked:** integrate Voxtral — an OpenRouter key was added, model `mistralai/voxtral-mini-tts-3-0` — and work out how its voice cloning could be supported. The link provided was Mistral's *July-2025 ASR* announcement; the TTS model is a later, separate release, so the research pass came first.

**What Voxtral actually is now:** Voxtral TTS 3 (`voxtral-mini-tts-3-0`, Public Preview, released 2026-10-20, $13 per 1 M chars per Mistral's model page). It is **not** the ASR family (Mini 3B / Small 24B), and **not** the March-2026 open-weights 4B TTS — that one is deprecated, ships BF16 weights needing **≥16 GB VRAM** under vLLM-omni, and so cannot exist inside the 4–6 GB TTS budget on Windows. Cloud-only, therefore.

**The transport surprise that made this cheap:** Mistral's own API returns `{audio_data: base64}` (and SSE deltas when streaming). **OpenRouter returns a raw bytestream** — `content-type: audio/pcm;rate=24000;channels=1`, s16le mono 24 kHz — which is nSpeech's PCM contract exactly. No base64 decode, no resampling, no new pipeline: the adapter streams `resp.body` and is otherwise a sibling of the existing cloud adapters. `OPENROUTER_BASE_URL` selects the EU in-region route (higher per-char price, Business plan required) — implemented, not exercised.

**Voice cloning: OpenRouter cannot, the model can — and now nSpeech does.** OpenRouter's `POST /audio/speech` schema *does* carry `input_references` (one to three `input_audio` parts, optional transcripts). For this model the request is refused **before any provider call**: `404 "No endpoints supporting voice cloning found for this model"`, routing funnel `… failed_routing_step: "Filter by Reference Support"` (3 endpoints → 2 after regional surcharge → 0 after reference support). Identical for reference+transcript, reference-only, and reference+voice, so it is capability metadata, not a payload mistake. The metadata says so outright — `GET /api/v1/models/mistralai/voxtral-mini-tts-3-0/endpoints` returns three Mistral endpoints (`tag: mistral/zdr`), each with **`supports_voice_cloning: false`**, `supports_multiple_audio_references: false`, `supports_image_reference: false`, `pricing.prompt: 0.000013`. Those flags describe OpenRouter's Mistral endpoint, not Voxtral.

**So the engine gained a second transport.** `MistralAdapter` speaks `api.mistral.ai` when `MISTRAL_API_KEY` exists and falls back to OpenRouter otherwise; `health()` reports `{transport, voice_cloning}` so the active route is visible. Direct is the full surface: `ref_audio` cloning, `expressiveness`, `phoneme_hints`; OpenRouter remains the no-key fallback.

**Cloning is proven by pitch, not by a 200.** Two references of different register were synthesised, then re-synthesised as clones: Heidi (`voice_481`) 178 Hz → clone **176 Hz**; James (`voice_3150`) 100 Hz → clone **99 Hz**. Each clone tracks its own reference, so `ref_audio` really changes the speaker. Payload is `ref_audio` alone (bare base64 MP3 or WAV, **no transcript**, no `voice_id`). A `provider.options` passthrough of `ref_audio` on OpenRouter also answers 200 — unverifiable, therefore unused. BYOK is not a workaround: it swaps the credential, not the request builder, and adds a 5 % fee.

**Two provider surprises found by probing, both of which would have shipped broken audio:**

1. **`response_format: "pcm"` on the direct API is float32 at 24 kHz, not s16le** — 407 040 bytes where the WAV payload is 207 360 for the same speech, and 96.7 % of the odd 16-bit halves sit in the float32 sign+exponent band. OpenRouter's `pcm` *is* s16le 24 kHz, so the same field means different things per transport. The direct transport therefore requests `wav`, validates the RIFF header (PCM/mono/24000/16-bit) and forwards only the `data` chunk — the header is the proof.
2. **`GET /v1/audio/voices` pages at 10 by default** — a naive call reports 10 of the 66 presets (`limit=100&offset=0` returns all 66, matching our catalogue exactly). So the static catalogue stays the source of truth and the API is consulted only for workspace voices.

**Saved voices are gated:** `POST /v1/audio/voices` answers `403 "Custom voices require an active paid plan"` on this account. That settled the design — nSpeech stores the reference clip itself (`voices/mistral/<name>.wav|.mp3`, overridable via `NSPEECH_MISTRAL_VOICES_DIR`) and sends `ref_audio` per request: no paid plan, no `retention_notice` expiry (Mistral's saved voices default to 30 days), and the clip stays in our control. `cloneVoice`/`deleteVoice` manage the store; `previewVoice` renders an upload without storing it.

**A reference clip is capped at 30 s — and the docs say otherwise.** The first real clone failed on every request with `400 code 3051 "Reference audio duration 52.47s exceeds the maximum allowed duration of 30.0s"`; the message is about the **reference**, not the generated audio, which is why it read as a phantom limit. Mistral's own doc says "a few seconds to a few minutes", so the live API won. Fixed in two places: `prepareReference()` decodes every upload (ffmpeg from stdin, any WAV/MP3 — the clip only stated its real length in samples, a 48 kHz WAV hiding behind a 52 s duration) and cuts anything over the cap at a quiet 20 ms window, targeting 29.5 s, with a 10 ms fade; and `_referenceBase64()` heals a clip **already** stored by rewriting it in place on first use, so a voice cloned before the guard existed starts working instead of failing forever. A clip inside the cap is never re-encoded — a WAV's header states its own duration, so the common path costs no decode.

**Streaming:** `stream: true` returns `text/event-stream`; `speech.audio.delta` carries base64 fragments of **one** WAV container (a single `RIFF`, ~19.2 kB per delta) and `speech.audio.done` ends it. The adapter holds back only the header, validates it, then forwards audio progressively — so a 15 000-char render never materialises as an 88 MB base64 string.

**The way forward, now built:** cloning lives in the direct transport, described above — reference clips stored by nSpeech, sent per request. Deliberately *not* Mistral's saved voices: they need a paid plan and carry a `retention_notice` (30 days default, 365 max), so a preset pointing at one would rot.

**Other provider facts, all probed live:** `voice` is **mandatory** (a request without one is `400 "An explicit voice is required for this TTS provider."` — there is no provider default, so the adapter substitutes `voice_3150`); an unknown voice is a `404` whose message OpenRouter flattens to `"Provider returned 404"`; `speed` is accepted and **ignored** (the same sentence rendered 8.56 s / 7.12 s / 7.60 s at omitted / 0.7 / 1.5 — the spread is generation noise); `instructions` is accepted and ignored ("not available at launch"); renders are **not byte-stable** (53.76 s vs 53.60 s for identical input), so the render cache is the only reproducibility there is; 4× input → 4.28× duration, so long text is genuinely generated rather than repeated. **15 000 chars in one request works** (22.9 min of audio, 66 MB, 888 ms) and scaling is linear across 4 000 / 8 000 / 15 000, so `maxChars = 15000` is the verified size rather than a guess.

**Built:** `server/cloud/mistral.js` (engine `mistral`, slug `mistral_voxtral_mini_tts_3`, aliases `voxtral` / `voxtral_mini_tts_3` / `mistral_voxtral`); a 66-voice static catalogue taken from OpenRouter's `voice` enum with Mistral's published names and languages (36 Voxtral-3 voices + 30 Voxtral-2 emotion slugs), each carrying `language` so a client can pick by language — German is exactly one preset voice, **Heidi `voice_481`**; `extra_body.emotion` (34 values) and `.pace` (5) written into the input as inline tags, with `400` on an unknown value because the provider drops unknown tags **silently**; `speed`/`instructions`/`language` logged as unsupported and never sent; dashboard pages `web/pages/mistral/{generate,voices}.html` (voices page = catalogue + preview + presets, no clone flow); `docs/providers/mistral.md`; API reference, spec and engine tables updated; `OPENROUTER_API_KEY` added to `.env.example`.

**Voice validation deliberately does not reject on membership** for this engine: the catalogue is a static list of a provider enum that can grow, so an unlisted id is forwarded and degrades to the provider's own 404 rather than to a false rejection of a working voice.

**Verified:** `node scripts/probe-voxtral-adapter.js` — **42 checks, all pass, zero spend**: registry/alias/default resolution; transport selection and health flags; request bodies for BOTH transports (wav+stream vs pcm, model-prefix stripping, `ref_audio` replacing `voice_id`, tag order, `expressiveness` validated 1.0–5.0, `phoneme_hints`); refusals (unknown emotion/pace, empty input, reference on OpenRouter, clone without a key, bad clone names, non-audio clips); the **WAV stream parser** (byte-at-a-time feeds, bulk passthrough, 16 kHz / stereo / 8-bit / non-RIFF all refused as 502); the **SSE reader** (reassembling one container split into 137-byte deltas, stopping at `speech.audio.done`, an `error` event → 502); the **clone store** (write, list, resolve, render via `ref_audio`, delete, preset refusal, preview writes nothing); error mapping on both transports; and `/v1/voices`, `/v1/models`, `/v1/admin/engines`.

**Verified live** (paid, a few cents): `scripts/probe-voxtral-direct-live.js` (D1 catalogue, A1–A4 response encoding incl. the float32 finding, B1/B2 cloning, C1/C2 streaming, E1/E2 error bodies, D3 clone-identity by pitch, V1 saved-voice gating) and `scripts/probe-voxtral-live.js` (A–K OpenRouter measurements, **P** clone → list → render through `/v1/audio/speech` → delete, **Q** the multipart `clone`/`preview`/`delete` routes, **N** ear-test clips including a German clone).

**Restart required:** adapter, registry, `/v1/models`, `/v1/voices`. Dashboard files are static.

**Open:** the EU OpenRouter route is untested (Business plan); no ear test yet of German `voice_481` — or of a German clone — against F5-German, which decides whether Voxtral becomes a default for narration rather than a cheap alternative; per-sentence emotion tags are possible by writing them into `input` (nSpeech exposes one emotion/pace per request); `conversation_history` (contextual TTS) is unused by dialogue mode; realtime TTS (`voxtral-mini-tts-realtime-3-0`) is a WebSocket session nSpeech has no path for; `voices/mistral/` is gitignored via `voices/`, so a clone is not part of the repo — by design, it is per-machine state.

### 2026-10-31 — F5 language detection rebuilt; the "small classifier" measured and rejected

**Per-language default voice (`voice_by_language`).** One default reference cannot serve a bilingual engine: with the default set to `Simon_DE` (German), English renders were cloned from a German reference — "That's not good, English default needs to be different." The language is only known inside the worker (detection or explicit `extra_body.language`), so the split cannot happen in Node: `resolveSpeechParams` now forwards `voice_by_language` (validating every mapped id at request time) and `resolve_voice_name()` — a new pure function next to `resolve_language`, called *after* routing — picks the entry for the detected language. An explicit request voice still wins; the map only fills an unset one. Live config afterwards: `en → Melon 3`, `de → Simon_DE`. `defaults.set` validates the shape (`{language: voice}`), and 9 probe cases cover the selection rule. Requires a worker restart (adapter change); the flat `voice` was left in place until then so no request could fail in the gap.

**Root cause found after the rewrite — the defaults pinned English.** `defaults.json` held `f5tts.extra_body.language: "en"` (and `cfg_strength: 2.5`, an EN-only value). Defaults are merged in `resolveSpeechParams` *before* detection runs and fill only unset fields, so every request that did not set `language` was pinned to English — `detect_language` never executed, and German text went to the English checkpoint. That is what "the language detection seems to fail" actually was, at least for the default path. Fixed live through `PUT /v1/defaults/f5tts` (no restart needed — the store is process-cached): the entry no longer pins `language` or `cfg_strength`. The 2026-09-01 note ("per-engine server defaults must stay language-neutral for bilingual engines") already said this; the pin survived it.

**Reported:** "The language detection seems to fail." It did, reliably, on short German. The scorer read the whole text (no window — detection runs once per request, before F5's own chunking, so one checkpoint renders everything), but scored with two hand-written lists of **25 German / 32 English** function words plus +2 per umlaut, and only split tokens on `, . ! ?`.

**Measured before touching it** (`scripts/probe-language-detect.py` now holds the cases): **6 of 18 realistic inputs misrouted**, five of them with the same signature — *zero evidence*. `Wir starten jetzt.`, `## Kapitel 1: Anfang`, `Morgen wird es besser.`, `Kapitel, Abschnitt, Anhang`, `12 kg, 40 Grad, 3 Minuten` all scored 0–0 and went to the English checkpoint. The sixth was a German paragraph quoting a longer English sentence (7–7 tie). The lists also missed `wir`, `mit`, `von`, `zu`, `im`, `am`, `wird`, `sind`, `hat`, `sie`, `es` — some of the most frequent German words. Nothing logged the verdict, so the only symptom was audio that sounded wrong.

**What replaced it** (`src/nspeech/engines/f5tts.py`): 192/165-word lists with homographs (*in*, *an*, *am*, *so*, *also*, *will*, *was*, *war*, *hat*, *man*, *fast*, *bald*, *halt*, *tag*, *kind*) deliberately in **neither** list, and their disjointness asserted at import — an overlap raises instead of silently scoring both sides. Tokenising is Unicode-letter based, so `**der**`, `„der`, `(der)`, `der:` all yield `der`. Added German-only morphology (`-ung`, `-keit`, `-heit`, `-schaft`, `-lich`, `-isch`, `-tät`, `-iert`…) with length floors that keep *sung*/*young* out, and mid-sentence capitalised nouns (+2 at ≥40% of eligible tokens, or when a line capitalises every content word — the German heading shape). The first 200 characters are scored twice: the opening establishes the document's language. Tie/empty/no-evidence still → English. **36/36 probe cases pass**, including every recorded misroute; `probe-language.py` (explicit-language contract) still passes.

**The classifier was measured, not assumed — and the diagnosis changed twice.** `badkid-classifier` is Qwen3 0.6B Q8 on a CPU llama-server (:4080, ~26 ms/token, thinking disabled). First pass (forced output) said "no signal"; the dump proved that was a readout artifact:

- *Forced one-word label* — first-token probability sat at **0.72–0.84 "German" for every input**, English included, and got *worse* with more text (588 chars of unambiguous German prose → P("German") 0.35, content `"en"`). Not truncation: 189 prompt tokens reached the model.
- *Question asked in German* — answers "Deutsch"/"Deutsche" for **all 20** cases, including plain English. The answer language follows the question, not the content.
- *Sentence answer to an English question* ("This text is written in which language?", 32-token cap, temp 0) — **18/20** on the same mixed sample, ~330 ms median, deterministic (3/3 samples agreed everywhere it answered). Failures: a run-on that never names a language, and an English essay quoting a German line (called German).

So the model *can* do the task under free generation — which is exactly why spelling correction works, and why a one-token classify readout was the wrong instrument to judge it. It is still **worse than the lexicon on the same 20 cases (20/20)**, ~300× slower than the scoring step, and would make a local GPU engine depend on the gateway. The 27B local model (`badkid-llama-chat`) also answered *en* for *Wir starten jetzt.*, *Der Abgrund blickt zurück.* and *Kapitel, Abschnitt, Anhang*. **No model runs in this path.**

**Then the spell checker was read, and it settles the design** (`D:\DEV\onnx-wrapper`, manager.js): `spell@auto` is a **stopword gate with fuzzy edit-distance-1 matching** — exact stopword hit 2 points, one-edit-away 1 point, umlaut +2, `topScore < 2` → unknown, tie → unknown. The classifier is named in its comment as an unused "upgrade path if we ever need broad language coverage (costs ~50-100 ms + a service dep)". So the working sibling project solved this with the same instrument, only better tuned.

**Borrowed from it** (same session): exact hits now score **2**, not 1, and a misspelled function word scores **1** via edit distance 1 for 4–12-letter tokens (3-letter tokens excluded — *her* is one edit from *der*). Five typo/dialect cases added to the probe (`isch` for `ich`, `nciht`, `eien`, `teh`, `questoin`): **41/41 pass**. Detection cost measured at **11.7K chars → 38 ms**, once per request, against a render that takes minutes.

If a tiebreak is ever added, it must use the sentence shape with an English question — never a one-word answer, never a German question.

**Observability:** every detection logs `language detected {lang, de, en, chars, sample}` — a future misroute is a log line, not an ear test.

**Probe:** `scripts/probe-language-detect.py` (36 cases, run under `venv/f5tts/env`). **Docs:** `docs/providers/f5tts.md` §"How routing works" rewritten with the four signals and the classifier measurement.

**Restart required:** the F5 worker runs the old code until the server restarts.

### 2026-10-30 — Issue #7: `eleven_v4_turbo` already registered; the report was a catalog-reading artifact

**Reported:** "registry.js currently registers only older ElevenLabs slugs — add `eleven_v4_turbo`, verify routing/generation with Melon 3 (`tLz0KTPteAXd06XSE8k3`)."

**Nothing was missing.** `eleven_v4_turbo` has been in [registry.js](server/cloud/registry.js) since `986e0cd` (2026-09-30) as the ElevenLabs `default: true`, with `eleven_v4` beside it, and the provider's own `GET /v1/models` still lists it (10,000 chars, 0.5 credits/char). The reported "only older slugs" reading matched neither the working tree nor `origin/main`.

**Verified live (after restart, port 2233 — `.env` overrides `NSPEECH_PORT`, config.json's 8000 never applies):** `/v1/models` advertises `eleven_v4_turbo` as the engine default; `POST /v1/audio/speech` with the Melon 3 voice and a 48-char German line returned HTTP 200, 34,272 bytes, 4.284 s MP3 (64 kb/s mono 32 kHz) in 3.2 s — the log shows `ElevenLabs generate {model: eleven_v4_turbo, voice: tLz0KTPteAXd06XSE8k3, batch: false}`, so the slug reaches the provider verbatim. Cost: 24 credits.

**Regression probe added — `scripts/probe-elevenlabs-v4-routing.js`, 13 checks, all pass, zero spend.** It pins the whole path offline: `resolveCloud` → adapter + provider id, bare-prefix default, exactly one default in `listCloudEngines`, `engineNameFor` → `elevenlabs`, model-aware gate at 9600 (agrees with `shouldChunk`), the outbound body (model_id, PCM format, `speed`/`style` **absent** because v4 ignores them, no `optimize_streaming_latency`, continuity forwarded, `language: auto` omitted), Melon 3 passing request-time voice validation while `'Kimi'` still 404s, `resolveSpeechParams`, and `/v1/models`. A future catalog edit can no longer drop the slug silently.

**Found while verifying — the ElevenLabs dial-in is inert, same shape as the 2026-09-10 bug.** `defaults.json` holds the Melon 3 configuration under the **slug** keys `eleven_v3` / `eleven_flash_v2_5`, but defaults are looked up by canonical engine name (`elevenlabs`), so neither ever matches. A `model: eleven_v4_turbo` request that omits `voice` therefore renders with the adapter fallback (George), not Melon 3. Not re-keyed here: activating `batch: false` + the saved voice for *every* ElevenLabs request is a deliberate dial-in, not a silent migration — same reasoning that kept the MiniMax slug entries inert on 2026-10-24. Explicit `voice` in the request sidesteps it entirely.

**Docs:** none needed — `docs/providers/elevenlabs.md`, `API_REFERENCE.md` and `nSpeech_Spec.md` already listed the model. Issue #7 closed with the evidence.

### 2026-10-24 — Dashboard selection split from the client default engine

**Reported:** "whatever we select in the dashboard for the engine is the default engine reported to the clients… if I make tests or settings for a cloud model, it 'replaces' the loaded F5 engine as the default."

**Two bugs behind one symptom, both in the same line of thinking ("the current engine")**:

1. `POST /v1/admin/engine` **unloaded the resident local engine** when the target was cloud — with the comment "so we don't waste VRAM". A cloud engine uses no VRAM; the only effects were a cold F5 for the next client request and a 409 refusal whenever a local request was in flight.
2. `currentEngine` was simultaneously the dashboard's context **and** what `model: "nspeech"` resolved to. So the selection *was* the default, by construction.

**Shape:** `defaultEngine` is now its own persisted field (`.engine_state.json` holds `{engine, defaultEngine}`). `currentEngine` keeps its old meaning — dashboard context, and residency for local GPU engines. `nspeech`/omitted model resolve to `defaultEngine`; `engineNameFor` agrees, so defaults and presets stay keyed to the engine a client actually reached. A pre-split state file seeds the default from its `engine` value, because that engine is what clients were already getting.

**Cloud selection is now a context change**: no unload, no spawn, no busy check, `status: "cloud_selected"`. Selecting another local GPU engine is still a real switch (one GPU slot); if that evicts the client default, the next `nspeech` request cold-starts it — unavoidable with one GPU, and now the only way the default can go cold.

**Surfaces:** `POST/GET /v1/admin/default-engine`; `/engine` and `/health` report `{engine: <default>, dashboard: <browsed>}`; `/v1/admin/engines` gained `default` and per-entry `is_default`; `/v1/models` and `/v1/voices` (no `?engine=`) follow the client default rather than the browsed engine. Navigation keeps following the browsed engine (`getEngineState().dashboard`).

**Where the setting lives:** first attempt put a `Default: <engine>` badge in the header; David's verdict was that this is bad UX — the control belongs next to the engines it describes. It now sits in the Home page engine grid as a **checkbox** per engine (checked + disabled on the default), and checking one is an explicit act that also converges residency: a local engine is loaded (unloading the other GPU engine), a cloud default frees the GPU engine. `gpu:false` residents (Kokoro) are never unloaded. The pointer moves immediately and the load runs in the background (a ~30s cold start must not hang a checkbox); progress arrives on `/v1/admin/events`, and a failed load is emitted as an error event naming the reason. The route returns `202 {engine, previous, status, converging}`.

**Live check found a bug in that change (fixed in the same session).** Setting the default while a *cold start* was already in flight, then switching back, produced: f5tts spawn at 18:20:04 → cloud promotion at 18:20:16 → `_unloadOtherGpuEngines` fired a stop at a worker that was still loading, the request failed (nothing listening), and the map entry was deleted under the pending `start()` → health polls to the 180 s timeout → `engine_start_failed` at 18:23:06. The pointer had moved, the error surfaced as designed, but the switch lock had sat on a doomed start for three minutes. Fix: `promoteDefaultEngine` now chains on `_switchLock` (so it can never interleave with a switch) and `_convergeResidency` **awaits `whenReady()` for any `spawning` GPU worker** before stopping it. Regression test: "a promotion waits for an in-flight GPU start before stopping it" (fake worker resolving `whenReady` after 30 ms, asserting the order `ready` → `stop`).

**Verified live after the restart:** `/engine` and `/health` return `{engine, dashboard}`; `POST /v1/admin/default-engine` answers `202 {converging:true}` in 6 ms; promoting `minimax` freed the GPU slot immediately; the promotion back to `f5tts` was the case that exposed the interleaving bug.

**Verified offline:** `scripts/probe-engine-split.js` — 13 checks: `nspeech`/null/empty resolve to the default (with the dashboard pointing elsewhere), `setCurrentEngine` leaves the default alone, `setDefaultEngine` validates and reports the previous value, **a fake resident F5 worker is not stopped when MiniMax is selected** while `currentEngine` moves and `defaultEngine` does not, the two new routes (including 404/400 bodies), **promoting a cloud default stops and drops a fake GPU worker and moves the dashboard context**, **promoting a local default delegates to `_doSwitch`** (stubbed — the probe never spawns a worker), **a promotion waits for an in-flight start before stopping the worker**, `/v1/models` naming and flagging the default, and `/v1/admin/engines` flagging both pointers. UI verified live: the grid renders one checkbox per engine (checked + disabled on f5tts), and the earlier `Set default` button flow moved the pointer both ways with the state file carrying both fields.

**Restart required:** manager, admin routes, `/engine`, `/health`, voices. Dashboard files are static and already live.

### 2026-10-24 — MiniMax options on the dashboard, saveable as engine defaults

**Asked:** expose every MiniMax option in the dashboard like F5 does, and let them be saved as engine defaults that apply when a request leaves the field unset.

**The blocker was not the options — it was the key.** `web/js/generate-widget.js` PUT `…/v1/defaults/<params.model>`, and on cloud pages `params.model` is a **model slug** (`minimax_speech_2_8_turbo`). The relay resolves defaults with `engineNameFor` (`minimax`), so every cloud dial-in ever saved was unreachable — the 2026-09-10 bug, still live on the cloud side and invisible because "saved" only wrote a file. Fixed at both ends:

- `server/api/defaults.js` normalises `:engine` through `engineNameFor` on GET/PUT/DELETE, so a slug, a legacy alias, a bare engine name or `nspeech` all land on the canonical key.
- `web/js/dashboard.js` stamps `element.dataset.nsEngine = engineKey`; `generate-widget.js` prefers an explicit `engine` option, then that dataset, then `params.model` — pages stop sending slugs.

**Existing slug-keyed entries are deliberately NOT migrated.** `defaults.json` still holds `minimax_speech_2_8_turbo`/`_hd` and `eleven_v3`/`eleven_flash_v2_5`. Migrating them would silently activate `emotion: surprised` + `clean: 'llm'` on every MiniMax request — a surprise, not a fix. They stay inert until deleted.

**Options now wired** (`server/cloud/minimax.js` `buildRequestBody`, pure and probe-covered): `pitch` (±12, clamped), `vol`, `emotion` (+ `whisper`), `voice_modify` {pitch, intensity, timbre, sound_effects}, `text_normalization_mode` (basic/quality, replacing the deprecated boolean), `language`, `blend`→`timbre_weights`, `subtitles`, `latex_read`, `pronunciation`, `sample_rate`/`channel`/`bitrate`, `batch`. Dashboard gained sliders for semitone pitch, deepen/brighten, stronger/softer, fuller/crisper, a sound-effect select and the normalization-mode select (the old checkbox mapped to the provider's deprecated field).

**Two provider constraints found by probing, not reading:**
1. `voice_modify` is refused for `format: pcm` in either mode ("voice modify does not support pcm format"), and **in stream mode only mp3 is accepted**. So a request carrying it is sent as a buffered **WAV** render and the RIFF header is stripped (`wavDataOffset` walks the chunk list) back to s16le 24 kHz mono. Everything else keeps streaming PCM. Progressive first-byte is the price of those four dials.
2. `voice_setting.pitch` is **not** range-checked by the provider — pitch 13 returned 200. The clamp is ours or the value passes through undocumented.

Also unprovable: `timbre_weights` is accepted on 2.8 but makes no measurable difference, and MiniMax has no seed, so byte-length comparison cannot settle it. No UI shipped for it.

**Verified:** `scripts/probe-minimax-options.js` — 21 checks (wire format, every mapped option, clamps, enum rejections, RIFF parsing incl. a `LIST` chunk before `data`, and the defaults-key normalisation agreeing with the relay). The page was driven live in the integrated browser: all controls render, `buildParams()` emits the expected payload with nested `voice_modify`, and `dataset.nsEngine` is `minimax`. Live smoke of the WAV path: three renders (baseline PCM, `voice_modify` pitch/intensity, `sound_effects`) all returned clean PCM with no `RIFF` leak.

**Restart required:** the adapter and the defaults route are server-side; the dashboard files are static and already live.

**Docs:** `documentation/API_REFERENCE.md` `extra_body` tables + provider matrix; `docs/providers/minimax.md` §8 gained the option→field map and the WAV constraint, and its §4 gained the clone-tempo findings.

### 2026-10-24 — Cloned-voice tempo measured; production cast goes to ElevenLabs

**The question:** the MiniMax clone `Herrbasan_EN` read the drill noticeably slower than its dialogue partner. Hypothesis from David: the clone absorbed long pauses from its reference audio, i.e. confused cloning rather than slow speech. If the pauses were the whole story, a clone with a tighter reference would fix it and no ElevenLabs credits would be needed.

**Measured, not argued.** Both clones of the same speaker were rendered on the same document (Kimi2 unchanged, 2 s gaps), then the audio was segmented per turn and split into articulation vs in-turn silence:

| voice | turn time | in-turn silence | wpm | wpm of speech only |
|---|---|---|---|---|
| `Herrbasan_EN` | 393.2 s | 25 % | 134 | 179 |
| `Herrbasan_DE` | 333.6 s | 23 % | 158 | 204 |
| `Kimi2_voice` (both runs) | 459.1 s | 21 % | 157 | 199 |

**Verdict:** the hypothesis explains a little, not most. The EN clone carries only 2 points more in-turn silence, while its actual articulation is 12 % slower (179 vs 204 wpm of speech). ~20 % in-turn silence is simply what MiniMax narration looks like in this material — the partner voice sits at 21 %. There is no MiniMax parameter that tightens pauses independently: `speed` changes both, and its steps are coarse (1.0→1.2 and 1.2→1.3 differ by less than run-to-run variance; 1.4 is the real step).

**Casting:** `Herrbasan_DE` landed at 158 wpm against Kimi2's 157 — the match the EN clone never had. Proved the German clone reads the English document fine; the accent question is an ear call.

**Decision (David, 2026-10-24):** the odd pauses stay odd, so the production cast is the **ElevenLabs clones** after all. MiniMax remains the cheap test engine — the pipeline is verified on it, and the dialogue turn cache means a recast costs only the turns whose voice changed (11/24 hits on the DE run).

**Docs:** `docs/providers/minimax.md` gained the clone-tempo findings under Voice Cloning.

### 2026-10-24 — MiniMax voice list: a cloned voice has no name, in any field

**Asked:** the dashboard shows cloned voices as `moss_audio_<uuid>`; is the name stored somewhere else?

**Answered from the provider, not from inference.** Live `POST /v1/get_voice` (2026-10-24, this account): 332 `system_voice`, 17 `voice_cloning`, `voice_generation: []`, `music_generation: []`, `voice_slots: null`. The official OpenAPI (`VoiceCloningInfo`) defines **`voice_id`, `description`, `created_time` — no name field**. The live payload also returns `voice_name: ""` for all 17; undocumented, always empty. `description` is documented as "the description provided during cloning", but the clone request has no such field (`file_id`, `voice_id`, `clone_prompt`, `text`, `model`, `language_boost`, `text_validation`, `accuracy`, `need_noise_reduction`, `need_volume_normalization`, `aigc_watermark`), and it comes back `[]`.

So the mapping is correct as it stands — nSpeech shows `voice_id` because `voice_id` is all there is. Two id shapes identify the origin: caller-chosen ids from `POST /v1/voice_clone` (`Melon_DE`, `Simon_voice`, …) versus `moss_audio_<uuid>` assigned by the web console, whose typed name never reaches any documented endpoint. Voice management is Get + Delete — there is no rename. `pv_<epoch>` entries are quick-clone previews and are filtered.

**Naming path:** a voice **preset** (`voice` = the `moss_audio…` id), which is the existing preset layer — not a second alias mechanism. Identification path: preview each one and listen; the date is the only other hint (`created_time`, already exposed as `created`).

**Done the same day:** the five web-console voices were identified by ear and bound as four presets in `presets/minimax.json` — `murtha`, `kimi-teen`, `herrbasan-de`, `herrbasan-en` (ids are the client-facing `voice` values; `name` carries the display label). One entry was a duplicate of `kimi-teen` and was deleted from the account via `DELETE /v1/voices/:id?engine=minimax`; the live listing confirmed 15 clones / 4 presets afterwards. The file is **not** committed — the repo is public and it carries this account's clone ids, the same reason `defaults.json` is ignored.

**The presets were then invisible in the dashboard's voice selector** (reported 2026-10-24 evening). Nothing was lost: the API returned all four, but the MiniMax and ElevenLabs generate pages grouped voices by `category` (cloned) and `language` (everything else), and a preset has neither — so it landed in a `ZZ` bucket *below* 330 system voices, which read as "the name mapping is gone". Fixed on both sides: `presets.toVoiceList()` now emits `category: 'preset'` (the documented three-category client view), and both pages render a **Presets (named)** group first, selected by default. The xAI and Gemini pages already had a `voice_type === 'preset'` branch — that is why the bug looked engine-specific.

**Caveat worth keeping:** MiniMax's own docs state a cloned voice must be used in at least one synthesis call before it appears in `get_voice`, and the Voice Clone page adds that an unused clone is deleted after 7 days. Voices in use since July are still there, so usage keeps them alive — but a preset pointing at a voice nobody speaks is not a keeper.

**Docs:** `docs/providers/minimax.md` §5 now states all of the above with the schema evidence.

### 2026-10-24 — Dialogue mode: multi-speaker posts as one audio file

**Asked for (handover 2026-10-23, storage box `scratch/nspeech-dialogue-mode-handover.md`):** render a multi-speaker post — one voice per speaker, one audio file — with per-turn synthesis. First target `blog/drafts/the-drill.md` (2 speakers, already re-authored). Test engine MiniMax, production ElevenLabs clones.

**The seam that made it workable:** the article carries **identity only** (`preset=narration:<speaker-id>`); engine/model/voice are a generation-time binding. Casting is therefore a request override, never an article edit — the MiniMax test pass and the clone render read the same document.

**Parser — `server/dialogue-parse.js` (new), the MD-Blocks v1.8 narration subset.** The repo had no usable parser to import (nui_wc2's `parseBlocks` lives in an ~8,300-line browser module; `md-blocks/tools/render.js` is a standalone CJS script), and the shared extraction is now tracked as **md-blocks#6**. So the extractor is spec-scoped with guardrails: faithful §3 attribute grammar (all value forms, the closed bare-key set with the open `data:` namespace, duplicate keys, raw `<`/`>`), and the §7/§5.2 errors that decide whether a turn list can be trusted. Outside the subset — `var` payload pairing, `columns` weights arithmetic, duplicate `id`s, media-class `kind` stamps — it validates nothing, because none of it can change which text is spoken. It is loud about everything it *can* see: nested/unclosed block, marker inside a block, `mb:/main`, stray `col`, malformed `pause`, beat inside a turn, conflicting display names, bare narration, a third preset segment, and `audio=` on a turn.

**`audio=` is an error, deliberately.** A recording exists for that turn; silently re-rendering it would re-bill text the author already paid for. Refusing is the honest failure.

**Cast — `server/dialogue-cast.js` + `dialogue-cast.json`.** Resolution is request `cast` → registry → **400 naming the unbound id**. No fallback voice, no default engine. A recast onto another engine/model drops the registry's `settings` (they were dialled in for the old engine and would leak knobs the new provider may not even read). Overrides may be partial (voice only).

**Shared resolution — `server/speech-params.js` (extracted from `speech.js`).** `/v1/audio/speech` and dialogue now resolve engine → defaults → preset → voice validation through one function, so the two paths cannot drift. Same failure codes as before.

**Cache — one entry per turn**, keyed through the existing `renderCache.keyFor` (engine, model, voice, speed, instructions, tuning extra_body, cleaned text), stored in `.cache/dialogue` by a parameterised `renderCache` (the atomic-write + sidecar + TTL/LRU implementation is shared, not duplicated). Two consequences worth knowing:

- **Editing one turn re-renders its neighbours.** Reply context is part of a turn's audio, so an edited middle turn invalidates three turns. That is the correct trade-off — the alternative is context-free prosody — and it bounds the cost at the neighbours rather than the document.
- A recast re-renders everything, because the binding is in the key.

**Assembly — `server/dialogue-audio.js`.** Edge silence is trimmed per turn (RMS < 0.008 over 20 ms windows — the thresholds measured in `probe-silence-detect.js`, reused rather than re-invented), keeping a 20 ms guard and a 5 ms fade so a cut never lands on a hard onset or a DC step. Gaps are explicit: `gap_ms` (default 400) between turns, a `pause` beat **replacing** it at that junction. Master loudness stays the transcode path's job (`dynaudnorm`), exactly as for single-voice speech; raw `wav`/`pcm` outputs stay untouched.

**Context, and what is deliberately absent.** `previous_text` (tail ≤500) / `next_text` (head ≤250) are wired through `extra_body` for ElevenLabs only — its adapter already carries them and drops them for the v3 family, which rejects the fields. MiniMax and the rest read neither, so a capability table gates it rather than every engine receiving fields it ignores. A deterministic per-turn `seed` is **not** derived: ElevenLabs' seed support differs by model and is unverified for v4, and an unverified field on every turn is an outage waiting for the wrong model. Reproducibility comes from the turn cache; a caller who wants a pinned seed puts it in the binding's `settings`.

**Verified — `scripts/probe-dialogue.js`, 48 checks, all pass, zero spend:** extraction on the committed fixture (turns, beats, names, order, fenced-code-as-content, `data:` ignored); every §3/§7/§5.2 error above; the setext-`---` trap; cast resolution incl. recast-settings-drop and the unbound id; edge trim and gap arithmetic; the route with a fake engine (24 turns of real content, gap/beat timing exact, cache miss→hit→byte-identical, edited-turn neighbour invalidation, `estimate_only` resolving no params, empty and silent engines → `502 empty_audio`, unbound speaker → 400 before any render); the persisted manifest.

**Verified against the real draft** (`--file`): 24 turns, 13 × `david-a-renelt` + 11 × `kimi-k3`, 20 speaker switches, 0 beats, every block named. `estimate_only` on the real document: **11,365 chars** (David 4,675 / Kimi 6,690), one engine (`elevenlabs`/`eleven_v4`). A full offline render of the same document assembled 24 turns in 11,600 ms = 24×100 ms + 23×400 ms gaps — exact.

**Live MiniMax render (2026-10-24, paid, ~11.4K chars on `speech-2.8-turbo`):** cast override to `English_Trustworth_Man` (David) / `English_CalmWoman` (Kimi), `mode` untouched. In-process because the running server predates the route (a restart is needed to expose it); same `relayDialogue`, same ffmpeg transcode, same `.cache/dialogue`, so the HTTP retest after a restart costs nothing. Result: **24/24 turns, 43.4 s wall, 784.74 s of audio** (13:04.80 decoded, 6.28 MB at 64 kb/s mono 32 kHz). Manifest arithmetic exact: `Σ duration_ms 775,540 + 23 × 400 = 784,740` = `audio_ms`, delta 0. Seam check on the decoded audio (RMS windows, same thresholds): **all 23 expected gap positions found**, no run longer than 1 s. The three shortest turns are real dialogue beats ("no.", "A minute later:", "I don't feel like stopping."), not parser debris.

**Found while rendering — cloud "Save as Default" is inert (not fixed, reported).** `web/js/generate-widget.js:74` PUTs to `/v1/defaults/<params.model>` — on cloud pages that is a **model slug**. The relay looks defaults up by canonical engine name (`engineNameFor`), so every slug-keyed entry is unreachable: in `defaults.json` today `f5tts` resolves, while `minimax_speech_2_8_turbo`, `minimax_speech_2_8_hd`, `eleven_v3` and `eleven_flash_v2_5` never match. This is the 2026-09-10 bug still live on the cloud side (the dashboard's local pages happen to send the engine name). Incidentally this kept the test clean — the MiniMax entry carries `emotion: surprised` and `clean: 'llm'`, which would otherwise have coloured every turn.

**Incidental:** `flac` is advertised in `formats.js` but belongs to neither the transcode nor the raw set, so a `response_format: "flac"` request returns PCM labelled `audio/flac`. Pre-existing, untouched (flagged in the file); the transcode path only has mp3/opus/aac encoders.

**Open:** the **ElevenLabs clone render** (paid — the cast registry still holds `REPLACE-WITH-CLONE-ID`, which voice validation rejects before any spend; fill the two clone ids to run it) and a **human ear test** on `logs/dialogue/the-drill-minimax-2026-10-24.mp3`; the route needs a server restart to be reachable over HTTP; no SDK helper or dashboard page for dialogue yet; `README.md` does not mention the mode; `previous_request_ids` chaining (same-speaker runs) is not wired — `previous_text` carries the same continuity signal; the fixture lives in `scripts/fixtures/` because `tests/` is gitignored.

### 2026-10-20 — Live verification pass: #1, #2, #3 closed

The 2026-09-21 fixes (`d21ce3f`) had never been confirmed against a running server. After a restart:

- **#1** — `{"model":"minimax","voice":"nonsense_id_value"}` → `404 voice_not_found` "voice id not exist (MiniMax status 2054)". A bad voice is a typed 404, not a 200 with an empty body; the `502 empty_audio` peek stays as the general backstop.
- **#2** — `voice:"default"` on Kokoro → 200 with 18,144 bytes of MP3. The sentinel resolves to `af_heart`; an unknown Kokoro voice is a typed 404 listing the valid ids (same run as #5).
- **#3** — a real 2-chunk Gemini stitch (4900 chars, plan `[4768, 167]`) generated, aligned and trimmed with the overlap reserve in play, no `text too long`. The *failing* shape (a chunk filled within `overlap − 200` of the limit) was not reproduced against a live provider; the mechanism rests on `probe-chunk-overflow.js` (deterministic repro + the Ghost fixture whose chunk 2 was recorded at 5074 against a 4800 budget) and the planner assertion added with the fix.

All three closed with the evidence recorded on the issues. Free checks except one 4900-char Gemini render, spent deliberately to exercise the real path.

### 2026-10-20 — Stitch renders persisted before the client is answered (#4)

**Reported (2026-09-24):** two ElevenLabs stitch renders (~14K chars, 4 chunks, ~4m45s each) reached `done 100%` server-side while the client connection was already dead (undici `headersTimeout`). The audio was piped into a dead socket and discarded — ~8k credits, nothing recoverable. Stitch output existed only as `Buffer.concat` inside `generateChunkedBatch`; nothing ever touched disk.

**Shape chosen:** persist **and** auto-serve. Persist-only would have needed a second client call to recover a render — the case is a client that just died, so it cannot make one. Both behaviours come from the same artifact, so the extra is only a lookup.

**`server/render-cache.js`:**
- **Key** — sha256 over canonicalised `{engine, model, voice, speed, instructions, tuning extra_body, cleaned text}`. Transport flags (`mode`, `clean`, `markdown`, `cache`, deprecated aliases) are excluded: `clean` is already applied to the keyed text, so a pre-cleaned request and a `clean:true` request share an entry. Object keys are sorted, so parameter order cannot split the cache.
- **Order of operations:** in `relaySpeech`'s stitch branch the render is collected into one Buffer and persisted **before** `reply` hands any byte to the client — persistence is not contingent on the client surviving. `generateChunkedBatch` was already fully buffered, so this costs no latency; `stitch` is the only mode cached for exactly that reason.
- **Atomic write** — `.pcm` to a temp file then rename, sidecar last (it is what makes an entry discoverable). A concurrent lookup can never read a partial file.
- **Retention** — TTL (7 days) plus a byte cap (2 GiB), evicted least-recently-**used**: a hit touches mtime, so a render reused daily is not the one dropped. A single render larger than the cap is not stored. Config in `config.json` (`render_cache`) with `NSPEECH_RENDER_CACHE_*` overrides.
- **Corruption is treated as corruption** — a PCM whose length disagrees with its sidecar is dropped, not served.
- **`extra_body.cache: false`** opts a request out of both lookup and store; the response says which path it took: `X-Render-Cache: hit | miss | off`.

**Deliberate non-goal — in-flight dedupe:** two identical concurrent requests still render twice. Sharing one promise would couple two clients' lifetimes, and the abort signal belongs to the request that started the render.

**Admin:** `GET /v1/admin/cache` now returns `renders` alongside the voice cache.

**Verified:** `node scripts/probe-render-cache.js` — 26 checks, all pass: key stability under reordering, sensitivity to text/voice/speed/instructions/model/engine/tuning, transport flags excluded; byte-identical roundtrip; miss, TTL expiry (entry removed), truncation (entry dropped); cap holds with LRU eviction (touched entry survives, untouched one does not); oversized render refused; `collect()` lossless; status shape. Module import smoke confirms `relaySpeech` loads with `render_cache` read from `config.json` (2 GiB / 168 h).

**Verified live (2026-10-20, after restart):** a 4900-char Gemini stitch request persisted 10,636,752 bytes (`render persisted`, key `e0c1b6…`); the identical request 4.5s later logged `render cache hit` and returned in **0.78s instead of 89.9s**, MP3 byte-identical (SHA-256 match), no provider call. Section #3's overlap path was exercised on the same render (chunk plan `[4768, 167]`).

**Defect the live check found — `X-Render-Cache` never reached the client** (fixed in `3aaec81`). `pipePcmToClient` hijacks the reply and calls `rawResponse.writeHead(200, {...})` with its own header set, which discards anything set via `reply.header()`. The value now travels as `extraHeaders` — the same channel `X-Stream-Mode` uses — with `reply.header()` kept for the raw (wav/pcm) path that goes through `reply.send()`. General lesson: on the hijacked transcode path, `reply.header()` is decoration, not a header.

**Open:** confirming the header itself needs one more restart (the persistence behaviour is verified). ElevenLabs' premade voices still absent from the catalogue; in-flight dedupe deliberately not done.

### 2026-10-20 — Voice validated at the request, not at synthesis (#5)

**Reported (2026-09-30):** `voice: 'Kimi'` with `model: 'nspeech'` resolved to ElevenLabs and came back as the provider's own `404 "A voice with voice_id 'Kimi' was not found."` — after the caller had committed a text and a render slot. The consumer keeps a per-participant `voiceMapping` in nDB; projects created under one engine are re-rendered under another, so a stale name is invisible in stored data and materialises mid-batch.

**Two checks in `server/voice-validation.js`, deliberately unequal in strength** — a wrong check is a false rejection of a voice that works, so each one is only as strict as the evidence:

- **Structural (ElevenLabs):** ids are exactly 20 alphanumeric chars. Verified, not assumed — `scripts/probe-elevenlabs-voice-ids.js`: 70 ids across premade/professional/cloned/generated, 0 deviations. `'Kimi'` → 404 naming the shape. This is the reported case, caught with zero false positives.
- **Catalogue membership (Gemini + local engines):** only where nSpeech's own list *is* the authoritative set — Gemini's static 30, and local engines whose listing is a disk scan mirroring the worker's rules. Miss → one authoritative re-read (`voiceCache.invalidate`, never spawns a worker) → 404 naming the valid ids.
- **Deliberately NOT membership on ElevenLabs:** its adapter lists `voice_type=personal` only — 26 of the 49 ids the API returns. All 21 premade voices are absent, so membership would reject ids that synthesise fine. MiniMax/xAI/Fish stay on the adapter's existing 404 → `voice_not_found` mapping, because their id rules are unverified and their lists are account-scoped.
- **Bounded fail-open with a trace:** an empty catalogue proves nothing, so the request proceeds to the engine and logs a warning. `'default'`/omitted/empty stay the engine-default sentinel — #5 proposed *rejecting* omission, which would break the 2026-09-10 contract (a client that specifies nothing gets the admin's saved default).

**Status is 404 `voice_not_found`, not the 400 #5 proposed** — that is the documented contract since #1 ("a bad voice is always a 404, never a 500 or an empty 200") and the code the SDK's `VoiceNotFoundError` keys on.

**Ordering:** validation runs on the final voice (after defaults fill and preset resolution) and *before* text cleaning, so a bad voice also costs no LLM clean pass.

**Verified:** `node scripts/probe-voice-validation.js` — 15 checks, all pass: `'Kimi'`→404, `eleven_v3`-as-voice→404, real premade and cloned ids pass, Gemini `Puck` passes / `Nope` and `af_heart` 404 with the valid list, Kokoro `af_heart` passes / unknown 404, sentinel and omitted voices untouched, MiniMax and ElevenLabs membership skipped.

**Found while grounding it — ElevenLabs catalogue is incomplete (not fixed):** `listVoices()` requests `voice_type=personal`, which returns 26 voices (generated 17 + cloned 9) while the unfiltered `/v2/voices` returns 49 (adds 21 premade + 2 professional). So the dashboard and `GET /v1/voices` hide all premade voices today, and a client using one must know the id from elsewhere. Deliberately left alone: whether premade voices should appear in the list is a dashboard decision (noise vs completeness), and validation does not depend on it.

**Verified live (2026-10-20, after restart):** `voice:"Kimi"` on ElevenLabs → `404 voice_not_found` "expected a 20-character alphanumeric voice_id" (no provider call); `voice:"definitely_not_a_voice"` on Kokoro → 404 listing 60 ids; `voice:"Nope"` on Gemini → 404 listing 30; `voice:"nonsense_id_value"` on MiniMax → 404 from upstream 2054 as designed. #5 closed.

**Open:** if ElevenLabs' premade voices are wanted in the catalogue, that is a one-line listing change plus a `voice-cache` refresh — and it would make membership validation possible for ElevenLabs too.

### 2026-10-20 — Chunk gate made model-aware (#6)

**Reported (same day):** `model: eleven_v3`, `extra_body.mode: 'stitch'`, 8616 chars → sent to ElevenLabs as **one unchunked request** → `HTTP 400 text_too_long (8616 > 5000)`. The stitch planner would have split it; it was never engaged.

**Root cause:** `relaySpeech` gated with `chunking.shouldChunk(text, engine)`, and `shouldChunk` read the fixed `engine.maxChars` — on ElevenLabs that is **9600, the limit of the default model** (`eleven_v4_turbo`). The model-aware `getMaxChars(subModel)` (v3 → 4800) was consulted only *inside* the chunkers. Any text in `(getMaxChars(model), maxChars]` — v3: 4801–9600 — bypassed chunking and died at the provider after the fact. The #3 invariant ("an over-limit request must die in the planner") was undermined one step earlier: over-limit requests never reached the planner.

**Fixed — `maxCharsFor(engine, subModel)` in `server/chunking.js`:** one definition of the per-request limit, now called by the gate (`shouldChunk(text, engine, subModel)`) and by both chunkers. The decision to chunk can no longer disagree with the budget the plan is built against; `speech.js` passes `subModel` (the resolved provider model, or `extra_body.model`). Two-argument calls still resolve to the default model's limit, so non-model-aware engines and old call sites are unchanged.

**Verified:** `node scripts/probe-chunk-gate.js` — 17 checks, all pass: v3 limits 4800 / v4_turbo 9600; 8616 chars chunks on v3 and not on v4_turbo; 4800 not chunked, 4801 chunked; the 8616-char case plans 2 chunks (4657 + 4118), every request within the gate limit; MiniMax 9800/9801 unchanged; unlimited engine never chunks; legacy two-arg call still uses 9600. `scripts/probe-chunk-overflow.js` still ALL PASS.

**Docs:** `API_REFERENCE.md` chunking section states the gate and planner share the model-aware limit; `nSpeech_Spec.md` §4.5 flow corrected to the real functions (`maxCharsFor`/`shouldChunk`/`generateChunkedBatch`/`generateChunkedStream` — it still named the long-gone `generateChunked()` and called streaming chunking a "future extension").

**Verified live (2026-10-20, after restart):** 5200-char German text on `eleven_v3` + `mode:'stitch'` logged `{"totalChars":5200,"maxChars":4800,"chunkCount":2,"chunkSizes":[4723,531]}` — the gate used the model-aware 4800 (not the 9600 default), and both planned requests are under the provider's 5000 limit, so the `text_too_long` failure mode is structurally gone. The request used a deliberately non-existent voice so no audio was billed; reaching the provider as chunk 1 is the proof the chunk was dispatched. #6 closed.

**Open:** `nSpeech_Spec.md` §4.5 still describes chunking as batch-only and `auto_chunk` as the client control — stale from 2026-08-15, left for the next documentation pass.

### 2026-09-30 — ElevenLabs v4 generation added (`eleven_v4`, `eleven_v4_turbo`)

**Verified from the provider, not the docs page alone:** `GET /v1/models` lists `eleven_v4` and `eleven_v4_turbo` (85 languages, 10K char limit each) plus `eleven_v3_conversational`. A synthesis probe (`scripts/probe-elevenlabs-v4.js`, statuses only) established the actual parameter surface — which differs from v3 in ways that would have broken requests:

- **`optimize_streaming_latency` 400s on v4** (and v3_conversational) — our adapter appended it to every non-v3 model, so every v4 request would have died. Gating changed from "not v3" to "v2-family only" (`includes('_v2')`).
- **v4 has no speed/style control** — official v4 page: "Style and Speed sliders are not available in Eleven v4"; only Stability and Similarity exist. The API still *accepts* the fields (speed 0.5–2.0 all 200) — a silent no-op, the same class as the 2026-09-10 "speed did nothing" bug. Adapter omits both for v4 and warns when a caller explicitly set one.
- **v4 accepts `previous_text`/`next_text`** (probe OK) and `language_code: de` — continuity chunking works. v3_conversational rejects both continuity and latency fields (probed), consistent with it staying unexposed.
- Char limits in `getMaxChars`: v4 = 10000 (→ 9600 after the 4% margin).

**Registry:** both models exposed. **Default flipped to `eleven_v4_turbo` same day:** user ear test found v4 and v4_turbo indistinguishable (turbo's real difference is latency, irrelevant for batch narration), and `model_rates.character_cost_multiplier` shows turbo at 0.5 credits/char vs v4's and v3's 1.0 — same audio, half price. Adapter fallbacks updated to match (`maxChars` getter 4800→9600, `getMaxChars` unknown-model fallback, `model ||` fallback). Dashboard picks the default up automatically via `nspeechLoadModels` (no changes needed).

**Docs:** `docs/providers/elevenlabs.md` models/limits tables gained v4 rows + a Cost/char column with the pricing rule (flagships 1.0, latency variants 0.5), the speed section documents the v4 no-control fact with source, and the default-model note explains the turbo choice. `API_REFERENCE.md` and `nSpeech_Spec.md` §engine table updated.

**Open:** v4_turbo vs v3 was never A/B'd by ear — the flip was driven by the v4≈v4_turbo result + pricing. If v3 delivery is missed on a narration voice, pin `eleven_v3` explicitly per request. v4 cross-language behavior is a deliberate change (target-language accent, not reference accent) — matters for German narration with EN reference voices.

### 2026-09-24 — Normalized `extra_body.language` across all engines (German number-reading fix)

**Reported:** MiniMax German renders pronounced numbers in English. Root cause was ours, not the provider's: the MiniMax dashboard page hardcoded `language: 'en'` into every request (ElevenLabs' page had the same hardcode), and the adapter forwarded the value verbatim as `language_boost` — which MiniMax doesn't even accept in code form.

**Contract (`server/cloud/language.js`, new):** `extra_body.language` is an ISO-639-1 code (`"de"`, `"en"`), BCP-47 for xAI (`"pt-BR"`), or `"auto"`; omitted = engine default. Each adapter converts to its provider's native field, and an unsupported value **fails with 400** — never silently ignored. `language_boost` values verified against the official MiniMax T2A HTTP reference (capitalized names: `German`, `English`, ..., 40 entries + `auto`, default `null`; speech-01/02 lack Persian/Filipino/Tamil). ElevenLabs v3's 74-language list verified the same way.

**Per-engine:**

- **MiniMax** — `toLanguageBoost` maps ISO → official name; unknown codes throw locally instead of surfacing as base_resp 2013 after the round-trip.
- **ElevenLabs** — `language_code` passthrough; `"auto"` now omits the field (would have been sent as the literal string `"auto"` before).
- **xAI** — shape-validated BCP-47 passthrough (case preserved — `pt-BR` stays `pt-BR`). Behavior unchanged, now validated.
- **Gemini** — removed the fabricated `generation_config.speech_config[0].language` (no such field in Google's API; Gemini auto-detects). Requests with `language` are a documented no-op and now log a warning instead of being absorbed silently.
- **F5-TTS — real bug found:** the adapter read `kwargs["extra_body"]`, but the worker flattens `extra_body` into top-level generate kwargs (`worker_routes.py`), so **explicit language was silently ignored through the server** — only in-process smoke scripts ever worked; every server request ran the detector. Now reads the flattened `language` (extra_body dict kept for in-process callers), `auto`/unset detects, and unknown codes raise — previously an unknown code silently loaded a *second* base checkpoint (~1.4GB VRAM) and rendered English phonetics.
- **Chatterbox mtl** — `LANGUAGE_MAP.get(lang, "en")` silently rendered English delivery for unsupported codes; now raises with the supported list. turbo/eng still ignore `language` (documented: English-only).
- **Fish / Kokoro** — no language field (voice id carries the language on Kokoro); documented no-ops.

**Dashboard:** Language selectors on the MiniMax (official boost enum, ISO values), ElevenLabs, and F5 (auto/en/de) pages; Auto omits the field. xAI already had one. MiniMax/ElevenLabs pages lost the hardcoded `'en'` — **the actual German bug**.

**Verification (offline — server not restarted):** `scripts/probe-language.js` (25 cases: normalization, MiniMax mapping, error shapes) — all pass; `scripts/probe-language.py` under the f5tts and chatterbox venvs (13 + 11 cases incl. the previously-broken worker-kwarg path) — all pass; `node --check` clean on all touched JS; `py_compile` clean.

**Docs:** `docs/providers/minimax.md` gained a "Language boost" section (official enum + source + nSpeech mapping); the `language_boost` row no longer claims "language code or auto" (false). `API_REFERENCE.md` `language` rows rewritten (field contract + per-engine matrix; Gemini/xAI columns were wrong). `f5tts.md` and `chatterbox.md` note the new validation behavior.

### 2026-09-20 — Three voice/limit bugs fixed: overlap budget, Kokoro 500, empty-audio 200

**#3 — the stitch overlap was never budgeted.** `buildChunkRequests` prepended the previous chunk's trailing paragraph *on top of* a chunk already filled to the full `maxChars`, so an emitted request could exceed the engine limit. Production: 23,440 chars → sizes `[9575, 10061, 4361]`, chunk 2 **261 over** → MiniMax 2013 "text too long" (400), **after** chunk 1 had already rendered. Each retry re-rendered that prefix — ~36s of HD audio, real quota, three times.

**"Nothing changed in nSpeech" — correct, and that was the point.** `server/chunking.js` was last touched 2026-08-15 (the commit that *added* the overlap); `maxChars` (MiniMax 9800) came in with it. The defect shipped with the feature. Two things hid it: **(a)** only `mode:'stitch'` has an overlap — `generateChunkedStream` passes `overlapParagraphs: 0`, so default-mode long-form never engages it; **(b)** `9800` is the 10000 API limit *minus a 200-char margin*, absorbing overflows under 200. Failure needs `overlap > 200` **and** the chunk to have filled within `overlap − 200` of the limit — narrow, hence 1 unlucky plan in 10 (nPM's log sweep: 09-11 chunk 2 at 9381 with 419 headroom, 09-13 at 8914, 09-20 at 10061).

**Fixed:** `overlapTextFor()` is now the single definition of the overlap (budgeter and emitter call it, so the reserve cannot drift from the emitted text); `splitIntoChunks(text, maxChars, {overlapParagraphs})` reserves the exact length — exactly computable, since chunk *i*'s overlap comes from the already-closed chunk *i−1* — and re-splits a segment that no longer fits the reduced budget; `buildChunkRequests` asserts `text.length <= maxChars` so an over-limit request dies **in the planner**, not at the engine after the prefix chunks are paid for. Degenerate case: a previous chunk that is one unbroken paragraph — reserve exceeds the budget and the planner throws loudly.

**#2 — Kokoro crashed on `voice:'default'` with an unhandled ASGI 500.** Root cause was a silent fallback in `kokoro.py`: `generate()` caught `FileNotFoundError` from `load_voice` and *invented* an entry (`active_voices[voice_name] = voice_name`), then called `pipeline.get_voice_style('default')` two lines later and raised **inside the streaming generator** — after headers, so the client got a bare 500 (and `worker_routes`' typed-404 path never ran, because the route deliberately skips voice validation for the `default` sentinel). Fixed at both ends: Kokoro resolves the sentinel to its real default (`DEFAULT_VOICE = "af_heart"`) and the fabrication is gone — a missing voice now raises `FileNotFoundError`, the same type every other adapter raises. `worker_routes` maps a `FileNotFoundError` from the first-chunk peek to the typed `404 voice_not_found`, so **no engine can turn a bad voice into a 500**. Also: `WorkerError` now carries the worker's own error `code` through the relay instead of flattening every worker failure to `worker_error`.

**#1 — a 200 with a 0-byte body read as success.** An unknown voice id returned `200` and no audio; the client only noticed by measuring the payload and had to add its own guard. `relaySpeech` now peeks for the first non-empty chunk **before** committing the response and answers `502 empty_audio` if the engine produced nothing. The peek is deliberately in-place (`read()` + `unshift()`) rather than a `Readable.from()` wrapper: measured, a wrapper does **not** forward `destroy()` into a delegated async iterator, so a disconnect would have left the engine generating. Returning the same stream keeps cancellation native.

**Verification** — three probes, all runnable and passing:
- `scripts/probe-chunk-overflow.js` — deterministic repro (chunk filled to exactly the limit + long trailing paragraph), a random-article sweep, and the **real** `tests/stitch-ghost/` fixture (chunk 2 recorded at 5074 against a 4800 budget — a second recorded instance of the bug) rebuilt, re-planned, and checked for zero byte loss.
- `scripts/probe-kokoro-voice.py` — runs under `venv/kokoro/env/Scripts/python.exe` against a fake pipeline: `default` → `af_heart`, unknown voice → `FileNotFoundError`, nothing fabricated into `active_voices`, built-ins unaffected.
- `scripts/probe-empty-audio.js` — lossless/duplicate-free replay, `null` for genuinely silent streams, error and cancellation transparency.

**Honest note on frequency:** the synthetic sweep reported a much higher overflow rate than production does (72.5% of synthetic 23.4K articles vs 1 of 10 real plans). The synthetic paragraph lengths (150–850 chars) leave smaller gaps than the real corpus, so the sweep is a stress model, not a rate. Real trigger: boundary luck.

**Open:** the degenerate single-paragraph-chunk case (reserve exceeds the budget) fails loud rather than degrading — a bounded overlap (the overlap only needs enough words to warm the engine and locate the boundary) would remove the case entirely if it ever occurs.

### 2026-09-10 — nui_wc2 submodule updated (drift caught mid-session)

`lib/nui_wc2` moved `16d1bc1` → `9ceab81` — 17 commits, a clean fast-forward, with the submodule sitting on `main` matching `origin/main`. It surfaced only as a ` M` gitlink in `git status` while the submodule's own tree was clean: the pin had moved without a single file changing, which is exactly the kind of drift that goes unnoticed until the dashboard renders differently. Recorded as its **own** commit rather than folded into the session's feature work.

Two of the commits matter to this project directly:

- `fix(nui-select): support direct DOM population` — the dashboard's model and voice selectors fall back to `editorSel.innerHTML = ...` when the component has no `setItems`. That path is now supported upstream.
- a `nui-media-player` fix declaring state **before** the `ResizeObserver` / `readyState` reads — `nui-media-player` is what the generate widget plays through.

Prompted the new `### Submodules — keep them current` section under Development Maxims: check `git submodule status` at session start, surface drift and ask before updating, never edit inside a stale checkout, and never fold a gitlink bump into an unrelated commit.

### 2026-09-10 — "Save as Default" never applied: engine-scoped stores were keyed by the raw model string

**Reported:** dashboard "Save as Default" doesn't persist; after a restart the engine reverts to hardwired settings.

**Root cause:** the speech relay looked up generation defaults with `const defKey = body.model || manager.currentEngine`, i.e. by the **raw `model` string**. The dashboard saves under the *engine name* (`f5tts`, `minimax`), but a client may send `"nspeech"` (the documented value for the current local engine), a cloud model slug (`"minimax_speech_2_8_hd"`), or a legacy alias. None of those equal a stored key, so `defaults.get()` returned null and the entry was silently ignored — the engine fell back to its own hardwired adapter defaults, which looks exactly like "the setting didn't persist".

Proven live: `model: "minimax"` logged `defaults applied {engine: minimax}`, while `model: "minimax_speech_2_8_hd"` logged nothing at all for the same saved entry. `"nspeech"` was the same failure one level down — it is never a stored key.

**Fix — `engineNameFor(model)` in `server/engine/manager.js`:** one normalizer mapping a model string to its canonical engine name (`nspeech`/null → current engine; cloud slug or alias → provider prefix; local name → itself; unknown passes through so it matches nothing). Used for **both** the defaults lookup and preset resolution — presets had the identical bug, so a preset saved for `f5tts` was invisible to a client asking via `"nspeech"`.

**Second bug in the same merge:** `voice: "default"` is the documented "engine default" sentinel, but the default-fill guard only fired on `body.voice == null`. The dashboard always sends the sentinel when nothing is selected, so a saved **voice** default could never take effect from the dashboard. `'default'` is now treated as unset.

**Third bug, found while testing:** MiniMax passed the `'default'` sentinel straight through as a `voice_id`, returning status `2042` "you don't have access to this voice_id" → reported as a 502. Fish already omitted `reference_id` for the same input. MiniMax now falls back to a real system voice, and `2042` is mapped to `404 voice_not_found` alongside `2054` (both observed, neither documented).

**Fourth bug — the SDK defeated the whole feature.** `NSpeechClient.speech()` sent `speed: speed ?? 1.0`, so a client that *"didn't specify options"* still sent an explicit `1.0`. The relay's fill-only-unset contract then correctly refused to override it — meaning a dialled-in `speed` could never reach **any** SDK client. The SDK now sends only what the caller actually passed; `speed` is omitted when unset and falls through to the saved per-engine default, then the engine's own. `voice: "default"` is still sent (it is the documented sentinel, and the relay now treats it as unset).

**Intent (confirmed by the user):** the dashboard is the **admin** surface, API clients are the **consumers**. The whole point of a dial-in is that a client can call the API *without* specifying an option and get the admin's value. Two rules follow, and both were being broken: don't send defaulted values, and treat `voice: "default"` as unset. `API_REFERENCE.md` now states this explicitly, and `speed`'s documented default is "engine default" rather than a hardcoded `1.0`.

**Verified:** `engineNameFor` maps `undefined`/`null`/`nspeech` → current engine, every cloud slug, alias and bare prefix → its provider, local names → themselves, unknown strings unchanged. Syntax clean; live confirmation needs a restart.

**Not changed — deliberate:** the dashboard restores its controls from `localStorage` only; it never reads `/v1/defaults/<engine>`. That is correct for an admin surface — the admin is looking at the sliders they are about to send. A fresh browser profile shows the pages' HTML defaults until the page is re-opened and re-saved.

### 2026-09-10 — Cloud provider audit: error mapping, fabricated model catalogs, speed ranges

**Trigger:** "xAI doesn't work." It did — our error handling was hiding the reason.

**Root cause:** xAI enforces `speed` 0.7–1.5 and returns HTTP 400 outside it. nSpeech's API accepts 0.25–4.0, passed it straight through, and the adapter threw a plain `Error` — which every route's `sendError()` turns into `503 engine_error` / `code: unknown`. A bad speed value was indistinguishable from an outage.

**That was systemic.** All five adapters threw plain errors, so *every* upstream 4xx (400 bad params, 401 auth, 402 no credit, 404 unknown voice, 429 rate limit) became `503 unknown`. The SDK's `RateLimitError` and `VoiceNotFoundError` were unreachable for cloud engines because nSpeech never returned those statuses. Fixed with **`server/cloud/errors.js`** — `upstreamError(status, body, what, notFoundCode)` → `WorkerError` (the shared type `sendError()` already honours: `status` + `toJSON()`). Applied at ~15 sites. `notFoundCode` exists because a blind 404 → `voice_not_found` mislabels a *model* 404 (Gemini).

**Speed ranges** moved to **`server/cloud/params.js`** — `clampNumber(value, {name, min, max, provider, fallback})`, one uniform warning. xAI 0.7–1.5, ElevenLabs 0.7–1.2, MiniMax 0.5–2.0, Fish 0.5–2.0. All four verified live against the providers.

- **ElevenLabs' speed did nothing at all** — the adapter destructured `speed` and never sent it. Now sent as `voice_settings.speed`. Range verified: `eleven_flash_v2_5` accepts 0.7 and 1.2, rejects 1.21 (`invalid_voice_settings`); `eleven_v3` accepts 0.5–2.0 but is clamped to the same window so models behave alike.

**Fabricated model catalogs** (checked against the providers' own model endpoints, not the docs):

- **xAI has no `model` parameter at all** — the complete request body is `text`, `voice_id`, `language`, `output_format`, `speed`, `optimize_streaming_latency`, `text_normalization`, `with_timestamps`, `replace`. We advertised `xai_grok_tts_1` + `xai_grok_tts_1_hd` and the adapter never sent one, so the dashboard selector was inert. Collapsed to a single `xai` entry; old slugs kept as aliases. xAI also has **28 built-in voices now, not the 5 documented**.
- **`gemini_3_1_flash_tts` does not exist** — Google answers `404 Model 'gemini-3.1-flash-tts' not found` (verified). Removed; aliased to the preview model. Gemini 404s during synthesis now report `model_not_found`.
- **MiniMax** exposes 4 of its 8 real models (the current 2.8/2.6 series); legacy `speech-02-*`/`speech-01-*` still work unadvertised. Its catalogue was honest.
- **ElevenLabs**: `eleven_flash_v2` is real and was *missing* from the registry even though their docs name it as the replacement for the deprecated `eleven_turbo_v2`; added. `elevenlabs.md` had invented ids `eleven_v2_flash`/`eleven_v2_5_flash` — corrected. `eleven_turbo_v2`/`_v2_5` kept but labelled deprecated.
- **Fish** is honest — all four models resolve; the three paid ones return `402 Insufficient credit`, which now surfaces with the real reason.

**MiniMax's hidden errors:** MiniMax reports failure inside an **HTTP 200 body** via `base_resp.status_code`, and a rejected *streaming* request comes back as plain JSON (`application/json`), **not SSE** — so the error never arrived as a `data:` line. The adapter logged the reason at INFO and threw a generic "produced no audio" → `503 unknown`. Now: content-type check + a `base_resp` mapping table. `2054 voice id not exist` is undocumented — found live → `404 voice_not_found`.

**Verified live after restart:** xAI speed 2.0/0.5 → 200; xAI bad voice → 404 `voice_not_found`; xAI legacy `_hd` slug still resolves; MiniMax bad voice (stream *and* batch) → 404 `voice_not_found` with "voice id not exist"; MiniMax speed 3.5 → clamped; ElevenLabs speed 2.0 → clamped, 200; Kokoro 60 voices / 54 builtins; cloud caches all populated.

**Docs updated:** `xai.md`, `minimax.md`, `elevenlabs.md`, `gemini.md`, and the `speed` row in `API_REFERENCE.md`.

**Docs added/removed:** `docs/providers/dots.md` deleted (engine removed 2026-08-29). `docs/providers/fish.md` and `docs/providers/f5tts.md` written fresh — the F5 doc centres on the **two-checkpoint bilingual design** (EN `F5TTS_v1_Base` + DE `aihpi/F5-TTS-German`, explicit `extra_body.language` override, weighted `detect_language` fallback, per-language `cfg_strength` 2.5 EN / 1.5 DE, both checkpoints resident). Dangling `dots` examples also removed from `API_REFERENCE.md` §3 and the `admin.js` docstring, and the F5 adapter's docstring corrected (nfe_step default 64 not 32, speed 0.9 not 1.0, cfg_strength per-language not a flat 2.5).

**Process change — new `## Documentation Rules` section.** The two new docs were first drafted from our own adapter code and this log, with source links that were never actually opened. That is the wrong basis, so the rule is now written down: provider docs must be grounded in the provider's own docs or endpoints (live API wins on disagreement), **our code is not evidence of provider behaviour**, and no model/voice/param/status code may be documented without having been seen in the provider's own output. Uncertainty does not belong in a provider doc — it belongs here as an open item.

**Re-verified against official sources, then corrected:** `fish.md` — documented `latency` values are `balanced`/`normal` (the `low` in our adapter comment is not in Fish's docs); Fish's own default model is `s2.1-pro` when the header is omitted, while nSpeech sends `s2.1-pro-free`; added output formats + `mp3_bitrate` and `max_new_tokens`. `f5tts.md` — upstream is **MIT code but CC-BY-NC weights**, and that applies to the base checkpoints too, not only the German fine-tune; architecture is DiT with ConvNeXt V2; the German card is by HPI, trained on Common Voice + Emilia_DE, publishing both vocos and bigvgan variants.

**Still open:** `install.py` and `requirements/dots.txt` still list the retired `dots` engine; `docs/AUDIO_API_PLAN.md` and `documentation/nSpeech_Spec.md` still describe it as current (the spec also calls Chatterbox Turbo the primary GPU engine — F5 is).

### 2026-09-10 — Server-side engine-data cache + model-selection doc fixes

**Focus:** Client voice listings were the last thing that could stall on a worker spawn. Engines and models were already free; voices were not.

**Finding:** `/v1/models` and `/v1/admin/engines` are registry-derived — no network, no worker, no I/O beyond a `venv` existence check (`adapter.health()` is a local API-key check). There is nothing to cache there, and caching them would only introduce stale `default`/`is_loaded`/`is_current` fields. The whole job was voices.

**`server/voice-cache.js` (new)** — one snapshot per engine, in memory + persisted to `.cache/voice-cache.json`:
- **Local engines** — cloned/blended voices are scanned straight off the engine's voice directory, mirroring the worker's rules (`chatterbox*` requires a `.pt` beside the wav; `f5tts`/`f5tts-german` require a `.f5tts.txt` sidecar; `__preview__` excluded). No worker, no VRAM. The scan rules are declarative now — `registry.json` gained `voice_scan.sidecar`.
- **Native catalogs** — only Kokoro actually has one (54 built-ins); `f5tts`/`chatterbox-turbo`/`vibevoice` all return `[]` from `list_voices()`. The catalog is captured from the last authoritative worker answer and persisted, so it survives restarts even before the worker is up.
- **Cloud** — adapter catalog fetched and cached (15-min TTL; the adapter's 5-min cache sits underneath).
- **Warm-up** — `warm()` at startup: load disk snapshot → rebuild every local engine from disk (instant availability) → *then*, in the background, refresh cloud and warm `gpu:false` engines (Kokoro) so its built-ins land without a dashboard visit. GPU engines are never spawned to answer a listing.
- **Reads never call an engine** — the design goal is that a client waits only for generation. A stale snapshot is returned as-is and revalidated in the background (stale-while-revalidate). With a persisted catalog in hand, even a Kokoro request during boot is served immediately rather than awaiting the in-flight warm.
- **Deadlock trap (hit, then fixed)** — the resident warm must read the worker *directly*. Routing it through `refresh()` re-enters `_fetchVoices`, which awaits the pending resident-warm promise when no catalog is cached yet: the promise awaits itself, never settles, and Kokoro's built-ins are silently never captured. Symptom to recognise: `/v1/admin/cache` shows `builtins: 0` for Kokoro and the log has no `resident engine warmed` entry. Verified fixed by probing the warm path directly — Kokoro lands 60 voices / 54 built-ins.
- Mutations (clone/delete/mix/preset) re-derive the affected engine *synchronously* before responding — a stale-while-revalidate read straight after a write would be a read-your-own-write failure. A successful engine switch refreshes the now-loaded engine in the background.

**Routes/SDK:** `GET /v1/admin/cache` (state), `POST /v1/admin/cache/refresh` (rebuild). SDK adds `getCacheStatus()` / `refreshCache()`; the dashboard **Refresh** button now rebuilds the *server* cache too — a client-side clear alone just re-read the same snapshot.

**Docs:** `API_REFERENCE.md` gains a "Voice cache" section + the two routes.

**Model-selection doc fixes (drift audit):** `API_REFERENCE.md` claimed local engine names are "rejected" as `model` and that kokoro/chatterbox/dots are "NOT exposed as model names" — both false. `manager.getEngine()` accepts any registered local name, and `/v1/models` explicitly lists resident CPU engines. Corrected to: `model` accepts local names; `/v1/models` advertises only what needs no switch. The local-engine table still listed **dots.tts** (removed 2026-08-29) and a three-model Chatterbox (eng/mtl retired) — replaced with Kokoro / F5-TTS (bilingual) / Chatterbox Turbo / VibeVoice. The `extra_body` matrix's `inference_steps` / `guidance_scale` / `seed` rows were still "dots only" — now the real f5tts fields (`nfe_step`, `cfg_strength`, `sway_sampling_coef`, `seed`). `SDK_REFERENCE.md` was already correct and only gained the cache helpers + a GPU-engine caveat.

**Incidental:** `server/presets.js` `_read()` swallows a corrupt presets JSON with `catch { return [] }` — a fail-silent path that hides a damaged preset store (logged separately).

**Open:** first-ever boot has a few seconds where Kokoro's built-ins are absent (worker still booting); harmless after the snapshot exists. `nSpeech_Spec.md` §§3, 11, 25 still list dots/Chatterbox-Turbo-as-primary — stale from the engine cleanup, not touched here.

### 2026-09-08 — Cloud models exposed to clients + dashboard model selectors

**Focus:** Report each cloud provider's available models to clients and make the dashboard select among them, instead of hard-coding provider defaults.

- **Cloud registry (`server/cloud/registry.js`)** is now the single source of truth for available models. Each provider registers `models: [{ id, provider, label, default }]` plus legacy `aliases` (extra accepted model ids → canonical id). `resolveCloud` matches exact ids and aliases (dropped the fragile underscore→hyphen `normalizeSubModel`); a bare engine prefix still aliases to the provider's default. `listCloudEngines()` returns `{ name, type, models, defaultModel, health }`.
- **Fixed ElevenLabs bug:** `eleven_v3` (the adapter's default) was not addressable via `resolveCloud` (it doesn't start with `elevenlabs_`) — the dashboard's default `eleven_v3` would 404. Now `eleven_v3` is a canonical model; `elevenlabs_turbo_v2_5` etc. are legacy aliases.
- **`GET /v1/models`** enriches cloud entries with `engine`, `provider_model`, `label`, `default` (and local entries get `engine`/`default`). **`GET /v1/admin/engines`** cloud entries now carry `models` (objects) + `defaultModel`.
- **SDK** adds `listEngineModels(engine)` — filters `/v1/models` by engine for a clean model-selector feed.
- **Dashboard** adds `window.nspeechLoadModels(selectEl, engine)` (in `dashboard.js`) — fetches an engine's models and fills the `<select>`, pre-selecting the provider default unless a saved model was restored. All 5 cloud generate pages (minimax, elevenlabs, gemini, xai, fish) now use it, replacing hard-coded option lists; `buildParams` sends the public model slug as `model`.
- **Client caching + refresh:** model list is cached (in-memory + localStorage, 15-min TTL) so navigating between pages is instant; a stale cache missing the new `engine` field is discarded. Voice lists now use the SDK's in-memory `VoiceCache` (removed the `forceRefresh` flag from all 10 generate pages — they were re-fetching from the provider on every page load). `warmUpCaches()` runs on dashboard start: pre-fetches the model list + all cloud engines' voice lists in the background (cloud adapters run in Node, no worker spawn; local engine voices remain lazy — listing them is what starts that worker). A **Refresh** button in the dashboard header (`data-action="refresh-data"` → `nspeechRefreshData()`) clears both caches and reloads to re-fetch.
- Docs updated (`documentation/API_REFERENCE.md`): model field points to `/v1/models`; `/v1/models` and `/v1/admin/engines` sections document the new metadata, `model`-selection semantics (bare prefix / slug / legacy alias), and the SDK helpers. `documentation/nSpeech_Spec.md` §4.4 rewritten for the new explicit model catalog + aliases. Added `documentation/SDK_REFERENCE.md` — standalone reference for `NSpeechClient`, `SpeechPlayer`, `EventStream`, text cleaning, and model discovery/selection.

### 2026-09-01 — F5 language misdetection fixed (English → German model)

- **Bug:** one umlaut in an English text (loanword/name like "Übermensch") short-circuited `detect_language` to `de` — English prose quoting German philosophy rendered through the German checkpoint. Reproduced with the real function; typical chat-app texts hit it.
- **Fix:** weighted scoring, no short-circuit — umlaut/ß +2 per occurrence, unambiguous German function word +1, EN function word +1, ties → EN. `"Time to die."` homograph case fixed as a side effect (was `de`).
- **defaults.json:** removed the language-dependent `cfg_strength: 1.5` pin (dialed in for Simon_DE); it globally overrode the adapter's per-language cfg (DE 1.5 / EN 2.5) via the relay's fill-only-unset merge. Language-neutral knobs (`nfe_step`, `sway_sampling_coef`) kept.
- Verified: EN plain, EN + umlaut loanword, EN + German quotes → en; log's real German fixture, umlaut-free German → de.
- Note for future: per-engine server defaults must stay **language-neutral** for bilingual engines — the adapter owns per-language tuning when the field is unset.

### 2026-08-29 — Engine cleanup: dots, Audio8, IndexTTS2, Chatterbox eng/mtl retired

**Focus:** Shed engines made redundant by F5. Findings preserved in **[docs/ENGINE_TRIALS.md](docs/ENGINE_TRIALS.md)** — verdicts, root causes, and the cross-cutting trial-decision patterns (prosody-source test, ≥5× RT bar, cfg-before-vocoder).

- **Removed:** `dots` (VRAM + variable quality, abandoned since 07-15), `audio8`/`audio8-hd` (1.6-1.9× RT, kernel-launch-bound dual-AR — kept for Linux mamba retest in theory, archived), `chatterbox-eng`/`chatterbox-mtl` (didn't deliver vs turbo), IndexTTS2 smoke script (never integrated).
- **Kept:** `chatterbox-turbo` (stable EN alternative to F5), kokoro, f5tts (bilingual), f5tts-german, vibevoice, all cloud.
- Files: adapters → `_Archive/`, dashboard pages → `_Archive/pages_retired/`, registry/tts.py/app.js/.env cleaned. **Bug found & fixed during cleanup:** `f5tts-german` was missing from the worker's transcript-sidecar map (would list bare wavs as voices).
- Venvs deleted same day (~19GB reclaimed): `venv/dots` (10.1GB), `venv/audio8` (8.7GB). `venv/chatterbox` kept — turbo uses it. Reinstall via `install.py` if ever needed.

### 2026-08-29 — F5-TTS bilingual: German fine-tune integrated, auto language routing

**Focus:** Local German quality. Base F5 on German = "sudo German" (English pronunciation forced, gibberish-adjacent) — abandoned for DE. Fish S2 German solid but monotone (cloud fallback only).

- **Checkpoint**: `aihpi/F5-TTS-German` (HPI, CC-BY-NC-4.0) `model_420000.safetensors` at `venv/f5tts/models/F5-TTS-German/`. User verdict with German ref voice (Melon_DE): "quite good" — prime local German engine. Metallic sheen = **cfg over-guidance, not the vocoder** — cfg 1.5 (vs EN's 2.5) eliminates it; adapter defaults cfg per language. bigvgan detour unnecessary (machinery kept, registry on vocos).
- **Bilingual `f5tts` engine**: two lazy-loaded resident checkpoints — EN `F5TTS_v1_Base`, DE German-420k. Per-request routing: `extra_body.language: 'de'|'en'` explicit, else zero-dep heuristic (`detect_language`: default EN — umlauts/ß weigh +2 each but are not decisive (loanwords like "Übermensch" in English text must not flip the render); unambiguous German function words +1, EN function words +1, ties → EN). Both resident ~1.4GB allocated — well within the 4-6GB budget.
- **Mechanism**: registry `env` overrides (new in worker.js — spreads `entry.env` into worker env, resolves `*_CKPT/*_FILE/*_PATH` against project root). `NSPEECH_F5_CKPT_DE` on `f5tts`; explicit `f5tts-german` engine pins the German checkpoint only.
- Voices shared across both (sidecar suffix fixed `.f5tts.txt`). Dashboard pages `web/pages/f5tts-german/` (manual override engine).
- Smoke: DE 6.7s/6.8s + EN 5.9s/3.7s in one process, both models resident (`scripts/smoke-f5-bilingual.py`).
- **Metallic sheen SOLVED: cfg over-guidance, not the vocoder.** cfg 1.5 (vs EN's 2.5) eliminates it — adapter now defaults cfg per language (DE 1.5, EN 2.5; explicit extra_body.cfg_strength still wins). bigvgan detour was unnecessary (machinery kept: `NSPEECH_F5_MODEL_DE`, `_ensure_bigvgan_config`, `third_party/BigVGAN` clone — rerun `scripts/patch-bigvgan.py` after venv reinstall; registry reverted to vocos 420k). Peak-limiter (>0.95) kept in adapter — bigvgan runs hotter and hard-clipped without it.
- **Bilingual preload:** `F5TtsAdapter.preload()` warms en+de at worker start (~9s, both resident) — language-switch penalty gone. `worker_routes.py` prefers `adapter.preload()` over the `.model` touch.
- **Server-side generation defaults** (2026-08-29): `PUT/GET/DELETE /v1/defaults/:engine` → `defaults.json` (voice/speed/extra_body per engine). Relay merges into `/v1/audio/speech` (fill-only-unset, explicit wins, before preset resolution). Dashboard **Save as Default** persists localStorage AND server (widget `nspeech-save-defaults` event → buildParams → PUT; needs text in the box); **Reset** clears both.
- Dashboard: cleaned-preview testing aid removed from f5tts/f5tts-german/audio8/audio8-hd pages; per-engine settings persistence on ALL generate pages (16 engines).
- E2E verified live: DE+EN through f5tts (auto-routing), Fish cloud 200. GOTCHA: Fish voice `'default'` must NOT be sent as reference_id (400 "Reference not found") — omit the field.
- Open: long-form German article E2E via server; older bigvgan ckpts (430k/550k) if vocos cfg 1.5 ever disappoints; `logs/german-melon-de-bigvgan-libinfer.wav` discrimates checkpoint-vs-pipeline if metallic returns.

### 2026-08-28 — Fish Audio S2 cloud engine integrated

**Focus:** Evaluate Fish Audio S2 as F5-TTS rival. Cloud API first (`FISH_AUDIO_API_KEY` in .env, free tier `s2.1-pro-free`).

- Adapter `server/cloud/fish.js` — JSON to `POST /v1/tts` (no msgpack needed with `reference_id`), model via header, `format: pcm, sample_rate: 24000` = s16le 24kHz mono (exact PCM contract match). Streaming pipes the chunked response.
- Registry: `fish`, `fish_s2_1_pro_free` (default), `fish_s2_1_pro`, `fish_s2_pro`, `fish_s1`. Dashboard pages `web/pages/fish/`. Voice clone via `POST /model` multipart (train_mode=fast, `texts` transcript sharpens pronunciation); preview clones throwaway + deletes.
- Live smoke: **2.5–2.8× real-time, TTFB ~750-850ms** on free tier (render, not playback rate — cloud latency fine for chunked narration).
- **Quality verdict (2026-08-29): PARKED as evaluation, kept as cloud fallback.** With a cloned reference voice: lower error rate than F5 but noticeably monotone — delivery not drawn from the reference register (same class as Audio8/VibeVoice). Untested: `[bracket]` style tags in German, temperature >0.7 (impractical for long-form: per-chunk tagging). F5 stays primary GPU engine.
- Local S2 research option noted: open weights `fishaudio/s2-pro` (Fish Research License, non-commercial), s2.cpp GGUF q6_k/q8_0 fit BADKID's ~11GB free VRAM. Speed on 4090 unprobed. Parked pending quality verdict.
- Open: F5 vs Fish A/B by ear; long-form German test; cloning trial.

### 2026-08-23 — Audio8 TTS trial: integrated, benchmarked, PARKED

**Focus:** Evaluate Audio8-TTS-Preview (0.1B + 0.6B) as Chatterbox Turbo replacement. Full integration: adapter (`src/nspeech/engines/audio8.py`), two registry engines (`audio8`, `audio8-hd` — shared venv + shared voice dir via registry `voice_dir`/`model_dir` overrides, new in `worker.js`), dashboard pages, install.py support. Clone model = F5-style (ref wav + `.audio8.txt` transcript sidecar, auto-transcribed via faster-whisper — must be in requirements; preview 500'd until pinned).

**Verdict: not usable.** User: "anything below 0.2 real-time I wouldn't use" — meaning ≥5× real-time required.
- **Speed: 1.6–1.9× real-time** (warm, both variants) — far too slow. Structural: Python-loop dual-AR (~230 model steps/s of audio: 1 slow Falcon-H1 step + 10 sequential fast-AR codebook steps), kernel-launch-bound (GPU+CPU both idle). Naive Mamba fallback on Windows (no mamba-ssm/causal-conv1d wheels for py3.13/torch 2.11; community wheels cp311-only). `torch.compile(reduce-overhead)` no help — no Triton on this stack. Audio8's own CLI uses the same HF remote-code path — no faster engine exists upstream.
- **Quality: stable, good voice replication, monotone.** Expressive only at temperature ≥1.5 (sliders extended to 2.5; adapter default 1.4); even at 2.5 "just passable". Prosody comes only from sampling entropy — timbre clones, delivery doesn't.

**Kept in codebase** (registered, working, documented) for a Linux retest — mamba-ssm installs cleanly there and addresses the slow-branch half of the cost. `probe-audio8-compile.py` and `smoke-audio8.py` in scripts/.

### 2026-08-18 → 2026-08-22 — Unified SDK, Server-Authoritative Cleaning, Kokoro Resident

**Focus:** Single-file SDK + dashboard migration; text cleaning moves server-side; Kokoro becomes resident; `/v1/models`.

- **Unified SDK** (`2d48f1b`, handover: `docs/handover_2026-08-18_unified-sdk.md`): single `lib/nspeech-client/nspeech-client.js` exporting `NSpeechClient`, `cleanMarkdown`/`expandAcronyms`, `SpeechPlayer`, `EventStream`. Full dashboard migration. `server/markdown-clean.js` re-exports the SDK regex layer. Engine-switch race fixed.
- **Server-authoritative text cleaning** (`ec8ac0b`): `POST /v1/text/clean` endpoint; `extra_body.markdown` renamed to `extra_body.clean` (markdown kept as legacy alias). LLM prosody pass parked — consistently worse than regex in ear tests.
- **Kokoro resident + voice tiers + fixes** (`458ca81`): Kokoro `gpu:false` → survives engine switches like a cloud provider. Voice quality tiers (hexgrad `targetQuality`/`overallGrade`) exposed via list_voices. STT routes accept MP3/FLAC/Ogg/PCM (ffmpeg decode server-side). MiniMax voice_id sanitization per official [8,256] rules (fixes error 2013). SDK `baseUrl: ''` honored via `??`.
- **Per-engine health-check timeout** (`2372507`): registry field `health_check_timeout_ms` (f5tts=180000, vibevoice=300000). F5 cold-start (~28s) raced the default 30s timeout — the health check really measures model load time since FastAPI startup blocks `/health`.
- **`GET /v1/models`** (`6e488ab`): OpenAI-style model listing usable without engine switch.

**Open items (carried):**
- Chat-app migration to unified SDK
- Text-cleaning toggle on the ~10 other engine dashboard pages
- ~~Plural acronym rule (`GPUs` → "G P U s")~~ — **DONE 2026-08-23**: plural acronyms spell + apostrophe-s (`GPUs` → `G P U's`). Chosen over bare "G P U s" because ElevenLabs/MiniMax (the published-works engines) speak apostrophe-s as the natural plural syllable; engines that ignore the apostrophe still get spelled letters. Single source in `lib/nspeech-client/nspeech-client.js` — server re-exports it.
- F5 short-chunk compression, VibeVoice ddpm_steps, F5-German model
- Byte-tick progress events → main-0.log (UX gap)

### 2026-08-17 — Cloud 503s Resolved + Stream Mode Restored

**Focus:** Fix silent 503s on long cloud requests; restore progressive streaming for chunked texts.

**Three fixes (handover: `docs/handover_2026-08-17_cloud-503s.md` — status RESOLVED):**

1. **Dead `generateChunked()` call** (`6fb4304`): `speech.js` stream-mode chunk branch called a function that never existed (renamed during the 2026-08-15 API rename, branch never updated). Trigger: any request > engine.maxChars in default mode. Mapped to `generateChunkedBatch` as interim.
2. **`sendError` now logs** (`6fb4304`): every failed request logs `{message, status, type, stack}`. The 503s were invisible before this — fail-silent class of bug, cost hours.
3. **String-typed `speed` rejected by MiniMax**: chat app sends `"speed":"1"` (string); MiniMax strictly validates floats → error 2013 on batch, instant stream close on streaming (the "SSE zero-lines" red herring — parser was fine, probe proved provider healthy). Fixed by coercing `body.speed` to `Number()` at the `speech.js` boundary, 400 on NaN. **This one fix healed both MiniMax paths.**

**Stream mode restored — `chunking.generateChunkedStream()`:**
- Sequential chunks, native engine streaming per chunk (batch flag stripped), PCM pushed per chunk (75ms tail fade + 1000ms silence pad, no overlap/alignment).
- Progressive through the ffmpeg transcode pipe — first audio after chunk 1 (~15-30s on cloud) instead of after the full render.
- `extra_body.mode` now fully real: `'stream'` (default) = fast progressive, audible joins; `'stitch'` = buffered, seamless. Client toggle documented for chat-app integration.

**Verified live:** long German article via MiniMax stitch (2 chunks), short MiniMax via native streaming.

**Incidental fix:** `worker_routes.py` preload hook used `info(msg, extra={...})` — nspeech logger helper takes `meta=`, stdlib `logging.Logger` takes `extra=`. Crash showed as "engine health check timed out".

**Open items:**
- Text-cleaning toggle on the ~10 other engine dashboard pages (pattern in `web/pages/f5tts/generate.html`)
- Plural acronym rule (`GPUs` → "G P U s")
- F5 heading-silence design (adapter-level section splitting) — parked
- Per-engine stream stall timeout — low priority now
- UX gap: byte-tick progress events go to SSE bus only, not main-0.log

### 2026-08-16 — F5-TTS & VibeVoice Engines Shipped + Markdown Cleaner

**Focus:** Finish the experimental engine integrations started 2026-08-13; quality-tune F5-TTS; add markdown→speech preprocessing.

**F5-TTS — new primary GPU engine** (user verdict: "fast and better than Chatterbox"):
- Adapter + venv + model fully working. Dashboard pages (generate with speed/nfe_step/cfg_strength/sway/seed sliders, voices with transcript field).
- **Critical discovery:** F5-TTS clips ref audio to ~12s internally. A 17.5s ref with full-length transcript inflates the chars/sec rate estimate by 45% → fast, oscillating speech. Fix: `clone()` auto-trims to ~12s at a silence boundary, resamples to 24kHz, re-transcribes via faster-whisper.
- `speed` is a duration divisor (0.8 = 25% longer), not playback rate. Render ~4-7× real-time on 4090.
- Monotone intonation = the reference's register, not a model limitation. Expressive refs → expressive output.
- Long-form verified: full articles (8.6K and 14.2K chars) render in ~1-2 min, 53-86 internal chunks, clean cross-fades.

**VibeVoice — parked** (user verdict: "ok, but nothing special in terms of feeling natural"):
- Works, multi-speaker voice mapping via `extra_body.voices: {1: "Alice", 2: "Bob"}`.
- Unique value: multi-speaker long-form dialogue (65K token context). Flat delivery.
- 30s stream stall timeout kills long batch renders through Node — needs per-engine timeout (not fixed, engine parked).
- flash-attn has no Windows wheel → sdpa default. Model at `venv/vibevoice/models/VibeVoice` (5GB).

**Markdown cleaner** (`server/markdown-clean.js`):
- `extra_body.markdown: true` — regex strip: frontmatter, images, code blocks, URLs, HTML, formatting markers. Headers get trailing period. Italic → em-dash for prosodic stress.
- `extra_body.markdown: 'llm'` — LLM rewrite via local gateway (Gemma 4, `GATEWAY_API_KEY` in .env). Better emphasis/metadata handling. Fails loud if gateway down.

**Bugs fixed during integration:**
- `tts.py` class-name resolution: `f5tts.title()` ≠ `F5TtsAdapter` — added explicit `ADAPTER_CLASSES` map.
- Worker preview: `cache_dir` restored before `generate()` — F5-TTS reads ref files lazily at generation time. Fixed to restore after generator consumed.
- Worker preview: `voice_name` not passed to `generate()` — F5-TTS resolves files by name, not ambient state.
- F5-TTS clone self-copy: Node pre-writes wav to target path, `shutil.copy2(src, src)` → WinError 32.
- VibeVoice script format: strictly `Speaker N: text` (numeric), adapter was wrapping with voice name.

**Pending:**
- ~~Stream stall timeout is 30s fixed~~ — downgraded 2026-08-17: F5's own streaming defeats it for F5; cloud providers error rather than stall. Low priority.
- F5-TTS + stitch pipeline untested (F5 has `maxChars: Infinity` — nSpeech chunking never triggers for it).
- UX gap: byte-tick progress events go to SSE bus only, not main-0.log.
- Curator-side gotcha: PowerShell `curl` alias mangles JSON bodies (use `curl.exe` or `--data @file`).

### 2026-08-15 — Stitch Pipeline Finalized + Progress Events

**Focus:** Complete the batch-stitch workflow on a full 4-chunk real fixture; polish join quality; design progress reporting.

**Fixture:** `logs/stitch-ghost/` — full Ghost article (14,123 chars) as 4 real `eleven_v3` chunks with correct rolling-paragraph overlaps (chunk 1 regenerated: the original audio predated the overlap planner). `scripts/gen-fixture-chunk.js` generates a single chunk from its saved text; `scripts/align-probe.js` benchmarks alignment against a manually started worker.

**Join quality (all in `server/chunking.js`, verified by ear):**
- `DEFAULT_SILENCE_MS` 300 → **1000** (narration pacing)
- **Zero-crossing snap** on trim offsets (≤25ms scan) — click-free cuts
- **75ms tail fade-out on every chunk** (`chunk_tail_fade_ms`) — ElevenLabs cuts audio mid-phoneme at text end (26% peak in final 10ms, zero decay); the cliff into silence popped without this
- 15ms head fade-in kept as safety net

**Alignment speed:** STT worker thread cap default 4 → 12 (`NSPEECH_STT_THREADS` still overrides) — 1.6–1.8× faster (61.5s prefix: 18.7s → 11.5s). Prefix estimate tightened `(w/2.6)×1.6+8` → `×1.3+4`. Total align ~13s per 4-chunk batch.

**API rename:** `extra_body.mode`: `'stream'` (default) / `'stitch'` / `'off'`. `batch:true` and `auto_chunk:false` kept as deprecated aliases. Docs updated (API_REFERENCE.md, nSpeech_Spec.md, README.md).

**Progress events (model B — one bar + stage):** `tts` events on `/v1/admin/events` carry `percent` 0–100 (equal share per chunk; generation ticks every ≥5s from streamed bytes, self-calibrating bytes/char seeded at 3827 from fixture) + stage label (`plan`/`generating`/`aligning`/`trimmed`/`done`/`failed`).

**Pending:**
- ~~E2E test driven by the RAUM curator~~ — **PASSED 2026-08-15**: curator rendered all articles via `mode:'stitch'` ("The Intellectual Corset", 8,679 chars, 2 chunks, ~125s/chunk on v3, alignment + trim + fades applied server-side). STT worker spawned fine in the server context (throwaway-script spawn failure did not reproduce).
- ~~MP3 transcode efficiency~~ — **DONE 2026-08-15**: 64kbps mono 32kHz, speech-optimized, 50% smaller. Verified by ear.
- UX gap found in E2E: byte-tick progress events go to the SSE bus only, not main-0.log — the log is silent ~2min per chunk during generation and reads as "stuck". Log ticks at INFO.
- Curator-side gotcha: PowerShell `curl` alias mangles JSON bodies (use `curl.exe` or `--data @file`).

### 2026-08-14 — Batch Stitching Fixed + Local STT Worker

**Focus:** Repair batch-mode chunk stitching; decouple it (and transcription) from nVoice entirely.

**Three root-cause bugs in stitching found & fixed (zero ElevenLabs quota burned — offline fake-engine harness with Kokoro-generated ground truth):**

1. `chunking.js` sent headerless raw PCM to nVoice → ffmpeg format detection crash (garbage exit codes). Fixed with WAV wrapping.
2. Alignment engines returned no word timestamps (parakeet pipeline ignores `return_timestamps`; transducers can't constrain to text at all).
3. Odd byte-offset trim (`Math.floor` on samples) corrupted the PCM stream downstream — half-sample misalignment. Fixed to sample-aligned even offsets.

**Architecture decision — STT is now a first-class nSpeech offering (own worker: `venv/stt`, registry engine `stt`, `gpu:false`):**

- `/v1/audio/transcriptions` — faster-whisper large-v3 int8 CPU (model reused from existing HF cache)
- `/v1/audio/align` — torchaudio MMS_FA **CTC forced alignment**: Viterbi path constrained to the given text — word count mathematically guaranteed to equal `text.split().length`. This is what boundary trimming depends on (user insight: "the true precision comes from that alignment"). Chose CTC constrained alignment over ASR-based timestamps (whisper DTW is unconstrained; parakeet TDT cannot constrain).
- STT worker cannot be evicted by engine switching in nSpeech or nVoice (CPU-only; excluded from TTS engine surface via `stt:true` registry flag).
- Old nVoice proxy kept as `server/api/transcriptions.js.nvoice-proxy.bak`.

**Validated E2E offline:** truthful fixture (Kokoro speaks exactly the chunk texts) → align boundary `There` at 18.940s (20ms precision, prob 0.998), trim + fade + stitch clean (RMS join analysis + transcript cross-check: no duplicated overlap, no lost content).

**Discoveries:**

- CTC alignment MUST receive audio that actually speaks the given text — mismatched audio yields smeared but "successful" spans (Viterbi finds a global path anyway).
- MMS tokenizer needs uroman romanization + lowercase + punctuation stripping (no umlauts/caps in its dict).
- nVoice `/v1/audio/align` silently ignores its `text` field (G5 comment in its source) — it is transcription, not alignment.
- Multipart fields must be added before the closing boundary (a field after `--boundary--` is never sent).

**Pending:**

- Real `eleven_v3` batch run (~12K chars) to confirm v3 speaks the prepended overlap naturally — local pipeline proven and waiting.
- Smoke script for live STT routes: `scripts/smoke-stt-routes.js` (needs the restarted server).
- `nvoice_url` in config.json now unused by chunking (kept for reference).

### 2026-07-17 — Kimi K3 Session

**Focus:** Codebase deep-dive, API alignment, documentation restructure.

**Changes:**

1. **Chatterbox expressiveness support** — Adapter now reads `expressiveness` (API standard) with fallback to `exaggeration` (legacy) in both `clone()` and `generate()`. Previously only read `exaggeration`, causing silent ignore of the standard field.

2. **Per-request blend for Kokoro** — `worker_routes.py` speech endpoint detects `extra_body.blend`, computes weighted blend of voice styles, injects as synthetic voice `__blend_<hash>`. Client can blend up to 4 voices per request without saving. Specified in API plan but never implemented.

3. **Explicit voice_name in gen_kwargs** — Added `voice_name=req.voice_name` to generation kwargs. Previously relied on mutable `current_voice` state set by `load_voice()`. Now explicit and deterministic.

4. **Documentation restructure** — Created `nSpeech_Spec.md` (full technical spec), rewrote `Agents.md` (aims + log), updated `README.md` (integration-focused).

**Discoveries:**

- `extra_body` schema in `docs/AUDIO_API_PLAN.md` is a draft, not frozen. `inference_steps` rename was partially rolled out (dots.tts confirmed working).
- MiniMax `expressiveness` mapping is a crude heuristic (maps to `emotion` if >0.7). No real expressiveness control in MiniMax API.
- xAI has no true HTTP streaming — unary endpoint returns full audio. WS streaming available but not implemented.
- Kokoro `clone()` is a stub — saves `"af_heart"` string. Real zero-shot cloning requires style-extractor network not present in ONNX model.

**Pending:**

- Remove redundant `expressiveness`→`exaggeration` top-level mapping in `server/engine/worker.js` (adapter now handles it)
- End-to-end test of per-request blend
- Consider removing dots.tts and Chatterbox Eng/Mtl from active engine set (VRAM budget)

### 2026-07-15 — dots.tts Quality Fix Attempt

- Fixed `inference_steps` parameter name mismatch (dashboard sends `inference_steps`, adapter read `steps`)
- Attempted first-chunk transient fix (padding before resample) — failed due to tensor dimension mismatch with `soar` checkpoint
- Attempted checkpoint switch from `mf` to `soar` — failed, tensor shape differences
- All changes rolled back. dots.tts mentally abandoned due to VRAM (4-8GB), slow TTFA, variable quality.

### 2026-07-12 — CosyVoice Removed

- Audible artifacts (blips/pops) in both streaming and batch mode
- Root cause never identified despite multiple investigation sessions
- Removed from codebase. If re-integrated, will be from scratch.

### 2026-06-27 — V3 State Assessment

- Phase 4 complete: `/v1/*` API migration done, legacy shims removed
- All 6 engines verified E2E (Kokoro, Chatterbox×3, dots, MiniMax, ElevenLabs)
- MP3, Opus, AAC transcoding working via Node-side ffmpeg
- Voice mixing (Kokoro blends) working

---

## Key Documents

| Document | Purpose |
|----------|---------|
| [nSpeech_Spec.md](nSpeech_Spec.md) | Full technical specification — architecture, data flow, API schemas, implementation details |
| [README.md](README.md) | Human-facing integration guide — how to use nSpeech in your project |
| [docs/AUDIO_API_PLAN.md](docs/AUDIO_API_PLAN.md) | Canonical API contract and `extra_body` schema (draft) |
| [docs/VOICE_PRESETS.md](docs/VOICE_PRESETS.md) | Voice preset specification |
| [documentation/API_REFERENCE.md](documentation/API_REFERENCE.md) | Concise endpoint reference |
| [documentation/SDK_REFERENCE.md](documentation/SDK_REFERENCE.md) | Client SDK reference for `lib/nspeech-client/nspeech-client.js` — `NSpeechClient`, `SpeechPlayer`, `EventStream`, text cleaning, models |

---

## Documentation Rules

**Engine and provider documentation must be grounded in official sources.**

`docs/providers/*.md` states how a third-party engine or provider actually behaves. That is a factual claim about the outside world, and it has to come from the source — never from inference, memory, or our own code comments.

### Sourcing

- **Ground every provider doc in the official source:** the provider's API docs or OpenAPI spec, its model-list endpoint, its changelog — or a live probe against the API. Where two sources disagree, the **live API wins**.
- **Our own code is not a source for provider behaviour.** `server/cloud/*.js` and the Python adapters record what *we* send; they do not establish what the provider accepts, what its defaults are, or what its error codes mean. A comment in an adapter (say, `latency: 'normal'|'balanced'|'low'`) is a claim to verify, not evidence.
- **Never document a model, voice, parameter, or status code that hasn't been seen in the provider's own list or docs.** Catalogues drift and get invented — nSpeech has shipped fabricated model names at least twice (`xai_grok_tts_1_hd`, `gemini_3_1_flash_tts`); both 404'd at the provider, and both had been advertised to clients through `/v1/models` and the dashboard model selector.
- **Prefer the provider's enumeration endpoint** (`GET /v1/models`, `/v1beta/models`, `/v1/tts/voices`) over prose tables in their docs — that list is what the client is actually billed against.

### Keeping docs current

- `docs/providers/*.md` are **live documents, not historical records.** A model added or retired, an endpoint changed, a range moved, a parameter renamed — update the doc in the same session.
- **A wrong doc claim is a bug.** Fix the doc *and* whatever relied on it (registry entry, adapter, dashboard selector).
- **No hedging inside a provider doc.** A doc that says "unverified" or "treat as uncertain" is unfinished. Either verify the claim from the source or leave it out — uncertainty belongs in the Activity Log as an open item, not in a reference document.
- **Our own measurements are legitimate content**, but attribute them as nSpeech measurements with a date. Never present them as the provider's published specs.

### Doc set

| Doc | Covers |
|-----|--------|
| `docs/providers/kokoro.md` | Local — Kokoro |
| `docs/providers/chatterbox.md` | Local — Chatterbox Turbo |
| `docs/providers/f5tts.md` | Local — F5-TTS (bilingual EN/DE, two checkpoints) |
| `docs/providers/fish.md` | Cloud — Fish Audio |
| `docs/providers/elevenlabs.md` | Cloud — ElevenLabs |
| `docs/providers/minimax.md` | Cloud — MiniMax |
| `docs/providers/gemini.md` | Cloud — Gemini |
| `docs/providers/xai.md` | Cloud — xAI |
| `docs/providers/mistral.md` | Cloud — Voxtral TTS 3 (Mistral, via OpenRouter) |
| `docs/providers/supertonic.md` | Local — Supertonic 3 (ONNX, CPU, archived) |
| `docs/providers/zonos3.md` | Local — ZONOS3-Mini (C++/ggml binary, 43 languages, cloning without a transcript) |

Every engine in `server/engine/registry.json` and every provider in `server/cloud/registry.js` must have a doc here. When an engine is retired, its doc goes with it (`dots.md`, removed 2026-09-10).

---

## Development Maxims

- **Reliability > Performance > Everything else**
- **Fail fast:** No defensive coding, no fallback defaults. Missing config crashes at startup.
- **Fail loud:** No silent `try/catch`. Crashes are signals, not embarrassments.
- **LLM-native codebase:** Structure optimized for LLM parsing, not human conventions.
- **Zero dependencies:** Standard library first. Dependencies only when truly necessary.
- **.env is NEVER committed:** API keys stay local.
- **Restarting the server is allowed — through nPM, and only through nPM.** The user granted standing permission on 2026-11-15: `POST http://127.0.0.1:9333/api/services/nspeech/restart` (nPM is the service supervisor on :9333; its `/api/services` lists every service with key, pid and port). Never run `npm start` or kill the process directly — nPM owns the lifecycle, logs and restart accounting. A 409 `ALREADY_RUNNING` from `/start` is not a failure; use `/restart`.

### Submodules — keep them current

Three submodules. Each is a separate repo this project only *consumes*:

| Path | Repo | Provides |
|------|------|----------|
| `lib/nlogger` | `herrbasan/nLogger` | the shared Node logger |
| `lib/nui_wc2` | `herrbasan/nui_wc2` | the dashboard's UI components |
| `lib/nvideo` | `herrbasan/nvideo` | the bundled ffmpeg binary |

**Check at the start of every session.** `git submodule status` — a `+` prefix means the checked-out commit differs from what this repo records, and that difference is invisible in the code but decides how the dashboard builds and renders.

**Fast path:** `.\sync-submodules.ps1` — attaches any detached submodule to its branch, fast-forwards all three to their branch tips, and commits the pointer bumps in one step. All three submodules declare `branch = main` in `.gitmodules` and sit ON their local branches, so VS Code's Source Control surfaces upstream drift automatically (detached-HEAD checkouts are invisible to it).

- **Behind upstream? Say so and ask before updating.** A snapshot refresh changes build output and rendered behaviour, so it is a deliberate act, not housekeeping.
- **Never edit inside a submodule** without fetching and comparing against upstream first. A drifted checkout is a *read-only baseline* — authoring a change against a stale vendored clone produces a fix that does not apply upstream.
- **Record an update when you make one.** After pulling a submodule forward, commit the new gitlink here in the same session. Otherwise the tree sits permanently dirty and every later session re-litigates the same question.
- **Never fold a gitlink bump into an unrelated commit.** Committing the pin is a deliberate statement that the project now depends on that revision — it belongs in its own commit with its own reason.
- **A submodule pin is not content.** `git status` showing ` M lib/<name>` with a *clean* working tree inside means the pin moved, not that files changed. Confirm with `git -C lib/<name> status --short` before deciding anything.

---

*Last updated: 2026-11-15*
