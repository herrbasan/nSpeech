# Gemini TTS — Speech Provider

**Base URL:** `https://generativelanguage.googleapis.com/v1beta`  
**Endpoint:** `POST /interactions` (streaming: `POST /interactions?stream=true`)  
**Auth:** `x-goog-api-key: <API_KEY>` (header, NOT `Authorization: Bearer`)  
**API Revision:** `2026-05-20`  
**API Key source:** [Google AI Studio > API Keys](https://aistudio.google.com/apikey)  
**Playground:** [AI Studio TTS](https://aistudio.google.com/app/apps/bundled/synergy_intro)

> Gemini TTS is fundamentally different from every other provider. It's an **LLM that generates audio tokens**, not a traditional TTS pipeline. Style control is driven by *natural language*, not parameter sliders: `speech_metadata.style` for sustained delivery and inline `<...>` tags for point-in-time vocal bursts. No speed slider, no stability/exaggeration knobs.
>
> **Two generations coexist and are not interchangeable.** 3.8 Flash TTS / Flash-Lite TTS treat the input as a *verbatim transcript* and accept `speech_metadata`; 3.1 Flash TTS Preview takes the legacy "director's notes + `Say:`" prompt and rejects `speech_metadata` with `400 "Speech metadata is not supported for this model."` See §1.4.

---

## Models

Verified against `GET /v1beta/models` on 2026-11-08:

| Model | nSpeech slug | Single | Multi | Streaming | Voice design / replication / remixing |
|-------|--------------|--------|-------|-----------|----------------------------------------|
| `gemini-3.8-flash-tts` | `gemini-3.8-flash-tts` **(default)** | ✅ | ✅ | ✅ | ✅ |
| `gemini-3.8-flash-lite-tts` | `gemini-3.8-flash-lite-tts` | ✅ | ✅ | ✅ | ✅ |
| `gemini-3.1-flash-tts-preview` | `gemini-3.1-flash-tts-preview` | ✅ | ✅ | ✅ | — |
| `gemini-2.5-flash-preview-tts` | *(unregistered — `extra_body.model`)* | ✅ | ✅ | — | — |
| `gemini-2.5-pro-preview-tts` | *(unregistered — `extra_body.model`)* | ✅ | ✅ | — | — |

**When to use which** (Google's own guidance):
- **3.8 Flash TTS** — maximum acoustic fidelity, nuanced acting, expressive control, complex multi-speaker dialogue, vocal-burst tags, difficult pronunciations, dialects, long-form narration.
- **3.8 Flash-Lite TTS** — the fast, cost-efficient workhorse and Google's stated replacement for `gemini-3.1-flash-tts-preview`: high-volume bulk production, read-aloud, everyday single-speaker speech.

Pricing and per-model token rates are on Google's [pricing page](https://ai.google.dev/gemini-api/docs/pricing) — not repeated here, because they change without notice.

> **There is no non-preview `gemini-3.1-flash-tts`** — Google answers `404 Model not found` (verified 2026-09-10). nSpeech keeps `gemini_3_1_flash_tts*` as aliases of the preview model so stored values still resolve, and they deliberately do **not** jump to 3.8: changing the model changes the audio, not just the label.
>
> The 2.5-series TTS models are real but unregistered — name one via `extra_body.model` if you need it. They get the legacy prompt shape (see §1.4) and lose the transcript guarantee.

Audio output is billed at 25 tokens per second of audio. Text input is billed at standard text token rates.

---

## Endpoints Summary

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/v1beta/interactions` | POST | Generate speech (single or multi-speaker) |
| `/v1beta/interactions` | POST | Streaming speech generation (set `stream: true` in body) |
| `/v1beta/voices` | GET | Extended Voice Library + the project's custom voices (paginated) |
| `/v1beta/voices` | POST | Create a voice: `replicated`, `prompted` (design), or remixed |
| `/v1beta/voices/{id}` | GET / DELETE | Retrieve or delete a stored voice |

Gemini 3.8 has **no** clone-by-upload endpoint in the nSpeech sense: replication creates a *stored voice resource* from a source clip **plus a consent recording**, and synthesis then names its `voice_...` id like any other voice. See §2.3.

---

## 1. Generate Speech — `POST /v1beta/interactions`

### Request (REST)

```json
POST /v1beta/interactions
x-goog-api-key: <key>
Api-Revision: 2026-05-20
Content-Type: application/json

{
  "model": "gemini-3.8-flash-tts",
  "input": [{
    "type": "user_input",
    "content": [{
      "type": "text",
      "text": "Have a wonderful day!",
      "annotations": [{"type": "speech_metadata", "style": "cheerful and friendly"}]
    }]
  }],
  "response_format": {"type": "audio"},
  "stream": true,
  "generation_config": {
    "speech_config": [
      {"voice": "Kore"}
    ]
  }
}
```

On `gemini-3.1-flash-tts-preview` the same request is the legacy shape — `"input": "Say cheerfully: Have a wonderful day!"` as a plain string, no annotations.

### Key Fields

| Field | Required | Notes |
|-------|----------|-------|
| `model` | ✅ | Model name, e.g. `gemini-3.8-flash-tts`. |
| `input` | ✅ | `[{type:"user_input", content:[{type:"text", text, annotations?}]}]`. **3.8:** `text` is a verbatim transcript. **3.1:** the legacy prompt string (director's notes, `Say ...:`, `[whispers]`) is what the model reads. |
| `input[].content[].annotations` |  | 3.8 only. `[{type:"speech_metadata", style?, speaker?}]` — sustained delivery, or the speaker for multi-speaker. Rejected by 3.1 with `400 "Speech metadata is not supported for this model."` |
| `response_format.type` | ✅ | Must be `"audio"` for TTS. |
| `response_format.mime_type` |  | `audio/l16` (headerless PCM, what nSpeech asks for), `audio/wav` (unary default on 3.8), `audio/mulaw`, `audio/alaw`. **3.1 rejects `audio/l16`** (`"Audio MIME type AUDIO_L16 is not supported"`) but defaults to it anyway. |
| `response_format.sample_rate` |  | `24000` (default), `16000`, `8000`. |
| `stream` |  | Set `true` in the request body to receive SSE audio deltas. Query-param `?stream=true` is **not** supported. |
| `generation_config.speech_config` | ✅ | Array of voice configs (single-speaker) or `{speakers:[...]}` (multi-speaker). |
| `speech_config[].voice` | ✅ | A studio voice name, a library id, or a `voice_...` / `voicekey_...` id. |
| `speech_config[].speaker` |  | Speaker name matching the annotations. Only needed for multi-speaker. |

### Single-Speaker — Gemini 3.8 (transcript + style)

```json
{
  "model": "gemini-3.8-flash-tts",
  "input": [{
    "type": "user_input",
    "content": [{
      "type": "text",
      "text": "By the pricking of my thumbs, something wicked this way comes.",
      "annotations": [{"type": "speech_metadata", "style": "spooky whisper"}]
    }]
  }],
  "response_format": {"type": "audio"},
  "generation_config": {"speech_config": [{"voice": "Enceladus"}]}
}
```

### Multi-Speaker (up to 2 prebuilt voices)

```json
{
  "model": "gemini-3.8-flash-tts",
  "input": [{
    "type": "user_input",
    "content": [
      {"type": "text", "text": "How's it going today?", "annotations": [{"type": "speech_metadata", "speaker": "Joe"}]},
      {"type": "text", "text": "Not too bad, how about you?", "annotations": [{"type": "speech_metadata", "speaker": "Jane"}]}
    ]
  }],
  "response_format": {"type": "audio", "mime_type": "audio/l16"},
  "generation_config": {
    "speech_config": {"speakers": [
      {"speaker": "Joe", "voice": "Puck"},
      {"speaker": "Jane", "voice": "Kore"}
    ]}
  }
}
```

Verified 2026-11-08. Custom (`voice_...`) and replicated voices **cannot** be combined in one multi-speaker request — synthesize each turn separately (nSpeech's dialogue mode already does).

### 1.4 Prompt shape differs by generation

This is the trap: on 3.8 the text **is** the transcript, so anything prepended is spoken aloud.

Measured 2026-11-08, same voice, same 4-word text:

| `text` sent | audio | verdict |
|---|---|---|
| `Hello there.` | 1.28 s | correct |
| `Say: Hello there.` | 1.64 s | the literal "Say:" is spoken |
| `Deliver with excitement.\n\nSay: Hello there.` | 3.48 s | the whole director's note is spoken |

nSpeech therefore builds two different inputs (`buildInput` in `server/cloud/gemini.js`):

- **3.8** — `text` passed verbatim; `instruct_text` and `extra_body.emotion` become `speech_metadata.style` (the emotion maps to a phrase, e.g. `whisper → "whispering"`). Re-measured live: an instruction renders **1.13×** the plain duration instead of ~2.7×.
- **3.1 / 2.5** — the legacy prompt: instructions, then `Deliver with this quality: [whispers]`, then `Say: <text>`. No annotations.

Capabilities live in `MODEL_CAPS`; an unregistered model named through `extra_body.model` gets the legacy shape and logs a warning rather than guessing.

### Response

**Non-streaming** (`stream` omitted or `stream: false`) returns a single JSON object. The audio is located at `steps[0].content[0].data` with `mime_type: "audio/l16"` (plus a fallback to `output_audio.data`):

```json
{
  "steps": [
    {
      "content": [
        {
          "mime_type": "audio/l16",
          "data": "<base64-encoded PCM audio>"
        }
      ]
    }
  ]
}
```

**Streaming** (`stream: true` in the request body) returns `text/event-stream` audio deltas:

```
event: step.delta
data: {"index":0,"delta":{"mime_type":"audio/l16","data":"<base64 PCM chunk>"}}

event: step.delta
data: {"index":0,"delta":{"mime_type":"audio/l16","data":"<base64 PCM chunk>"}}

event: step.stop
data: {"index":0,"event_type":"step.stop"}

event: interaction.completed
data: {"interaction":{...},"event_type":"interaction.completed"}

event: done
data: [DONE]
```

The audio data is base64-encoded PCM (s16le, 24kHz, mono). nSpeech's streaming path decodes each SSE delta and pushes PCM into ffmpeg as it arrives, so the browser receives chunked MP3/Opus/AAC and can start playing before generation finishes. Set `extra_body.batch: true` in the nSpeech request to disable streaming and receive one JSON blob.

Streaming deltas are `audio/l16` (headerless) on **every** registered model, including 3.8 — verified 2026-11-08 across 3.1 preview, 3.8 Flash and 3.8 Flash-Lite (32–91 deltas for a 5-word line). The WAV default applies to **unary** requests only, which is why nSpeech asks for `audio/l16` explicitly on the batch path.

### Error Responses

```json
{
  "error": {
    "code": 400,
    "message": "Invalid voice name: InvalidVoiceName",
    "status": "INVALID_ARGUMENT"
  }
}
```

Common errors (observed 2026-11-08):

- `400 "Speech metadata is not supported for this model."` — `speech_metadata` annotations on 3.1 preview
- `400 "Audio MIME type AUDIO_L16 is not supported for models/…3.1-flash-tts-preview"` — `response_format.mime_type: "audio/l16"` on 3.1
- `400 "Speech annotations are not supported for model 'gemini-2.5-pro-preview-tts'."`
- `404 "The voice was not found or the caller does not have permission to access it."` — unknown `voice_...`, reported by nSpeech as `voice_not_found`
- `404 "Model not found"` — unknown model, reported as `model_not_found`. The code is decided from the provider's own message; since custom voices exist, a 404 no longer implies a bad model.
- `500` — model randomly returned text tokens instead of audio (rare, retry)

---

## 2. Voices

### 2.1 Studio voices (30, featured)

| Voice | Character | Voice | Character | Voice | Character |
|-------|-----------|-------|-----------|-------|-----------|
| Zephyr | Bright | Puck | Upbeat | Charon | Informative |
| Kore | Firm | Fenrir | Excitable | Leda | Youthful |
| Orus | Firm | Aoede | Breezy | Callirrhoe | Easy-going |
| Autonoe | Bright | Enceladus | Breathy | Iapetus | Clear |
| Umbriel | Easy-going | Algieba | Smooth | Despina | Smooth |
| Erinome | Clear | Algenib | Gravelly | Rasalgethi | Informative |
| Laomedeia | Upbeat | Achernar | Soft | Alnilam | Firm |
| Schedar | Even | Gacrux | Mature | Pulcherrima | Forward |
| Achird | Friendly | Zubenelgenubi | Casual | Vindemiatrix | Gentle |
| Sadachbia | Lively | Sadaltager | Knowledgeable | Sulafat | Warm |

These are what `GET /v1/voices?engine=gemini` returns, and they are listed case-sensitively.

### 2.2 Extended Voice Library — 2 114 prebuilt voices

`GET /v1beta/voices` returns the project's custom voices (newest first) followed by prebuilt catalogue voices. Measured 2026-11-08: **2 114 prebuilt** entries, each carrying `id`, `display_name`, `language_code`, `region_code`, `accent`, `persona`, `gender`, `pitch`, `context` and `description`; paginated (`page_size` default 50, max 1000, `next_page_token`); filters combine with `AND` across parameters and `OR` within one.

Library ids are **lowercase** where the studio list capitalises (`achernar` vs `Achernar`). Both synthesise — verified — and nSpeech matches Gemini catalogue ids case-insensitively, so either form is accepted.

**Not folded into `/v1/voices`.** 2 114 entries would bury the 30 studio voices, and `/v1/voices` has no language/accent parameters to filter with. The library has its own filtered route — `GET /v1/voices/library?engine=gemini&language=de-DE&gender=male` — and the dashboard's voice page browses it. Any library id also works directly as `voice`.

> The library is the only way to pick a Gemini voice *by language and accent* rather than by trial — `language_code`, `region_code` and `accent` are on every entry.

### 2.3 Custom voices — design, replication, remixing (3.8 only)

Three ways to get a `voice_...` id, all through `POST /v1beta/voices`:

| Type | Input | Output |
|---|---|---|
| `prompted` — **Voice design** | a natural-language description | persistent `voice_...` + `sample_audio` WAV |
| `replicated` — **Voice replication** | `source_audio` (10–30 s of the speaker) **and** `consent_audio` (the same speaker reciting a fixed consent sentence) | `voice_...` (`store: true`) or `voicekey_...` (`store: false`) |
| `prompted` with `base_voice` — **Voice remixing** | an existing `voice_...` as the base | a new independent `voice_...` |

Constraints, from Google's docs (2026-11-08):

- **Paid tier required** for replication (Tier 1+). No allowlist.
- Both recordings must be authentic human audio from the **same adult speaker**; synthetic speech, or audio carrying SynthID/C2PA watermarks, is rejected during verification. 24 kHz mono 16-bit WAV is recommended.
- **Replication cannot port a synthetic voice.** It reproduces a real person who can consent; a voice designed or cloned in another provider (ElevenLabs, F5, MiniMax) has no human behind it, and rendering one to supply as `source_audio` produces exactly the audio the check rejects. For an invented persona use **Voice design** instead — same character, described in prose — which is the direct analogue of ElevenLabs Voice Design. For a speaker who is real, record them.
- **The consent recording must recite Google's statement verbatim** — one of the 30 documented locales, e.g. `de-DE`: *"Ich bin der Eigentümer dieser Stimme und bin damit einverstanden, dass Google diese Stimme zur Erstellung eines synthetischen Stimmmodells verwendet."*
- **There is no transcript field.** Verified 2026-11-08: `consent_transcript`, `transcript` and `consent_phrase` at `voice.replicated`, and `transcript`/`text` inside `consent_audio`, are all rejected with `Unknown parameter` — the accepted shape is `{mime_type, data}` and nothing else. Consent is proven by the audio, so it cannot be supplied as text.
- **Record both clips on the same microphone in the same acoustic setting** — Google's own best-practice note, because the speaker-verification check compares them.
- `store: true` — max **200 voices per project** (shared with design voices), **1-year sliding TTL** reset by use. `store: false` — client-managed `voicekey_...`, **fixed 7-day TTL**, renew by recreating.
- All synthesised audio carries a SynthID watermark.
- Management is `GET /v1beta/voices/{id}` and `DELETE /v1beta/voices/{id}`; `GET /v1beta/voices?type=replicated` lists them.
- Synthesis uses the id exactly like a studio voice: `speech_config: [{voice: "voice_..."}]`.

Reachability on this project, probed 2026-11-08: `POST /v1beta/voices` answered `400 "source_audio data is empty."` — a **payload validation** error, so the endpoint is callable here without a tier rejection.

**nSpeech surface** — nothing is written to disk; these are remote resources:

| nSpeech | Gemini call |
|---|---|
| `POST /v1/voices/clone?engine=gemini` (multipart `audio` + `consent_audio`) | `POST /v1beta/voices` `type: replicated` |
| `POST /v1/voices/design?engine=gemini` (JSON `prompt`, optional `base_voice`) | `POST /v1beta/voices` `type: prompted` |
| `GET /v1/voices` | studio 30 + `GET /v1beta/voices` (custom only) |
| `GET /v1/voices/library?engine=gemini&language=de-DE` | `GET /v1beta/voices?type=prebuilt` + filters |
| `GET /v1/voices/consent-phrases?engine=gemini` | nSpeech's own table — 10 locales, verbatim from Google |
| `DELETE /v1/voices/{voice_...}?engine=gemini` | `DELETE /v1beta/voices/{id}` |

`POST /v1/voices/preview` answers **`501 preview_not_supported`**: a preview would create a real voice resource, and a `store: false` key cannot be deleted — it survives its 7-day TTL. Create, then preview from the list; a designed voice also returns a free `sample_audio` WAV, which nSpeech forwards as a data URI.

---

## 3. Prompt Engineering (Style Control)

This is what makes Gemini TTS unique. Instead of parameter sliders for stability, expressiveness, etc., you control style through natural language.

### 3.1 Gemini 3.8 — separate sustained delivery from point-in-time events

Google splits style by scope, and mixing the two is the mistake the migration guide leads with:

| Scope | Where | Examples |
|---|---|---|
| **Turn-level** (sustained across the turn) | `speech_metadata.style` | `"angry tone"`, `"speaking rapidly"`, `"out of breath"`, `"whispers"`, `"sarcastic"` |
| **Point-in-time** (at a specific word) | Inline in `text`, angle brackets | `<cough>`, `<sigh>`, `<breath>`, `<short pause>`, `<long pause>` |

```json
{"type": "text", "text": "<sigh> Alright. <short pause> What I mean is -- it's complicated.",
 "annotations": [{"type": "speech_metadata", "style": "tired and reluctant"}]}
```

Angle brackets are what 3.8 documents; the bracket tags below are the *pre-3.8* convention and remain the mechanism there. nSpeech maps `extra_body.emotion` to a style phrase on 3.8 (`happy → "cheerful and friendly"`, `whisper → "whispering"`, …) and to `[tags]` on older models, so the same nSpeech field works on both.

### 3.2 Pre-3.8 models — audio tags and the director's notes prompt

Inline modifiers placed directly in the text. Use English tags even for non-English transcripts:

| Tag | Effect |
|-----|--------|
| `[whispers]` | Whispered delivery |
| `[shouting]` | Loud, intense delivery |
| `[excitedly]` | Enthusiastic tone |
| `[bored]` | Flat, uninterested delivery |
| `[sarcastically]` | Ironic/sarcastic tone |
| `[very fast]` / `[very slow]` | Pace control |
| `[laughs]` | Laughter |
| `[gasp]` | Sharp intake of breath |
| `[sighs]` | Audible sigh |
| `[crying]` | Tearful delivery |
| `[cough]` | Cough interjection |
| `[like a cartoon dog]` | Character voice — anything creative |

Tags can be combined: `[sarcastically, one painfully slow word at a time] text`

### Prompt Structure (The "Director" Approach, pre-3.8)

A well-crafted prompt has these components:

- **Audio Profile** — character name, role, archetype
- **Scene** — physical environment, mood, "vibe"
- **Director's Notes** — style, pacing, accent
- **Transcript** — the actual text to speak

Example full prompt:

```
# AUDIO PROFILE: Jaz R. — "The Morning Hype"

## THE SCENE: The London Studio
It's 10PM in a glass-walled studio overlooking the moonlit London skyline.
The red "ON AIR" tally light is blazing. Jaz is standing, bouncing to a
thumping backing track.

### DIRECTOR'S NOTES
Style: "Vocal smile" — bright, sunny, explicitly inviting.
Dynamics: High projection without shouting. Punchy consonants.
Pace: Energetic, bouncing cadence, no dead air.
Accent: Brixton, London

#### TRANSCRIPT
Yes, massive vibes in the studio! You are locked in and it is absolutely
popping off in London right now. Turn this up!
```

### Prompting Tips

- Add a preamble like `"Say cheerfully:"` to trigger speech synthesis (vague prompts may be rejected or read aloud)
- Match the voice to the desired style (Enceladus for breathy/soft, Puck for upbeat, Kore for firm)
- Don't overspecify — leave room for the model to act
- Align "who is saying it" with "what is said" and "how it is being said"

---

## 4. Supported Languages

The model auto-detects input language. **80+ languages** supported — far more than any other provider. Full list on [Google's page](https://ai.google.dev/gemini-api/docs/speech-generation#supported-languages).

Major languages include: English, Chinese (Mandarin), Japanese, Korean, French, German, Spanish, Portuguese, Arabic, Hindi, Russian, Italian, Turkish, Vietnamese, Thai, Polish, Dutch, Romanian, and many more.

For best results with audio tags, use English tags even in non-English transcripts.

---

## 5. Limitations

- **No speed parameter.** Control pace via `speech_metadata.style` (3.8) or audio tags (pre-3.8).
- **No output format selection.** Base64 audio: headerless `audio/l16` on streaming for every model, and on unary for 3.1/2.5; `audio/wav` is the **unary default on 3.8** unless `response_format.mime_type` asks otherwise. Transcoding is handled by nSpeech's ffmpeg layer.
- **8 192 input / 16 384 output tokens** per request (`GET /v1beta/models`, 2026-11-08). nSpeech chunks at 4 800 chars.
- **Streaming:** every registered model, including both 3.8 models. The 2.5-series models are not registered and are batch-only.
- **Multi-speaker** is limited to **2 prebuilt voices** per request. Custom (`voice_...`) and replicated voices must be synthesized per turn.
- **Voice storage:** 200 custom voices per project (design + replication share the cap), 1-year sliding TTL for `store: true`, fixed 7-day TTL for `store: false` `voicekey_...`.
- **Quality drift:** Outputs longer than a few minutes may degrade. Split long text into chunks.
- **Random 500 errors:** Model occasionally returns text tokens instead of audio (~1% of requests). Implement retry logic.
- **Voice inconsistency:** Model output may not always strictly match the selected speaker voice. Align the style with the voice character.

---

## nSpeech Integration Notes

### PCM path

```
POST /v1beta/interactions
x-goog-api-key: KEY
{"model":"gemini-3.8-flash-tts","input":[{"type":"user_input","content":[{"type":"text","text":"...","annotations":[{"type":"speech_metadata","style":"..."}]}]}],"response_format":{"type":"audio"},"stream":true,"generation_config":{"speech_config":[{"voice":"Kore"}]}}
→ text/event-stream with step.delta events (audio/l16) → decode base64 → Readable → ffmpeg transcode → MP3/Opus/AAC → client
```

### API shape differences

| OpenAI field | Gemini mapping |
|-------------|---------------|
| `model` | Body field. Slugs in `server/cloud/registry.js`; `gemini` alone means the default model. |
| `input` | `input[0].content[0].text`. 3.8: verbatim transcript. Pre-3.8: wrapped with `Say:` plus director's notes. |
| `voice` | `speech_config[0].voice` — studio name, library id, or `voice_...` |
| `speed` | Not supported — use `speech_metadata.style` (3.8) or `[very fast]`/`[very slow]` tags |
| `response_format` | Always PCM — nSpeech transcodes |
| `instructions` | 3.8: folded into `speech_metadata.style`. Pre-3.8: prepended to `input` as director's notes. |
| `extra_body.emotion` | 3.8: mapped to a style phrase. Pre-3.8: mapped to `[tag]`. |
| `extra_body` | Maps to `generation_config` and prompt enrichment |

### What to skip for now

- **Multi-speaker** — not relevant for nSpeech's single-voice use case. Can be exposed via `extra_body.speakers` later.
- **Streaming** — only on 3.1 model. Start with batch, add streaming later.
- **Prompt builder** — too complex for a simple dashboard. Users write raw prompts.
