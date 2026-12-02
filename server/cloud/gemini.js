/**
 * Gemini / Google Generative Language cloud TTS adapter.
 *
 * Implements the same streaming PCM contract as WorkerProcess so the
 * API handlers (speech.js, voices.js) don't know the difference.
 *
 * Gemini API reference: docs/providers/gemini.md
 *
 * PCM contract: returns raw s16le 24kHz mono bytes via Node Readable.
 * Node's pipePcmToClient handles PCM→MP3/Opus/AAC transcode.
 *
 * Gemini TTS is fundamentally different from other providers: it is an
 * LLM that generates audio tokens from a prompt. Style control is
 * natural language (director's notes, scene descriptions, inline audio tags).
 *
 * Two generations are registered and they are NOT interchangeable:
 *   gemini-3.8-flash-tts / -flash-lite-tts  text is a verbatim transcript;
 *     sustained delivery goes in `speech_metadata.style`; unary defaults to WAV.
 *   gemini-3.1-flash-tts-preview  the legacy "director's notes + Say:" prompt;
 *     rejects speech_metadata; unary defaults to headerless l16.
 * See MODEL_CAPS for the probed differences.
 *
 * Voice replication (`POST /v1beta/voices`) and the Extended Voice Library
 * (`GET /v1beta/voices`, 2 114 prebuilt voices with language/accent metadata)
 * exist on 3.8 but are not wired into nSpeech yet — see docs/providers/gemini.md.
 */

import { Readable } from 'node:stream';
import { logger } from '../logger.js';
import { upstreamError, providerMessage } from './errors.js';
import { WorkerError } from '../engine/worker.js';

const log = logger.child('cloud.gemini');

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-3.8-flash-tts';

/**
 * Google's verbatim consent statements, by locale. The recording must recite one
 * of these EXACTLY.
 *
 * There is no transcript field to supply instead — verified 2026-11-08:
 * `consent_transcript`, `transcript` and `consent_phrase` at `voice.replicated`,
 * and `transcript`/`text` inside `consent_audio`, are all rejected with
 * `Unknown parameter`. The accepted shape is `{mime_type, data}` and nothing
 * else, so consent is proven by the audio itself.
 *
 * Google documents 30 locales; these are the ones nSpeech surfaces.
 * `GET /v1/voices/consent-phrases` serves this same table so the dashboard never
 * keeps a second copy of wording that must match character for character.
 */
export const CONSENT_PHRASES = {
  'de-DE': 'Ich bin der Eigentümer dieser Stimme und bin damit einverstanden, dass Google diese Stimme zur Erstellung eines synthetischen Stimmmodells verwendet.',
  'en-US': 'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.',
  'en-GB': 'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.',
  'fr-FR': "Je suis le propriétaire de cette voix et j'autorise Google à utiliser cette voix pour créer un modèle de voix synthétique.",
  'es-ES': 'Soy el propietario de esta voz y doy mi consentimiento para que Google la utilice para crear un modelo de voz sintética.',
  'it-IT': 'Sono il proprietario di questa voce e acconsento che Google la utilizzi per creare un modello di voce sintetica.',
  'nl-NL': 'Ik ben de eigenaar van deze stem en ik geef Google toestemming om deze stem te gebruiken om een synthetisch stemmodel te maken.',
  'pl-PL': 'Jestem właścicielem tego głosu i wyrażam zgodę na wykorzystanie go przez Google w celu utworzenia syntetycznego modelu głosu.',
  'pt-BR': 'Eu sou o proprietário desta voz e autorizo o Google a usá-la para criar um modelo de voz sintética.',
  'ru-RU': 'Я являюсь владельцем этого голоса и даю согласие Google на использование этого голоса для создания модели синтетического голоса.',
};

/** What the dashboard shows first — the operator's language. */
export const DEFAULT_CONSENT_LOCALE = 'de-DE';

/** Container sniff for the two formats Google accepts for replication clips. */
function sniffVoiceMime(buf) {
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') {
    return 'audio/wav';
  }
  if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'ID3') return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return null;
}
const API_REVISION = '2026-05-20';

/**
 * Static voice list — Gemini has no voices endpoint.
 * Names are case-sensitive and must match exactly.
 */
const GEMINI_VOICES = [
  { voice_id: 'Zephyr', name: 'Zephyr', character: 'Bright' },
  { voice_id: 'Puck', name: 'Puck', character: 'Upbeat' },
  { voice_id: 'Charon', name: 'Charon', character: 'Informative' },
  { voice_id: 'Kore', name: 'Kore', character: 'Firm' },
  { voice_id: 'Fenrir', name: 'Fenrir', character: 'Excitable' },
  { voice_id: 'Leda', name: 'Leda', character: 'Youthful' },
  { voice_id: 'Orus', name: 'Orus', character: 'Firm' },
  { voice_id: 'Aoede', name: 'Aoede', character: 'Breezy' },
  { voice_id: 'Callirrhoe', name: 'Callirrhoe', character: 'Easy-going' },
  { voice_id: 'Autonoe', name: 'Autonoe', character: 'Bright' },
  { voice_id: 'Enceladus', name: 'Enceladus', character: 'Breathy' },
  { voice_id: 'Iapetus', name: 'Iapetus', character: 'Clear' },
  { voice_id: 'Umbriel', name: 'Umbriel', character: 'Easy-going' },
  { voice_id: 'Algieba', name: 'Algieba', character: 'Smooth' },
  { voice_id: 'Despina', name: 'Despina', character: 'Smooth' },
  { voice_id: 'Erinome', name: 'Erinome', character: 'Clear' },
  { voice_id: 'Algenib', name: 'Algenib', character: 'Gravelly' },
  { voice_id: 'Rasalgethi', name: 'Rasalgethi', character: 'Informative' },
  { voice_id: 'Laomedeia', name: 'Laomedeia', character: 'Upbeat' },
  { voice_id: 'Achernar', name: 'Achernar', character: 'Soft' },
  { voice_id: 'Alnilam', name: 'Alnilam', character: 'Firm' },
  { voice_id: 'Schedar', name: 'Schedar', character: 'Even' },
  { voice_id: 'Gacrux', name: 'Gacrux', character: 'Mature' },
  { voice_id: 'Pulcherrima', name: 'Pulcherrima', character: 'Forward' },
  { voice_id: 'Achird', name: 'Achird', character: 'Friendly' },
  { voice_id: 'Zubenelgenubi', name: 'Zubenelgenubi', character: 'Casual' },
  { voice_id: 'Vindemiatrix', name: 'Vindemiatrix', character: 'Gentle' },
  { voice_id: 'Sadachbia', name: 'Sadachbia', character: 'Lively' },
  { voice_id: 'Sadaltager', name: 'Sadaltager', character: 'Knowledgeable' },
  { voice_id: 'Sulafat', name: 'Sulafat', character: 'Warm' },
];

/** Map nSpeech emotion values to legacy inline tags (pre-3.8 models). */
const EMOTION_TAGS = {
  happy: '[excitedly]',
  sad: '[sadly]',
  angry: '[shouting]',
  fearful: '[scared]',
  disgusted: '[disgusted]',
  surprised: '[surprised]',
  calm: '[calmly]',
  whisper: '[whispers]',
  fluent: '[smoothly]',
};

/**
 * The same emotions as natural-language delivery phrases, for models that take
 * `speech_metadata.style` instead of inline tags.
 */
const EMOTION_STYLES = {
  happy: 'cheerful and friendly',
  sad: 'sad and downcast',
  angry: 'angry',
  fearful: 'frightened and hesitant',
  disgusted: 'disgusted',
  surprised: 'surprised',
  calm: 'calm and relaxed',
  whisper: 'whispering',
  fluent: 'smooth and fluent',
};

/**
 * Per-model capability flags, all probed against the live API on 2026-11-08
 * (scripts/probe-gemini-models.js, -stream-deltas.js, -voices-live.js). The two
 * generations differ in ways that silently corrupt output if assumed equal:
 *
 *   speechMetadata — 3.8 accepts `annotations: [{type:'speech_metadata'}]`;
 *     3.1 answers `400 "Speech metadata is not supported for this model."`
 *   transcriptOnly — on 3.8 the text IS the transcript, so anything prepended is
 *     spoken: "Say: Hello there." renders 28 % longer than "Hello there.", and a
 *     director's note before it renders 2.7x longer. Pre-3.8 models take the
 *     "director's notes + Say:" prompt shape instead.
 *   l16Unary — asking 3.8 for `audio/l16` yields headerless PCM; without it a
 *     unary response is a full WAV container (verified: `audio/wav`, body starts
 *     "RIFF"), whose header would land mid-stream in the s16le pipe. 3.1 rejects
 *     the field (`"Audio MIME type AUDIO_L16 is not supported"`) but defaults to
 *     headerless l16 anyway.
 */
const MODEL_CAPS = {
  'gemini-3.8-flash-tts': {
    speechMetadata: true, transcriptOnly: true, l16Unary: true, streaming: true,
  },
  'gemini-3.8-flash-lite-tts': {
    speechMetadata: true, transcriptOnly: true, l16Unary: true, streaming: true,
  },
  'gemini-3.1-flash-tts-preview': {
    speechMetadata: false, transcriptOnly: false, l16Unary: false, streaming: true,
  },
};

/**
 * Capabilities for a model id, by generation prefix. An unregistered model named
 * through `extra_body.model` gets the conservative legacy shape and a warning:
 * assuming "3.8-style" for an unknown model is how spoken director's notes ship.
 */
function capsFor(model) {
  const caps = MODEL_CAPS[model];
  if (caps) return caps;
  if (/-3\.8-/.test(model)) {
    return { speechMetadata: true, transcriptOnly: true, l16Unary: true, streaming: true };
  }
  log.warn('Gemini model has no recorded capabilities — assuming the pre-3.8 prompt shape', { model });
  return { speechMetadata: false, transcriptOnly: false, l16Unary: false, streaming: true };
}

/**
 * Build the Gemini prompt from nSpeech fields — the pre-3.8 shape.
 * Gemini performs best with a clear "Say..." preamble and director-style notes.
 */
function buildPrompt(text, instructions, emotion) {
  const parts = [];

  if (instructions) {
    parts.push(instructions.trim());
  }

  if (emotion && EMOTION_TAGS[emotion]) {
    parts.push(`Deliver with this quality: ${EMOTION_TAGS[emotion]}`);
  } else if (emotion) {
    parts.push(`Deliver with this quality: [${emotion}]`);
  }

  // Always end with a clear "Say:" directive so the model synthesizes speech.
  parts.push(`Say: ${text.trim()}`);

  return parts.join('\n\n');
}

/**
 * Build the `input` array of an Interaction request.
 *
 * On 3.8 (`transcriptOnly`) the text is passed verbatim and sustained delivery
 * moves to `speech_metadata.style`; nothing may be prepended to the transcript.
 * On pre-3.8 models the director's-note prompt is the only style mechanism, so
 * it stays exactly as it was.
 *
 * @param {string} text
 * @param {object} caps — from {@link capsFor}
 * @param {{instructions?: string, emotion?: string}} style
 * @returns {object[]}
 */
export function buildInput(text, caps, { instructions, emotion } = {}) {
  if (!caps.transcriptOnly) {
    return [{ type: 'user_input', content: [{ type: 'text', text: buildPrompt(text, instructions, emotion) }] }];
  }

  const style = [instructions?.trim(), emotion ? (EMOTION_STYLES[emotion] ?? emotion) : null]
    .filter(Boolean)
    .join(', ');

  const content = { type: 'text', text: text.trim() };
  if (style) content.annotations = [{ type: 'speech_metadata', style }];

  return [{ type: 'user_input', content: [content] }];
}

/**
 * Turn an upstream failure into the nSpeech error contract.
 *
 * The 404 code is decided from the provider's own words, not assumed: since
 * custom voices exist, a 404 on synthesis can mean either an unknown model or an
 * unknown `voice_...` id — measured 2026-11-08 as
 * `404 "The voice was not found or the caller does not have permission to
 * access it."` versus `404 "Model not found"`. Reporting a bad voice as
 * `model_not_found` sends the caller to the wrong place.
 */
function synthesisError(status, body) {
  if (status === 404) {
    const message = providerMessage(body);
    return upstreamError(status, body, 'Gemini TTS failed', /voice/i.test(message) ? 'voice_not_found' : 'model_not_found');
  }
  return upstreamError(status, body, 'Gemini TTS failed', 'model_not_found');
}

/**
 * Extract PCM audio from a Gemini Interaction response object.
 * Handles multiple response shapes:
 *   - output_audio.data
 *   - steps[].content[].data (with audio/* mime_type)
 *   - steps[].output_audio.data
 *
 * Only headerless `audio/l16` is accepted. A WAV container would put a RIFF
 * header into the s16le pipe, so it fails loudly instead — the adapter requests
 * l16 wherever the model supports it (see MODEL_CAPS), which is every
 * registered model.
 */
function _extractPcmFromResponse(data) {
  const chunks = [];

  if (data?.output_audio?.data) {
    chunks.push(Buffer.from(data.output_audio.data, 'base64'));
  }

  if (Array.isArray(data?.steps)) {
    for (const step of data.steps) {
      if (step.output_audio?.data) {
        chunks.push(Buffer.from(step.output_audio.data, 'base64'));
      }
      if (Array.isArray(step.content)) {
        for (const part of step.content) {
          if (!part.data) continue;
          if (!part.mime_type?.startsWith('audio/')) continue;
          if (!/audio\/l16/.test(part.mime_type)) {
            throw new Error(
              `Gemini returned ${part.mime_type}, which is not headerless PCM. ` +
              'Request response_format.mime_type "audio/l16", or the audio arrives wrapped in a container.'
            );
          }
          chunks.push(Buffer.from(part.data, 'base64'));
        }
      }
    }
  }

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  if (total === 0) return null;

  return Buffer.concat(chunks, total);
}

export class GeminiAdapter {
  /** Per-request char limit (approximate — Gemini has no documented hard limit). Used by chunking. */
  get maxChars() { return 4800; }

  constructor() {
    this._apiKey = null;
  }

  /**
   * Lazy-load the API key from process.env (set by config.js from .env).
   * Fails fast if missing — no fallback, no default.
   */
  _getApiKey() {
    if (this._apiKey) return this._apiKey;

    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      const err = new Error('GEMINI_API_KEY not set in .env. Get your key from https://aistudio.google.com/apikey');
      err.status = 503;
      err.type = 'service_unavailable';
      err.code = 'cloud_unavailable';
      throw err;
    }
    this._apiKey = key;
    return key;
  }

  /** Always ready — no model to load. */
  health() {
    try {
      this._getApiKey();
      return { status: 'ready' };
    } catch (err) {
      return { status: 'dead', error: err.message };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  generatePcmStream  —  core TTS method
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Generate speech and return a Readable stream of raw s16le 24kHz mono PCM.
   *
   * Streaming is the default on every registered model (3.8 Flash, 3.8 Flash-Lite,
   * 3.1 preview) and uses SSE `step.delta` events carrying headerless `audio/l16`
   * — the PCM contract exactly. Set extra_body.batch = true for one JSON body.
   *
   * @param {object} params
   * @param {string} params.text
   * @param {string} params.voice_name  — studio name, `voice_...` replicate, or an
   *   Extended Voice Library id (e.g. `achernar`)
   * @param {number} params.speed       — ignored (Gemini has no speed slider)
   * @param {string} [params.instruct_text]  — 3.8: `speech_metadata.style`; older: prompt preamble
   * @param {object} [params.extra_body]
   * @param {string} [params.model]     — model override
   * @returns {Promise<Readable>}
   */
  async generatePcmStream({ text, voice_name, speed, instruct_text, extra_body, model }) {
    const apiKey = this._getApiKey();
    const resolvedModel = model || DEFAULT_MODEL;
    const caps = capsFor(resolvedModel);
    const isBatch = extra_body?.batch === true;

    const body = {
      model: resolvedModel,
      input: buildInput(text, caps, { instructions: instruct_text, emotion: extra_body?.emotion }),
      // Unary 3.8 defaults to a WAV container; `audio/l16` is headerless PCM.
      response_format: caps.l16Unary && isBatch
        ? { type: 'audio', mime_type: 'audio/l16' }
        : { type: 'audio' },
      generation_config: {
        speech_config: [
          { voice: voice_name || 'Kore' },
        ],
      },
    };

    // Language: Gemini has no language field — extra_body.language is a
    // documented no-op. Surface it once instead of absorbing it silently.
    if (extra_body?.language) {
      log.warn('Gemini ignores extra_body.language (model auto-detects; no API field)', {
        requested: extra_body.language,
      });
    }

    log.info('Gemini generate', {
      model: resolvedModel,
      voice: body.generation_config.speech_config[0].voice,
      textLen: text.length,
      batch: isBatch,
      style: body.input[0]?.content?.[0]?.annotations?.[0]?.style ?? null,
      textPreview: (text || '').slice(0, 200) + ((text || '').length > 200 ? '...' : ''),
    });

    const url = `${BASE_URL}/interactions`;
    const fetchOpts = {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
        'Api-Revision': API_REVISION,
      },
      body: JSON.stringify(body),
    };

    // Streaming: body-level `stream: true` yields SSE `step.delta` audio blocks.
    if (caps.streaming && !isBatch) {
      fetchOpts.body = JSON.stringify({ ...body, stream: true });
      return this._generateStreaming({ url, fetchOpts });
    }

    return this._generateBatch({ url, fetchOpts });
  }

  async _generateBatch({ url, fetchOpts, attempt = 1 }) {
    const resp = await fetch(url, fetchOpts);

    if (!resp.ok) {
      const errText = await resp.text();
      log.error('Gemini TTS failed', { status: resp.status, body: errText.slice(0, 500) });

      // Retry once on 5xx flaky model errors.
      if (resp.status >= 500 && attempt === 1) {
        log.warn('Gemini TTS 5xx, retrying once', { status: resp.status });
        return this._generateBatch({ url, fetchOpts, attempt: attempt + 1 });
      }

      throw synthesisError(resp.status, errText);
    }

    const data = await resp.json();
    const pcmBuf = _extractPcmFromResponse(data);
    if (!pcmBuf) {
      throw new Error('Gemini TTS failed: no audio in response');
    }

    log.info('Gemini batch PCM', { bytes: pcmBuf.length });
    return Readable.from([pcmBuf]);
  }

  async _generateStreaming({ url, fetchOpts, attempt = 1 }) {
    const resp = await fetch(url, fetchOpts);

    if (!resp.ok) {
      const errText = await resp.text();
      log.error('Gemini streaming TTS failed', { status: resp.status, body: errText.slice(0, 500) });

      if (resp.status >= 500 && attempt === 1) {
        log.warn('Gemini streaming TTS 5xx, retrying once', { status: resp.status });
        return this._generateStreaming({ url, fetchOpts, attempt: attempt + 1 });
      }

      throw synthesisError(resp.status, errText);
    }

    const nodeStream = new Readable({ read() {} });
    this._pumpSseAudio(resp.body, nodeStream);
    return nodeStream;
  }

  /**
   * Pump SSE audio deltas from a web ReadableStream into a Node Readable.
   * Decodes base64 PCM chunks as they arrive so ffmpeg can transcode immediately.
   */
  async _pumpSseAudio(webStream, nodeStream) {
    const reader = webStream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let totalBytes = 0;

    const finish = (err) => {
      if (err) {
        nodeStream.destroy(err);
        return;
      }
      if (nodeStream.readable) {
        nodeStream.push(null);
      }
      log.info('Gemini streaming PCM', { bytes: totalBytes });
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          return;
        }

        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          const event = this._parseSseBlock(block);
          if (!event) continue;

          if (event.event_type === 'step.delta' && event.delta?.data && event.delta.mime_type?.startsWith('audio/')) {
            const pcm = Buffer.from(event.delta.data, 'base64');
            if (pcm.length) {
              totalBytes += pcm.length;
              nodeStream.push(pcm);
            }
          } else if (event.event_type === 'done' || event.event_type === 'interaction.completed' || event.event_type === 'step.stop') {
            finish();
            return;
          } else if (event.error) {
            finish(new Error(`Gemini streaming error: ${event.error.message || JSON.stringify(event.error)}`));
            return;
          }
        }
      }
    } catch (err) {
      finish(err);
    }
  }

  /**
   * Parse a single SSE event block into { event_type, ...parsedData }.
   * Returns null if the block contains no parseable data payload.
   */
  _parseSseBlock(block) {
    const lines = block.split('\n');
    let eventName = null;
    const dataLines = [];

    for (const line of lines) {
      if (line.startsWith('event: ')) {
        eventName = line.slice(7).trim();
      } else if (line.startsWith('data: ')) {
        dataLines.push(line.slice(6));
      }
    }

    if (!dataLines.length) return null;

    try {
      const data = JSON.parse(dataLines.join('\n'));
      return { event_type: eventName ?? data.event_type, ...data };
    } catch {
      return { event_type: eventName, raw: dataLines.join('\n') };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  Voice management
  //
  //  Custom voices are NOT files: they are resources in Google's project, so
  //  nSpeech stores nothing. Create returns a `voice_...` id, listing reads it
  //  back, deletion is remote. That is the opposite of the Mistral/F5 pattern
  //  and the reason none of this touches the voice directory.
  // ═══════════════════════════════════════════════════════════════════════════

  /** Voice replication needs a second, consenting recording — say so up front. */
  get supports_cloning() { return true; }
  get requires_consent_audio() { return true; }

  /**
   * The verbatim statements a replication recording must recite. Served to the
   * dashboard so the wording lives in exactly one place — a character off and
   * Google's verification fails with no useful error.
   */
  get consentPhrases() {
    return { default: DEFAULT_CONSENT_LOCALE, phrases: CONSENT_PHRASES };
  }

  /**
   * List voices: the curated studio set plus this project's custom voices.
   *
   * The Extended Voice Library (2 114 prebuilt voices) is deliberately NOT
   * folded in here — it would bury the 30 studio voices in every listing. Use
   * {@link listLibrary} with filters for those.
   *
   * @returns {Promise<{voices: object[]}>}
   */
  async listVoices() {
    const studio = GEMINI_VOICES.map(v => ({
      voice_id: v.voice_id,
      name: v.name,
      category: 'builtin',
      voice_type: 'gemini_system',
      engine: 'gemini',
      description: v.character,
      language: 'auto',
    }));

    // A project with no custom voices, or an unreachable listing, must not cost
    // the caller the studio set — the boundary is the network, and the trace is
    // the warning. `voice-cache` treats a throw here as "no voices at all".
    let custom = [];
    try {
      custom = await this._listCustom();
    } catch (err) {
      log.warn('Gemini custom voice listing failed — studio voices only', { error: err.message });
    }

    return { voices: [...custom, ...studio] };
  }

  /** Custom voices stored in the project (`type: prompted` | `replicated`). */
  async _listCustom() {
    const apiKey = this._getApiKey();
    const voices = [];
    let pageToken = null;

    do {
      const url = new URL(`${BASE_URL}/voices`);
      url.searchParams.set('page_size', '1000');
      if (pageToken) url.searchParams.set('page_token', pageToken);

      const resp = await fetch(url, { headers: { 'x-goog-api-key': apiKey } });
      if (!resp.ok) {
        throw upstreamError(resp.status, await resp.text(), 'Gemini voice listing failed');
      }
      const data = await resp.json();
      for (const v of data.voices ?? []) {
        if (v.type === 'prebuilt') continue;
        voices.push({
          voice_id: v.id,
          name: v.display_name || v.id,
          category: 'cloned',
          voice_type: `gemini_${v.type}`,
          engine: 'gemini',
          description: v.description || `${v.type} voice`,
          language: v.language_code || 'auto',
          type: v.type,
          ...(v.expire_time ? { expires_at: v.expire_time } : {}),
        });
      }
      pageToken = data.next_page_token || null;
    } while (pageToken);

    return voices;
  }

  /**
   * The Extended Voice Library — 2 114 prebuilt voices with language, region,
   * accent, persona and gender. Always filtered: unfiltered is a dump nobody
   * can use, and `/v1/voices` has no filter surface.
   *
   * @param {object} [filters]
   * @param {string} [filters.language] — e.g. `de-DE`
   * @param {string} [filters.accent]
   * @param {string} [filters.gender]
   * @param {string} [filters.persona]
   * @param {string} [filters.region]
   * @param {number} [filters.page_size=200]
   * @param {string} [filters.page_token]
   */
  async listLibrary(filters = {}) {
    const apiKey = this._getApiKey();
    const url = new URL(`${BASE_URL}/voices`);
    url.searchParams.set('type', 'prebuilt');
    url.searchParams.set('page_size', String(Math.min(Number(filters.page_size) || 200, 1000)));

    const map = {
      language: 'language_code',
      region: 'region_code',
      accent: 'accent',
      gender: 'gender',
      persona: 'persona',
      context: 'context',
      page_token: 'page_token',
    };
    for (const [from, to] of Object.entries(map)) {
      if (filters[from]) url.searchParams.set(to, String(filters[from]));
    }

    const resp = await fetch(url, { headers: { 'x-goog-api-key': apiKey } });
    if (!resp.ok) {
      throw upstreamError(resp.status, await resp.text(), 'Gemini voice library listing failed');
    }
    const data = await resp.json();

    return {
      voices: (data.voices ?? []).map(v => ({
        voice_id: v.id,
        name: v.display_name || v.id,
        category: 'builtin',
        voice_type: 'gemini_library',
        engine: 'gemini',
        description: v.description || '',
        language: v.language_code || 'auto',
        region: v.region_code || null,
        accent: v.accent || null,
        gender: v.gender || null,
        persona: v.persona || null,
        context: v.context || null,
        pitch: v.pitch || null,
      })),
      next_page_token: data.next_page_token || null,
    };
  }

  /**
   * Voice replication — `POST /v1beta/voices` with `type: "replicated"`.
   *
   * Two clips are mandatory and Google rejects synthetic or watermarked audio,
   * so nSpeech cannot self-test this path: only a real speaker can produce the
   * consent recording.
   *
   * @param {object} params
   * @param {Buffer} params.audio          — 10–30 s of the speaker
   * @param {Buffer} params.consent_audio  — the same speaker reciting a consent
   *   statement from {@link CONSENT_PHRASES}, verbatim
   * @param {string} params.voice_name
   * @param {boolean} [params.store=true]  — false yields a 7-day `voicekey_...`
   * @param {string} [params.description]
   */
  async cloneVoice({ audio, consent_audio, voice_name, store = true, description, model }) {
    const apiKey = this._getApiKey();

    if (!Buffer.isBuffer(audio) || !audio.length) {
      throw new WorkerError(400, 'invalid_request_error',
        'Gemini voice replication requires a source clip: 10–30 s of the speaker whose voice you want.');
    }
    if (!Buffer.isBuffer(consent_audio) || !consent_audio.length) {
      throw new WorkerError(400, 'consent_audio_required',
        'Gemini voice replication requires a second recording of the SAME speaker reciting one of ' +
        `Google's consent statements verbatim. There is no transcript field — the audio itself must carry it. ` +
        `Locales served by nSpeech: ${Object.keys(CONSENT_PHRASES).join(', ')} ` +
        `(GET /v1/voices/consent-phrases). For ${DEFAULT_CONSENT_LOCALE}: ` +
        `"${CONSENT_PHRASES[DEFAULT_CONSENT_LOCALE]}"`);
    }

    const sourceMime = sniffVoiceMime(audio);
    const consentMime = sniffVoiceMime(consent_audio);
    if (!sourceMime || !consentMime) {
      throw new WorkerError(400, 'invalid_request_error',
        'replication clips must be WAV or MP3 (24 kHz mono 16-bit WAV recommended)');
    }

    const wantsStore = store !== false && store !== 'false';
    const body = {
      store: wantsStore,
      voice: {
        model: model || DEFAULT_MODEL,
        type: 'replicated',
        display_name: String(voice_name || `gemini_${Date.now()}`).slice(0, 120),
        ...(description ? { description: String(description).slice(0, 500) } : {}),
        replicated: {
          source_audio: { mime_type: sourceMime, data: audio.toString('base64') },
          consent_audio: { mime_type: consentMime, data: consent_audio.toString('base64') },
        },
      },
    };

    const created = await this._createVoice(apiKey, body, 'Gemini voice replication failed');
    log.info('replicated voice created', {
      voice: created.id, type: created.type, store: wantsStore,
      sourceBytes: audio.length, consentBytes: consent_audio.length,
      sourceMime, consentMime,
    });

    return {
      voice_id: created.id,
      name: created.display_name || created.id,
      category: 'cloned',
      voice_type: `gemini_${created.type ?? 'replicated'}`,
      engine: 'gemini',
      store: wantsStore,
      ...(created.expire_time ? { expires_at: created.expire_time } : {}),
    };
  }

  /**
   * Voice design (and remixing, when `base_voice` is set) —
   * `POST /v1beta/voices` with `type: "prompted"`.
   *
   * Unlike replication this needs no recording, and the create response carries
   * a `sample_audio` WAV — the only free audition nSpeech gets, so it is passed
   * through rather than thrown away.
   */
  async designVoice({ prompt, name, base_voice, store = true, language_code, gender, description, model }) {
    const apiKey = this._getApiKey();

    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new WorkerError(400, 'invalid_request_error',
        'voice design requires a prompt describing the voice — age, timbre, accent, delivery.');
    }

    const body = {
      store: store !== false && store !== 'false',
      voice: {
        model: model || DEFAULT_MODEL,
        type: 'prompted',
        display_name: String(name || `designed_${Date.now()}`).slice(0, 120),
        ...(gender ? { gender } : {}),
        ...(language_code ? { language_code } : {}),
        ...(description ? { description: String(description).slice(0, 500) } : {}),
        prompted: {
          input: prompt.trim(),
          ...(base_voice ? { base_voice } : {}),
        },
      },
    };

    const created = await this._createVoice(apiKey, body, 'Gemini voice design failed');
    const sample = created.sample_audio?.data ?? null;

    log.info('designed voice created', {
      voice: created.id, store: body.store, baseVoice: base_voice ?? null,
      promptLen: prompt.length, sampleBytes: sample ? Buffer.from(sample, 'base64').length : 0,
    });

    return {
      voice_id: created.id,
      name: created.display_name || created.id,
      category: 'cloned',
      voice_type: `gemini_${created.type ?? 'prompted'}`,
      engine: 'gemini',
      store: body.store,
      base_voice: base_voice ?? null,
      // The free audition clip, as a WAV data URI the dashboard can play.
      ...(sample ? { sample_audio: `data:audio/wav;base64,${sample}` } : {}),
    };
  }

  async _createVoice(apiKey, body, what) {
    const resp = await fetch(`${BASE_URL}/voices`, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      log.error(what, { status: resp.status, body: errText.slice(0, 500) });
      throw upstreamError(resp.status, errText, what);
    }
    return resp.json();
  }

  /**
   * Gemini has no "temporary clone": a preview would have to create a real
   * voice resource, and a `store: false` key cannot be deleted — it lingers for
   * its 7-day TTL. Creating and then previewing from the list is the workflow,
   * so this refuses with a code the dashboard can act on.
   */
  async previewVoice() {
    throw new WorkerError(501, 'preview_not_supported',
      'Gemini has no throwaway preview: create the voice, then preview it from the list. ' +
      'A voice designed from a prompt also returns a free sample you can audition first.');
  }

  /** Delete a stored custom voice. Studio names and stateless keys are refused. */
  async deleteVoice(voiceId) {
    const apiKey = this._getApiKey();

    if (typeof voiceId !== 'string' || !voiceId.startsWith('voice_')) {
      if (typeof voiceId === 'string' && voiceId.startsWith('voicekey_')) {
        throw new WorkerError(400, 'invalid_request_error',
          'Stateless Gemini voices (`voicekey_...`) live with the caller and expire 7 days after creation — ' +
          'they cannot be deleted. Recreate with store=true to get a deletable voice.');
      }
      throw new WorkerError(400, 'invalid_request_error',
        `only custom Gemini voices (voice_...) can be deleted; ${JSON.stringify(voiceId)} is a prebuilt voice`);
    }

    const resp = await fetch(`${BASE_URL}/voices/${encodeURIComponent(voiceId)}`, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': apiKey },
    });

    if (!resp.ok) {
      const errText = await resp.text();
      log.error('Gemini voice delete failed', { voice: voiceId, status: resp.status, body: errText.slice(0, 300) });
      throw upstreamError(resp.status, errText, 'Gemini voice delete failed');
    }

    log.info('custom voice deleted', { voice: voiceId });
    return { deleted: true, voice_id: voiceId };
  }

  /** Blending has no Gemini equivalent — remixing is design-with-a-base. */
  async mixVoices() {
    throw new WorkerError(400, 'invalid_request_error',
      'Gemini cannot blend two voices. Use voice design with `base_voice` to derive a new voice from one.');
  }
}
