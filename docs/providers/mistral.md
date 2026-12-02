# Mistral — Voxtral TTS 3

**Provider:** Mistral AI · **Engine name:** `mistral` · **Model:** `voxtral-mini-tts-3-0`
**Status:** Public Preview (released 2026-10-20) · **Price:** $13 per 1 M input characters

Voxtral is Mistral's audio family. The speech-understanding side (Voxtral Mini 3B /
Small 24B, Apache 2.0 weights, July 2025) is **not** what this engine uses: nSpeech
drives **Voxtral TTS 3**, Mistral's text-to-speech model.

> Sources: Mistral's model page (`docs.mistral.ai/models/voxtral-mini-tts-3-0`), its
> TTS docs (`docs.mistral.ai/studio/audio/text-to-speech/*`), OpenRouter's model page
> and `POST /audio/speech` reference, and live probes dated 2026-10-31
> (`scripts/probe-voxtral-direct-live.js`, `scripts/probe-voxtral-live.js`). Where a
> claim is a measurement it says so.

---

## 1. Two transports, one engine

| | **direct** — `api.mistral.ai` | **openrouter** — `openrouter.ai` |
|---|---|---|
| Key | `MISTRAL_API_KEY` | `OPENROUTER_API_KEY` |
| Chosen when | present (**preferred**) | only when there is no Mistral key |
| Voice cloning | ✅ `ref_audio` | ❌ endpoints declare `supports_voice_cloning: false` |
| Request body | `voice_id` **or** `ref_audio`, `response_format: "wav"`, `stream: true` | `voice`, `response_format: "pcm"` |
| Response | `text/event-stream` of base64 WAV fragments | raw bytestream `audio/pcm;rate=24000;channels=1` |
| Extra dials | `expressiveness` 1.0–5.0, `phoneme_hints` | none (silently ignored, not forwarded) |
| Price | $13/M chars | $13/M chars (EU in-region $14.30/M) |

`adapter.health()` reports `{status, transport, voice_cloning}`, so the active route
is visible from `/v1/admin/engines` and the dashboard.

Both transports speak **24 kHz mono s16le PCM** to the rest of nSpeech; the adapter
normalises the difference (§4).

---

## 2. Models

| Public slug (nSpeech) | Provider model id | Default |
|---|---|---|
| `mistral_voxtral_mini_tts_3` | `mistralai/voxtral-mini-tts-3-0` (OpenRouter) / `voxtral-mini-tts-3-0` (direct) | ✅ |

Aliases: `voxtral`, `voxtral_mini_tts_3`, `mistral_voxtral`. The direct transport
strips the `mistralai/` prefix itself.

Not registered, and why:

| Model | Status | Why not |
|---|---|---|
| `voxtral-mini-tts-2603` (Voxtral TTS, 4B, open weights) | Deprecated 2026-10-31, retires 2027-04-30 | Needs vLLM-omni and ≥16 GB VRAM in BF16 — outside nSpeech's 4–6 GB GPU budget; weights are CC BY-NC 4.0 |
| `voxtral-mini-tts-realtime-3-0` | Current | Realtime TTS is a WebSocket session; nSpeech has no realtime TTS path |
| Voxtral Mini / Small (ASR) | Apache 2.0 | Speech understanding, not synthesis — and no word-level timestamps (§8) |

---

## 3. Request fields

| Field | Direct | OpenRouter | Notes |
|---|---|---|---|
| `model` | `voxtral-mini-tts-3-0` | `mistralai/voxtral-mini-tts-3-0` | |
| `input` | ✅ | ✅ | Delivery tags go inline (§6) |
| `voice_id` | ✅ | — | Preset slug (`voice_481`) |
| `voice` | — | ✅ | **Required** by OpenRouter: a request without one is `400 "An explicit voice is required for this TTS provider."` |
| `ref_audio` | ✅ base64 MP3/WAV | ❌ refused by routing | Cloning; no transcript required (§7) |
| `response_format` | `wav` (used), `mp3`, `pcm`, `flac`, `opus` | `pcm` (used), `mp3` | Read §4 before using `pcm` |
| `stream` | ✅ SSE | not offered for TTS | Direct streams one container (§4) |
| `expressiveness` | ✅ 1.0–5.0 | ✗ | Higher trades voice similarity for stronger delivery |
| `phoneme_hints` | ✅ | ✗ | Custom pronunciation, closed 50-phoneme list |
| `instruction` | documented as "not available at launch" | accepted, ignored | nSpeech never sends it |
| `speed` | ✗ | accepted, ignored | No rate control exists (§8) |
| `conversation_history` | ✅ | ✗ | Not wired by nSpeech (dialogue mode uses text context) |

---

## 4. Output formats — `pcm` is **float32**

Measured 2026-10-31, the same 62-character input on both sides:

| `response_format` | Payload | Read as 24 kHz s16le | Real duration |
|---|---|---|---|
| `wav` | 207 360 B | 4.32 s | 4.32 s — the header states PCM / mono / 24 000 Hz / 16-bit |
| `pcm` | 407 040 B | 8.48 s | **4.24 s**, so 48 kHz s16le *or* 24 kHz float32 |

The odd 16-bit halves of the `pcm` stream fall inside the float32 sign+exponent band
96.7 % of the time, which identifies it as **float32 at 24 kHz**. Feeding that into
nSpeech's s16le pipeline would play noise at double speed. The same field on
OpenRouter is **s16le 24 kHz**, declared in its content-type — identical requests mean
different things per transport.

The direct transport therefore asks for **`wav`**, parses the RIFF header, validates
`PCM / mono / 24000 / 16` and forwards only the `data` chunk. A format change fails
loudly (`502`) instead of becoming bad audio.

**Streaming:** `stream: true` returns `text/event-stream`; `speech.audio.delta`
carries base64 fragments of **one** WAV container (a single `RIFF` at the start,
~19.2 kB per delta) and `speech.audio.done` ends the run. nSpeech holds back only the
header, validates it, then forwards audio progressively.

---

## 5. Voices

Voxtral decides the spoken language from the **voice**, never from a request field.
The catalogue is 66 entries in two generations:

| Group | Ids | Count |
|---|---|---|
| Voxtral TTS 3 voices — one per language/dialect | `voice_478`…`voice_3155` | 36 |
| Voxtral 2 style slugs — one speaker, one slug per emotion | `en_paul_*` (8), `gb_jane_*` (9), `gb_oliver_*` (7), `fr_marie_*` (6) | 30 |

German has exactly one preset voice: **Heidi** (`voice_481`). 22 languages ship a
preset; the model itself speaks 35 languages and 50+ dialects.

`GET /v1/audio/voices?limit=100&offset=0` returns the same 66 presets — but the
endpoint **pages at 10 by default**, so a naive call reports a tenth of them. nSpeech
keeps the catalogue static (a listing never waits on the network) and consults the API
only for voices saved in the workspace.

`GET /v1/voices?engine=mistral` exposes them with `category: "builtin"`,
`voice_type: "mistral_preset"` and a `language` field. Voice validation does not reject
on membership: a stale local list must degrade to the provider's 404, never to a false
rejection of a working voice.

---

## 6. Delivery tags (emotion, pace, disfluency)

Inline, square brackets, inside `input`:

```
[emotion=calm][pace=slow] Der Abgrund blickt zurück.
```

| Tag | Values |
|---|---|
| `[emotion=…]` | 34: `amused angry anxious apologetic appreciative assertive bored calm confident confused critical curious determined disappointed disgusted excited frustrated grateful happy hopeful playful proud reflective resigned sad sarcastic skeptical somber surprised tense tired urgent warm wistful` |
| `[pace=…]` | `very-slow slow moderate fast very-fast` |
| Disfluency | `[um] [uh] [laugh] [laugh hard] [chuckle] [breath] [sigh] [gasp] [sniff] [cough] [throat clearing] [yawn] [gasping] [rire]` |

A tag applies from its position until the next tag or the end of the input; it is not
spoken; one tag of each type per stretch. Emotion and pace work in English; Mistral
calls them "untested but expected to work" in French, German, Spanish, Italian,
Portuguese and Hindi.

**Unknown values are silently ignored by the provider** — the tag is neither spoken nor
applied. nSpeech validates `extra_body.emotion` / `.pace` and answers `400` instead,
because a silent no-op is indistinguishable from a working request.

**Known failure mode:** a tag before a long sentence can end the audio early, at a
comma (Mistral's troubleshooting page). Keep tagged stretches short.

nSpeech applies the tags as a **prefix** to the whole input — one emotion and one pace
per request. Finer control is available by writing tags into `input` directly; nSpeech
passes them through.

---

## 7. Voice cloning — supported, and provable

Cloning is a model feature and works through `ref_audio`. It is **not** available via
OpenRouter, whose Mistral endpoints declare `supports_voice_cloning: false` (each of
the three endpoints, `GET /api/v1/models/mistralai/voxtral-mini-tts-3-0/endpoints`).

**Verified by pitch, not by a 200** (2026-10-31). Two references of clearly different
register were synthesised, then re-synthesised as clones:

| Reference | Its median F0 | Clone's median F0 | The same voice as a preset |
|---|---|---|---|
| `voice_481` (Heidi, de) | 178 Hz | **176 Hz** | 186 Hz |
| `voice_3150` (James, en-US) | 100 Hz | **99 Hz** | 112 Hz |

Each clone tracks its own reference, so `ref_audio` really changes the speaker instead
of quietly synthesising a default voice.

**Request shape:** `ref_audio` alone — base64 of the MP3/WAV bytes (not a URL, no
`data:` prefix) — with **no** `voice_id`. "A few seconds to a few minutes" is enough
and no transcript is required; 30 minutes to 3 hours is Mistral's recommendation for
professional cloning quality. Clones are not limited to the recording's language.

**Reference clip is capped at 30 s.** Mistral's docs say "a few seconds to a few minutes"; the live API says otherwise:

```
400 {"message":"Reference audio duration 52.47s exceeds the maximum allowed duration of 30.0s",
     "type":"invalid_request_invalid_args","code":"3051"}
```

Measured 2026-10-31 — and note it is the **reference**, not the generated audio. nSpeech therefore decodes every uploaded clip (ffmpeg, any WAV/MP3) and, if it runs longer, cuts it at a quiet point below the cap, targeting **29.5 s**, fading the cut. A clip inside the cap is stored byte-for-byte. A clip cloned before this was enforced is trimmed and **rewritten in place** the first time it is used, so a stored voice heals itself instead of failing on every request.

**How nSpeech stores clones.** The reference clip is kept by nSpeech
(`voices/mistral/<name>.wav|.mp3`, overridable with `NSPEECH_MISTRAL_VOICES_DIR`) and
sent as `ref_audio` on every request. That is deliberate, against Mistral's saved
voices:

| | nSpeech clone (reference clip) | Mistral saved voice |
|---|---|---|
| Plan required | none | **paid** — `403 "Custom voices require an active paid plan"` (measured) |
| Lifetime | until deleted | `retention_notice`, **default 30 days**, max 365 |
| Cost per request | characters only | characters only |
| Payload | the clip, base64 (~1.3× its size) | a voice id |

Routes: `POST /v1/voices/clone` (multipart `name` + `audio`), `POST /v1/voices/preview`
(renders the upload without storing it), `DELETE /v1/voices/{id}` (removes the clip;
preset ids are refused with `400` — they are provider-owned).

---

## 8. What this engine cannot do

| Capability | Status | nSpeech behaviour |
|---|---|---|
| Speed control | None. Five coarse pace tags instead. | `speed` never sent; a non-1 value logs a warning |
| Style instructions | "Not available at launch" | `instructions` never sent; warns if set |
| Language selection | Not a field — the voice decides | `extra_body.language` is a documented no-op with a warning |
| Voice mixing | No such feature | `400 invalid_request_error` |
| Deterministic output | No seed; renders vary run to run (§10) | The render cache is what makes a repeat byte-identical |
| Word-level timestamps (ASR) | Segment timestamps only; `word` is a `400` | Irrelevant here — nSpeech's forced alignment is its own CPU worker |

---

## 9. Limits

| Limit | Value | Source |
|---|---|---|
| Input length, direct | **Under 12 000 chars in one request.** A rolling 60-second window of **12 000 input characters**, reserved up front: 12 000 chars answers `429 rate_limited` (code `1300`) with `remaining: 11999` | Live probe, 2026-11-08 (`scripts/probe-mistral-size-limit.js`) |
| Input length, OpenRouter | **15 000 chars verified in one request** (22.9 min of audio) | nSpeech measurement, 2026-10-31 |
| OpenRouter metadata says | `context_length: 4096`, `max_completion_tokens: 3276` | `GET /api/v1/models/mistralai/voxtral-mini-tts-3-0/endpoints` |
| Documented text cap | None — the model makes ~2 min of audio natively and the API "handles arbitrarily long generations with smart interleaving" | Mistral blog |
| Documented rate limit | Only that quotas are per workspace; the speech-generation limits table lists no text length at all | Mistral docs, `studio/audio/specs-and-limits/limits` |
| Reference clip | MP3/WAV, **≤ 30 s** — longer clips answer `400` code `3051`. nSpeech trims to 29.5 s at a silence and accepts 1 KB–25 MB uploads | Live probe (docs say "a few minutes") |

`context_length: 4096` is **not** an input cap: 4 000 chars render 382 s and 15 000
chars render 1 372 s — linear at ~125 wpm, so nothing is truncated. On OpenRouter
nSpeech therefore still sets `maxChars = 15000`, the largest request verified end
to end.

On the direct transport the ceiling is the character window, and it is a **budget,
not a burst guard** — accepted requests spend it:

| Observation | Result |
|---|---|
| 500 chars, then 4 000 | both `200`; the 4 000 reports `remaining: 7500` (12 000 − 4 500) |
| 8 000 chars in that state | `429`, `remaining: 7500` — refused for being larger than the remainder |
| 12 000 chars from a fresh window | `429`, `remaining: 11999` |
| 11 000 chars, then 1 500 nineteen seconds later | first `200` (19 s), second `429` with `remaining: 1000` |

So a single request is capped at 11 999 chars, and consecutive requests share one
window. nSpeech sets `maxChars = 11000` on this transport and paces chunks through
`_reserveChars()`: each request reserves its characters, and one that does not fit
sleeps until enough of the window has aged out. Measured end to end on the 12 488-char
shape that failed on 2026-11-08: two chunks, 779 s of audio, 71 s wall — of which
~49 s was the deliberate wait before chunk 2.

One consequence worth knowing: the window is spent by *accepted* requests, and a
chunk renders far faster than the window refills (11 000 chars in 19 s against a
12 000/minute allowance). Anything larger than one window therefore finishes no
sooner than the window allows — 24 000 chars cannot arrive in under two minutes,
chunked or not. Pacing converts that into latency instead of a `429` after the
earlier chunks have been paid for.

---

## 10. Measurements (nSpeech, 2026-10-31; rate limits and speed 2026-11-08)

| Property | Direct | OpenRouter |
|---|---|---|
| Response encoding | SSE of one WAV container, 24 kHz s16le | raw `audio/pcm;rate=24000;channels=1` |
| `pcm` format | **float32, 24 kHz** | s16le, 24 kHz |
| Generation speed | ~30–70× real time; TTFB ~0.4 s. 11 000 chars → 1 272 s of audio in 19 s | ~100–1700× in the measured range |
| Voice omitted | `400 "Either ref_audio or voice must be provided."` | `400 "An explicit voice is required for this TTS provider."` |
| Unknown voice | `404 {"type":"invalid_voice","code":"1902","message":"Voice 'voice_9999' not found."}` | `404 {"message":"Provider returned 404"}` — reason flattened |
| `speed` | accepted, ignored | 7.12 / 7.60 / 8.56 s at 0.7 / 1.5 / omitted — ignored |
| Determinism | no seed; renders differ run to run | same |
| Duplication | 4× input → 4.28× duration (real generation) | same |
| Cloning | works (§7) | refused by routing |

---

## 11. Error mapping

| Upstream | nSpeech | Notes |
|---|---|---|
| `400` | `400 invalid_request_error` | Malformed request, unsupported parameter, missing voice. Code `3051` = reference clip over 30 s, which the adapter reports as the *reference*, not the output |
| `401` | `401 invalid_api_key` | Bad `MISTRAL_API_KEY` / `OPENROUTER_API_KEY` |
| `402` | `402 payment_required` | No credit |
| `403` | `403 permission_denied` | Includes "Custom voices require an active paid plan" |
| `404` | `404 voice_not_found` | Direct: the provider names the voice. OpenRouter: flattened, so the message names the voice *and* a possible outage |
| `429` | `429 rate_limit_exceeded` | Retry with backoff |
| `502` | `502 upstream_error` | Upstream failure, non-SSE 200, WAV format drift, mid-stream `error` event |

---

## 12. nSpeech integration notes

- **Engine name** `mistral`; defaults and presets are keyed to it (`PUT /v1/defaults/mistral`).
- Clones keep only the first ~29.5 s of a reference: the provider refuses more (§7), and 30 s is far beyond what zero-shot cloning needs.
- Presets may carry `extra_body: { emotion, pace }`, and on the direct transport also `expressiveness`.
- Clones live on disk, so `GET /v1/voices?engine=mistral` costs no network call for presets or clones.
- The render cache matters more here than elsewhere: identical requests do not produce identical bytes, so a cache hit is the only way to reproduce a render.
- Without a Mistral key the engine still works through OpenRouter — minus cloning, `expressiveness` and `phoneme_hints`.
