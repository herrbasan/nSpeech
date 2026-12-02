# ZONOS3-Mini

Local text-to-speech engine. In nSpeech it runs as a **native binary**, not a Python
worker: nSpeech spawns `zonos3-server` and speaks its HTTP API. This document covers
what the engine is, how nSpeech drives it, and what it does not do.

Sources: the Zyphra model card and blog post (2026-11-09), the `Zyphra/ZONOS3-Mini`
repository README (ggml server), and live probes against the build described below
(nSpeech measurements, 2026-11-15).

---

## 1. What it is

| Property | Value |
|---|---|
| Parameters | 800M total, ~100M active per token (latent MoE: 64 experts, top-2, from layer 1) |
| Backbone | 11 layers, dim 1024; 9 Gated DeltaNet + 2 global-attention layers, Full AttnRes residuals, 32 768 positions |
| Audio | 15 Hz dual-codec frames (10 codebooks x 4096) rendered by a causal multi-resolution iSTFT head to **44.1 kHz mono** |
| Text | SuperBPE, 8192 entries; NeMo-derived normalisation for 43 languages |
| Licences | Weights **Apache-2.0**; the runtimes in the GitHub repo are **MIT** |
| Languages | 43, including German, with a German text-normalisation grammar |

Two voice-conditioning modes, and the difference matters:

- **embedding** — a 192-d MECT-B2 speaker vector. Copies timbre; does not copy prosody.
- **reference** — the clip's own codec codes prepended to the prompt. Copies prosody
  too, and costs an extra encoder pair (`zac-encoder.gguf` + `ssl-teacher.gguf`,
  5.5 GB) that nSpeech does not ship.

Neither mode needs a transcript.

## 2. How nSpeech runs it

`server/engine/registry.json` declares `kind: "binary"`; the launch spec lives in
`config.json` under `engines.zonos3` because the paths are per-machine and the build
sits outside this repository.

```json
"engines": {
  "zonos3": {
    "binary": "...\\zonos3-server.exe",
    "workdir": "...\\servers\\ggml",
    "model": "gguf\\backbone-ptq.gguf",
    "voices_dir": "gguf\\voices",
    "port": 1949,
    "default_language": "de",
    "args": ["--max", "6000"]
  }
}
```

`server/engine/zonos3.js` extends `WorkerProcess`, so spawn bookkeeping, crash
detection, log fan-in, the stall-guarded relay and the process-tree kill are shared
with every Python engine. Only three things differ:

1. **No port file.** The binary takes `--port`, so there is nothing to discover;
   readiness is `GET /v2/health`, the engine's own liveness route.
2. **PCM is float32 44.1 kHz.** nSpeech's contract is s16le 24 kHz mono and is
   hardcoded in `chunking.js`, `dialogue-audio.js` and `stt.js`, so the stream is
   requantised and resampled through the bundled ffmpeg. Verified against the
   engine's own WAV output: durations agree within 5 %.
3. **`language` must be sent.** See §3.

Building it is a source build — there are no release binaries. On Windows that means
CMake + Ninja + MSVC, `rustup` (the text normaliser is a Rust library compiled as part
of the CMake build), and optionally CUDA. The CPU and CUDA builds both work
unmodified.

## 3. Language: the field that is not optional

`GenerateRequest.language` defaults to **`en_us`**, and it selects the text
normaliser — nothing else. It does **not** steer acoustics; the model infers the
spoken language from the text, which is why German words are pronounced correctly
even when this field is wrong, and why the numerals are not.

Measured on 2026-11-15, and it settles the failure mode:

| request | result |
|---|---|
| `"40"` + `language: "de"` | 0.867 s, sha `1D7EA496…` |
| `"vierzig"` + `language: "de"` | **identical bytes** |
| `"40"` + `language: "en_us"` | 0.600 s, sha `FF0859…` (*forty*) |
| same German text, `de` vs `en_us` | 9.73 s vs 7.87 s of audio |

So an unset field makes a German voice read every number and date in English. The
adapter therefore never lets it default: it takes `extra_body.language`, else
`engines.zonos3.default_language` from config, else fails with
`400 language_required`. The dashboard pages expose the field explicitly, defaulting
to German.

Also used by `language`, for reference: the LACI alignment-head lookup (word-level
timings) and the short-text prompt. Neither is wired in nSpeech yet.

## 4. Voices

`GET /v2/speakers` is the authoritative list; ids are `default_<sha1[:16]>` of the
relative path for shipped clips. Two German clips ship — **Liesel** (`Liesel_de_F_1`)
and **Wolfgang** (`Wolfgang_de_M_1`) — alongside ten English, two Hindi, two Italian,
two Korean, two Mandarin, two Portuguese, two Spanish and two Telugu.

Cloning is a single request body:

```json
{ "text": "...", "language": "de", "speaker_audio_base64": "<clip>",
  "speaker_mode": "embedding", "stream": false, "format": "wav" }
```

A 54-second reference produced a render that transcribed word for word.

**`speaker_mode` is not cosmetic here.** This checkpoint's default is `reference`,
which prepends the clip's own codec codes and requires `zac-encoder.gguf` plus
`ssl-teacher.gguf` (5.5 GB) — not shipped. Embedding mode conditions from a 192-d
vector produced by `spk-encoder.gguf` (43 MB), which is what ships and what the
shipped default voices themselves use. Inline `speaker_embedding_base64` is refused
outright ("this checkpoint conditions on raw reference audio and does not accept
speaker embedding files"), so a clone travels as **audio**, always.

**How nSpeech stores it.** The reference clip is written to
`venv/zonos3/voices/<name>.<ext>` (extension sniffed from magic bytes) and sent
inline on every request that uses it. That keeps cloning stateless — no engine
session to keep alive, nothing lost when the process restarts, and no TTL. The
speaker encode is cached by the engine (three identical inline-clip requests each
took ~1.27 s), so the clip costs nothing on repeat.

`POST /v1/voices/clone` validates by rendering two words with the uploaded clip
**before** storing it, so a clip the engine cannot condition on fails while the
caller is still there. `DELETE /v1/voices/<name>` removes the stored clip.
`prompt_text` is accepted and ignored: this engine has no transcript concept.

### Speaker modes: reference is the pretrained-native path (2026-11-16, measured)

The engine clones two ways, and they are not peers. **Reference mode** prepends
the clip's own codec tokens to the prompt (up to 60 s) — the conditioning the
model was *pretrained* with. **Embedding mode** compresses the clip to a single
192-d MECT-B2 row via a *short post-pretraining finetune* (Zyphra's own tech
report, arXiv 2611.16525: embeddings win short-item similarity 81.2 vs 69.8,
but "raw references carry prosody and recording conditions", and they flag
"potential problems with frozen speaker embeddings"). With 9 of 11 backbone
layers recurrent (Gated DeltaNet) and only 2 global-attention layers, one
embedding row is a thin anchor for a long generation.

Measured on 50 s renders (same text + seed, `scripts/probe-zonos3-drift-matrix.js`
and the refmode probes):

| voice (reference quality) | embedding mode | reference mode |
|---|---|---|
| Wolfgang, shipped (wideband) | HF flat, RMS ×2.5 ramp | HF flat **and 4–5 dB brighter**, RMS ramps |
| Herrbasan_DE clone (10.7 kHz) | mild drift | **flat on both axes** |
| Melon_EN clone (8 kHz telephone) | HF −1…−3 dB drift (render-dependent) | still drifts — **the clip is the bottleneck** |
| Melon_3 clone (35 s, 12 kHz) | — | **flat on both axes** (through nSpeech, chunks + seams) |

Conclusions: reference mode removes the within-request *brightness* drift for
any reference with real bandwidth; the level ramp persists in both modes and is
handled by seam smoothing (`server/chunk-seams.js`); a telephone-grade
reference drifts in **both** modes — re-clone wideband, ideally 20 s+.

**nSpeech integration:** at clone time the adapter runs `zac-encoder-cli`
(configured via `engines.zonos3.reference_encoder` in config.json — needs
`zac-encoder.gguf` + `ssl-teacher.gguf`, 5.6 GB, fetched into the engine's
`gguf/` dir) and writes `<name>.codes.npy` beside the clip. A clone with codes
renders in **reference mode automatically** (`speaker_reference_codes` sent
inline — stateless, ~6 KB for 35 s). `extra_body.speaker_mode: "embedding"`
opts out per request; any `extra_body.controls` force embedding mode (raw-space
controls move the embedding). `DELETE /v1/voices/<name>` removes the codes with
the clip. The voice listing carries `reference_codes: true/false`. The encoder
run is async — a `spawnSync` here froze the whole server for the 6 s model load
and raced engine ownership (fixed same day).

## 5. Steering controls
Two layers, and the difference matters. The **primitive layer** is 65 directions in
14 sets, carried on a request as a flat map of `"<set>.<direction>": dose`. Above it
sits the **control layer** the engine intends users to drive: 25 controls in six
groups, each with a label, a bipolar or unipolar type, pole names, a range, a *safe*
sub-range, a collapse threshold and a measured identity curve. A UI value `v` compiles
to doses by `v > 0 → map["+"] × v`, `v < 0 → map["-"] × |v|`, with `span_only`
controls dropped from whole-line requests.

nSpeech exposes the control layer at **`GET /v1/controls?engine=zonos3`** (a passthrough
of the engine's `ui` block) and the dashboard renders sliders from it, so the UI cannot
drift from what the engine supports. Exposing the raw 65 as a JSON box — the first
attempt — asks a user to hand-write the engine's internal dose map.

| group | controls |
|---|---|
| who | gender, age, pitch, intonation (all −3…3, safe ±2) |
| accent | 15 regional accents (0…2, safe ≤1.5) |
| texture | deep, bright, husky, raspy, soft, authority (0…6) |
| room | room (−4…6) |
| delivery | projection, pace, chatty, hesitant, lively, emphasis |
| mood | valence, arousal (bipolar) + angry, happy, sad, calm, scared, confused (unipolar) |

The engine also ships eight named presets (`Gravelly old man`, `BBC newsreader`,
`Late-night radio`, …) as control-value maps, which the dashboard offers as a
dropdown.

**Raw-space controls need a voice.** `who`, `texture`, `room` and `accents_*` move the
speaker embedding, so they only exist in `speaker_mode: embedding`; `delivery`, `mood`,
`emotions` and `expressive` are hidden-space and work in both modes. With no speaker —
"Engine default" — a raw control cannot be applied, and the engine's own message blames
the mode rather than the missing voice. nSpeech translates that to
`400 voice_required_for_controls`. To keep the mode consistent, the adapter sends
`speaker_mode: "embedding"` **only when controls are present**, which is the engine's
own `ui.request_defaults` for controlled requests; unsteered requests keep the engine
default so their sound is untouched.

Word-level targeting (`control_spans`, code-point ranges with a 0.2 s ramp) is forwarded
by the adapter but no UI uses it yet.

Measured effect on one sentence, 2026-11-15 — the controls demonstrably reach the
audio, which is all an API test can show:

| variant | audio |
|---|---|
| neutral | 9.53 s |
| `emotions.angry: 4` | 9.47 s |
| `delivery.whisper: 4` | 11.87 s |
| `emotions.happy: 3` + `mood.arousal: 1` | 8.67 s |
| `delivery.tempo: 3` | 6.53 s |

## 6. Limits

- **Generation is capped at `max_tokens` frames (default 2000 = 133.3 s) and truncates
  silently.** A 2 740-char text returned HTTP 200 with a valid WAV and simply never
  spoke the second half — no error, no header. nSpeech starts the engine with
  `--max 6000` (~400 s) so truncation cannot happen; the request *duration* is bound
  by `maxChars` instead, for the reason below.
- **The engine's default silence prefill leaks a noise burst at the start of every
  request.** Measured 2026-11-16 (`scripts/probe-zonos3-transient.js`): with the
  default `silence_prefill_frames: 3` (0.2 s), the first ~0.25 s of output carries
  a quiet HF noise burst — band ratio −2.3 dB, flatness 0.83 (noise, not speech),
  rms −38.7 — the "crisper start" audible in the engine's own studio too. It is
  not the streaming decoder (`stream_decode: "whole"` bursts identically) and not
  the model's conditioning: it is dose-dependent on the prefill (3 and 2 frames →
  burst; 1 and 0 → clean), i.e. the codec-silence frames' own decoded audio
  reaching the output. nSpeech sends `silence_prefill_frames: 0` on every request
  (`extra_body.silence_prefill_frames` overrides); with it the model generates
  its own short soft pre-roll instead, which is breath, not noise. What early
  brightness remains after that tracks the sentence's initial phoneme (/s/ bright,
  /n/ dark) — normal speech acoustics.
- **The voice drifts within a request, and the fix is the engine's own usage pattern.**
  **Final verdict (2026-11-16, ~21:15): upstream model limitation — the degradation
  reproduces identically in Zyphra's own studio, in their default reference mode.**
  David rendered in the studio directly and heard the same slow low-pass ramp.
  Every nSpeech-side mitigation (chunk scale, prefill 0, seam smoothing,
  reference mode) reduces symptoms; none removes it, because it is not ours.
  This engine is suitable for short-form; long-form narration belongs to F5 /
  cloud engines per the engine strategy.
  Measured 2026-11-15 on both backends: RMS climbs from the first window (0.057 → 0.215
  over 194 s on CUDA; the same ×1.8–2.1 ramp on the fp32 CPU build), crest factor
  compresses with it (4.3 → 3.2), and past ~2 minutes peaks reach full scale and
  hard-clip — audibly "bit-crushed". Every request starts at the same level, so the
  drift is **per request, not cumulative**.

  Nothing in the engine removes it: `speaker_cfg_scale: 2.5` cuts the ramp from ×2.10
  to ×1.58, `condition_values.loudness: -24` to ×1.51, `headroom_db` only attenuates,
  and prefix vs complete-frame vs whole decoding are identical — so it is neither the
  decoder nor bf16. Clipping, the output limiter, DC offset and the noise floor were
  all ruled out as causes.

  **This is known behaviour in the family.** Zyphra's own Zonos v0.1 issue #98: "30
  seconds is the limit, no matter the nr of words" — "with the longer generations the
  less it sounds like the clone. Which is why they probably limit it to 30 seconds."
  And Zonos3's own studio renders **one sentence per request**: `state/lines.ts`
  `splitScript` splits a script on sentence ends, `renderLine` sends each line as its
  own `GenerateRequest`, and lines are joined with a **0.35 s** gap (`DEFAULT_GAP`).

  nSpeech now sends whole-sentence packing at **paragraph scale**: registry
  `maxChars: 800` with `chunk_strategy: "sentence"` (2026-11-16, final — sentence
  scale at 150 removed the drift but the user's ear found the intonation "very
  odd"; prosody needs multi-sentence context, and the residual drift at 800 was
  accepted as the lesser evil) plus `chunk_silence_ms: 350` as this engine's
  default `extra_body`. The sentence strategy guarantees splits land BETWEEN
  sentences, never inside one. Because the drift makes every chunk boundary a
  loud-dull → quiet-bright contrast, registry `chunk_seams: "smooth"` additionally
  enables per-chunk seam smoothing (`server/chunk-seams.js`): the noisy pre-roll
  head is trimmed to a 40 ms guard, the tail past 120 ms, and a ±6 dB-capped
  2 s-smoothed gain holds each chunk at its opening speech level — the seam
  measures level-flat after it. Paragraph-scale chunks **do** carry the drift
  below — measured 2026-11-16 (`scripts/probe-zonos3-drift.js` +
  `scripts/analyze-spectrum.js`), a clone (Melon_EN) loses ~1–3 dB of 4–9 kHz
  energy over the first ~20 s of a single request (depth varies per render) and a
  shipped voice (Wolfgang) ramps ×2.5 in level on bad renders. No engine knob
  removes it: `speaker_cfg_scale` 3 broke a render entirely (3 s early EOS),
  cfg 2 darkens, `condition_values.fmax` mid flattens HF but explodes the level
  ramp +5.8 dB (`scripts/probe-zonos3-drift-matrix.js`), and the LACI
  continuation machinery needs alignment heads this server does not load. The
  HF tilt (1–3 dB, render-dependent) is deliberately NOT corrected — a
  time-varying shelf is the next lever if a seam still reads.

  **But the loudest part of the degradation was nSpeech's own playback chain, not the
  model.** Measured on one render whose source PCM had crest factor 6.40, 9.3 % of its
  energy above 6 kHz, peak 0.69 and **zero** clipped samples: encoding it for the
  browser (`libmp3lame -b:a 64k -ar 32000` with `dynaudnorm=f=50:g=5:p=0.95:m=5:b=1`)
  produced crest **4.45**, HF down to 6.79 %, peak **1.000** and **13 clipped
  samples**. A 50 ms dynaudnorm frame with a 5-frame gaussian is a fast gain rider —
  it compresses dynamics and then drives the encoder into clipping on audio that was
  clean. Switching to ffmpeg's own defaults (`f=500:g=31`) and MP3 at 96 kbps restores
  crest 6.47, HF 8.80 % and zero clipping. Anyone chasing "the model sounds crushed"
  should check the transcode before blaming the checkpoint.
- **Determinism is per backend.** A fixed seed reproduced byte-identical audio on CPU  across runs, but the same seed on CPU and CUDA produced different lengths
  (91.2 s vs 98.8 s), so the quantised and CPU paths diverge in the sampling
  trajectory. Reproducibility is per machine and per backend, not across them.
- **No `speed`, no free-text instruction.** `speed` is ignored and `instructions` are
  ignored; the adapter logs both rather than letting them look effective. Use
  `delivery.tempo` or the `speaking_rate` condition bucket instead.
- **The schema is strict.** An unknown field is a 422 naming it, and
  `format: "wav"` requires `stream: false`. `/v2/generate` takes `text` +
  `speaker_embedding_id`; `voice` and `input` are not fields there (they belong to
  `/v1/audio/speech`).
- **Not wired in nSpeech yet:** embedding blends (`speaker_blend_embedding_id_a/_b`)
  and speech editing (needs a Python worker, FuseAlign and a 4 GB edit LoRA), plus
  `/v2/phonemize` (needs a lexicon from a private repository). Cloning, preview and
  delete **are** wired.

## 7. nSpeech measurements (2026-11-15)

| | CPU (Ryzen 9 5950X) | CUDA (RTX 4090) |
|---|---|---|
| 1 369-char German passage | 91.2 s audio in 37.8 s = 2.41x RT | 98.8 s in 20.3 s = 4.86x RT |
| short German clip | 2.2–3.1x RT | — |
| first audio, streamed | 411 ms | — |
| footprint | 1 782 MB working set | ~0.7–0.9 GB VRAM (total-used delta; per-process is N/A under WDDM) |
| cold start | ~1.0–1.6 s | — |

Weights on disk: `backbone-ptq.gguf` 632 MB + `zac-keep2.gguf` 431 MB +
`spk-encoder.gguf` 43 MB + `steer.gguf` 0.2 MB.

Note that `--gpu` is required in a CUDA build — the default backend is CPU everywhere
except Apple Silicon, and the startup line `zonos3: backend = …` is the only tell.
