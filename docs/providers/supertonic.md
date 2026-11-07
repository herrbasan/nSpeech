# Supertonic — Local TTS Engine

**Model:** [Supertonic 3](https://huggingface.co/supertone-oss-archive/supertonic-3) by Supertone
**Architecture:** SupertonicTTS — speech autoencoder + flow-matching text-to-latent + Length-Aware RoPE cross-attention
**Parameters:** ~99 M across the four public ONNX graphs
**License:** MIT (code), OpenRAIL-M (weights)
**Inference:** ONNX Runtime, CPU only (`CPUExecutionProvider`)
**Canonical repo:** [supertone-oss-archive/supertonic](https://github.com/supertone-oss-archive/supertonic) — **archived, no further development**
**Output:** 44.1 kHz s16 mono (nSpeech resamples to the 24 kHz worker contract)
**Voices:** 10 fixed speaker styles (`F1`–`F5`, `M1`–`M5`), no cloning
**Languages:** 31, plus `na` (language-agnostic)

> Supertonic is an on-device TTS system built around four small ONNX graphs. It needs no GPU and no network at synthesis time, starts in well under a second, and speaks 31 languages from one checkpoint — the widest language coverage in nSpeech's local set, and the only local engine producing 44.1 kHz audio.
>
> **Everything below was verified against the archived artifacts, not the marketing page.** Where a number is ours it is labelled with a date.

---

## Archive status

The repository was archived after a July 2026 service notice; the hosted Voice Builder closed on **2026-08-31**. Source and weights were moved to the `supertone-oss-archive` organisation:

| Artifact | Location |
|----------|----------|
| Source code | `github.com/supertone-oss-archive/supertonic` |
| Supertonic 3 weights | `huggingface.co/supertone-oss-archive/supertonic-3` |
| Supertonic 2 weights | `huggingface.co/supertone-oss-archive/supertonic-2` |
| Supertonic 1 weights | `huggingface.co/supertone-oss-archive/supertonic` |
| Python SDK | `github.com/supertone-oss-archive/supertonic-py` |

Consequences that matter operationally:

- **No upstream fixes.** A bug found here stays found.
- **The `supertonic` PyPI package is not used.** Its auto-download path still resolves the retired `Supertone` HF namespace. nSpeech fetches the pinned revision itself (`scripts/fetch-supertonic.py`) and runs the graphs directly.
- **No new custom voices.** Voice cloning lived in the hosted Voice Builder, not in the weights.

nSpeech pins HF revision `aafc6e32416a594460b32413efc49d7fe4ce6d46`.

---

## Model files

16 files, 382 MB, at `venv/supertonic/models/supertonic-3/`:

| File | Size | Role |
|------|------|------|
| `onnx/text_encoder.onnx` | 34.7 MB | text → conditioning embedding (consumes `style_ttl`) |
| `onnx/duration_predictor.onnx` | 3.5 MB | predicts utterance duration (consumes `style_dp`) |
| `onnx/vector_estimator.onnx` | 244.7 MB | flow-matching denoiser, `total_step` iterations |
| `onnx/vocoder.onnx` | 96.7 MB | latent → 44.1 kHz waveform |
| `onnx/tts.json` | 8 KB | sample rate, chunk sizes, latent dims |
| `onnx/unicode_indexer.json` | 277 KB | code-point → token id table (array indexed by code point) |
| `voice_styles/*.json` | 290 KB each | 10 speaker styles, `style_ttl` + `style_dp` tensors |

`tts.json` states what the pipeline needs: `ae.sample_rate = 44100`, `ae.base_chunk_size = 512`, `ttl.chunk_compress_factor = 6`, `ttl.latent_dim = 24`.

---

## Pipeline

One utterance, four graphs:

```
text ──► UnicodeProcessor ──► text_ids, text_mask
                                    │
              ┌─────────────────────┴──────────────────────┐
              ▼                                            ▼
   duration_predictor(style_dp)                 text_encoder(style_ttl)
              │ duration                            │ text_emb
              ▼                                     │
   gaussian latent (dim 144, len ⌈dur·44100/3072⌉) ◄─┘
              │
              ▼  total_step × vector_estimator(current_step, total_step)
           latent ──► vocoder ──► 44.1 kHz wav
```

Details that are easy to get wrong:

- **Language is text, not an input.** The processor wraps the sentence in literal `<de>…</de>` tags. There is no language tensor; an unknown code is rejected by the processor, and `na` is a real tag the model was trained with.
- **`speed` divides the predicted duration.** It changes the latent length, so it is a pacing control, not a playback rate.
- **The initial latent is fresh noise per call** (`np.random.randn`). The release exposes no seed, so the same text is never byte-identical twice.
- **`total_step` trades time for detail linearly.** Only the vector estimator loops; the encoder and vocoder run once.
- **44.1 kHz output.** nSpeech resamples by 80/147 (an exact rational ratio) to the 24 kHz worker contract.

---

## Voices

Ten fixed styles, five male and five female, shipped as JSON. They are not language-specific: every style speaks all 31 languages.

| Style | Style |
|-------|-------|
| `M1`, `M2`, `M3`, `M4`, `M5` | `F1`, `F2`, `F3`, `F4`, `F5` |

A style file holds two float tensors and nothing else — no name, no language metadata, no reference audio. `voice_id` is the filename, and nSpeech lists both `voice_styles/` (the snapshot) and `venv/supertonic/voices/` (yours), so a JSON dropped in either becomes a selectable voice immediately.

**Cloning does not exist in the open weights.** Turning a recording into a style needs a speaker encoder; the four published graphs contain none, and the hosted Voice Builder that did it closed on **2026-08-31** (`supertonic.supertone.ai` now answers 404 in full). nSpeech therefore exposes the ten built-ins plus any imported style, answers `501 cloning_not_supported` to `POST /v1/voices/clone` *before* writing the upload, and treats an unknown voice id as `404 voice_not_found`.

Third-party style collections exist and import as-is — `scripts/fetch-supertonic-voices.py` pulls the two public ones:

- `superclonica-tts/supertonic-voices` — 8 character impressions (Ciri, Gollum, Billy Butcher, Trevor Philips, Dark Willow, Maya, Valera the Gummy Bear, Brainrot). Free catalogue; character voices are impressions, not the actors.
- `ivan23456-super/supertonic3-trained-voice-styles` — 5 trained styles (Alisa, Babka, GLaDOS, Irina, Maxim), **CC BY-NC 4.0**, i.e. non-commercial only. `Putin.json` from that repo is deliberately not fetched: a real public figure, and OpenRAIL-M forbids impersonation without consent.

**Imported styles are mastered far hotter than the shipped ones.** Measured 2026-11-05 on the 13 downloads: built-in styles peak 0.40–0.57, imported styles 0.84–1.50 (five exceed 1.0). `audio_formats._soft_limit` does not guarantee output ≤ 1.0 — a 1.5 peak comes back at 1.14 — so the int16 cast would overflow and distort. The adapter applies the same 0.95 peak limiter F5 uses (`_limit_peak`), after which every imported style measures ≤ 0.95 and the built-ins are untouched.

---

## Language

31 codes are accepted, plus `na`:

`ar` `bg` `cs` `da` `de` `el` `en` `es` `et` `fi` `fr` `hi` `hr` `hu` `id` `it` `ja` `ko` `lt` `lv` `nl` `pl` `pt` `ro` `ru` `sk` `sl` `sv` `tr` `uk` `vi`

`extra_body.language` maps onto the tag directly. Anything else is a `400` — the processor would otherwise write a tag the model never saw. In nSpeech, an omitted `language` becomes `na` (the model's own agnostic mode) rather than a guess: Supertonic knows more languages than nSpeech's detector does.

---

## Parameters

| `extra_body` | Default | Effect |
|--------------|---------|--------|
| `total_step` | 8 | Flow-matching iterations. 4 / 8 / 16 / 32 → ~11x / ~6x / ~3x / ~1.6x real-time on the measuring box. |
| `language` | `na` | Language tag. See above. |
| `speed` (top-level) | 1.05 | Duration divisor. 0.8 renders 25 % longer, 1.3 about 24 % shorter. |
| `clean` | — | nSpeech pre-pass, as for every engine. |
| `batch` | false | nSpeech transport flag — no engine meaning. |

`seed` is accepted by the API and **ignored**: the release has no seed input, so output is not reproducible across identical requests.

### Expression tags

Ten inline tags are supported in the text, e.g. `<laugh>`, `<breath>`, `<sigh>`. They are written into the input and removed by nothing — the tag text is consumed by the model. nSpeech passes text through unchanged, so a client that wants them sends them verbatim. No nSpeech parameter exists for this; it is plain text.

---

## nSpeech measurements

Measured 2026-11-05 on a Ryzen 9 5950X (16C/32T), ONNX Runtime 1.23.1, `intra_op_num_threads = 8`.

| Configuration | Real-time factor | Time to first audio |
|---|---|---|
| 4 steps | 8.7–11.5x | 0.8–1.0 s |
| 8 steps (default) | 5.0–6.1x | 1.5–1.9 s |
| 16 steps | 2.5–3.2x | 2.9–3.6 s |
| 32 steps | 1.25–1.6x | 5.8–7.3 s |

> Ranges, not point estimates: repeat runs on the same box varied by ~20 % with incidental desktop load, and time-to-first-audio moves with it. The low end is a loaded machine, the high end a quiet one.

- **Model load:** 0.6 s (four sessions, 382 MB).
- **Thread count:** quieter runs put 8 threads ahead of ONNX's default (one per physical core) — 6.97x vs 6.12x at 8 steps — while 32 threads is always worse (4.99x quiet, 4.09x loaded). Under background load the 8-vs-default gap disappears (4.89x vs 4.90x). `NSPEECH_SUPERTONIC_THREADS` overrides; the adapter defaults to `min(8, cpu_count)`.
- **Chunking:** the adapter targets ~200-character sentence groups; 660 characters → 4 chunks, 705 German characters → 4 chunks. Time to first audio is one chunk, not one document.
- **Edge silence:** every chunk arrives with ~600 ms of leading and ~700–800 ms of trailing silence. Left alone, back-to-back chunks would carry ~1.3 s of dead air at each join plus 600 ms before the first word, so the adapter trims to a 20 ms head guard and 250 ms tail (RMS < 0.008 over 20 ms windows — the thresholds measured in `server/dialogue-audio.js`).
- **Word error rate** (faster-whisper large-v3 int8 round trip over 18 renders, prose only): 0–3.3 %, with no repeats or skipped phrases on 38–75 second renders. Step count made no consistent difference (4/8/16/32 steps: 1.6–3.3 %).
- **Language tag:** `na` scored 0.4 % mean vs 0.8 % for an explicit `en`/`de` tag on the same texts — inside the noise of a 122-word sample. `na` renders ~5 % longer audio.
- **Numbers and telephony strings are the weak spot.** The archive's own comparison claims correct reading of `$5.2M`, `(212) 555-0142 ext. 402` and `30kph`; the round trip read back `"5 2 ml"`, `"x for order 2"` and `"30k fee"` for the English set, and the German phone number as the wrong digits. Some of that is ASR artefact rather than synthesis, and separating the two needs an ear — treat number-heavy text as unverified.
- **No repeat/skip failures were observed** on any render, including the 75-second German case.

---

## Integration notes

- **Residency:** `gpu: false` in `registry.json` — like Kokoro, it survives GPU engine switches and never consumes VRAM. Two CPU residents (Kokoro + Supertonic) both fit alongside F5 in the 4–6 GB TTS budget, because neither uses the GPU at all.
- **Startup:** `health_check_timeout_ms` is 60 s, well above the measured 0.6 s load; the value exists so a cold disk read cannot race the default.
- **Threads:** `NSPEECH_SUPERTONIC_THREADS` overrides the thread count; the adapter defaults to `min(8, cpu_count)`.
- **Text encoding failures are loud:** a character with no entry in `unicode_indexer.json` raises `ValueError` naming the code point instead of being fed to the model as an invalid id.
- **Cloning is refused at the adapter, not at the UI:** `supports_cloning = False` makes the worker answer `501 cloning_not_supported` for clone and preview before the upload is written. Without that guard a clone attempt left a `<name>.wav` in the voice dir, which `voice-cache.js` lists as a cloned voice (this engine configures no sidecar rule) that could never synthesise.
- **Fetching weights:** `python scripts/fetch-supertonic.py` (also wired into `install.py install --engine supertonic`), which pins the archived revision.

---

## References

- [SupertonicTTS paper](https://arxiv.org/abs/2503.23108) — architecture, autoencoder, flow-matching text-to-latent
- [Length-Aware RoPE](https://arxiv.org/abs/2509.11084) — text/speech alignment in cross-attention
- [Archived weights](https://huggingface.co/supertone-oss-archive/supertonic-3)
- [Archived source](https://github.com/supertone-oss-archive/supertonic)
