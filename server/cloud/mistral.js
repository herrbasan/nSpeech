/**
 * Mistral Voxtral TTS cloud adapter.
 *
 * Docs: docs/providers/mistral.md — the provider doc carries the sourced
 * behaviour and the measurements. This comment records what the code depends on.
 *
 * TWO TRANSPORTS, ONE ENGINE
 *   direct      api.mistral.ai  — MISTRAL_API_KEY. Full feature set, including
 *               voice cloning via `ref_audio`.
 *   openrouter  openrouter.ai   — OPENROUTER_API_KEY. Preset voices only:
 *               OpenRouter's Mistral endpoints declare `supports_voice_cloning:
 *               false`, so `input_references` is refused by routing.
 * Direct wins whenever its key is present — it is the only transport that can
 * clone, it needs no markup layer, and it is the same $13/M characters.
 *
 * VERIFIED LIVE (2026-10-31, scripts/probe-voxtral-direct-live.js):
 *   - `response_format: "wav"` is mono 24 kHz s16le (RIFF header states it).
 *   - `response_format: "pcm"` is **float32 at 24 kHz**, NOT s16le — twice the
 *     bytes of the WAV payload for the same speech. Feeding it into nSpeech's
 *     s16le pipeline would play noise at double speed. The direct transport
 *     therefore asks for WAV, validates the header, and strips it.
 *   - `stream: true` returns `text/event-stream`; `speech.audio.delta` carries
 *     base64 fragments of ONE WAV container (RIFF appears once, in the first
 *     delta), so the header is stripped from the stream and the audio bytes are
 *     forwarded progressively.
 *   - Cloning works with `ref_audio` alone (bare base64, MP3 or WAV, no
 *     transcript). Proven by pitch, not by a 200: a 178 Hz reference clones to
 *     176 Hz, a 100 Hz reference to 99 Hz.
 *   - Saved voices (`POST /v1/audio/voices`) are **gated**: "Custom voices
 *     require an active paid plan" (403). nSpeech therefore keeps clone
 *     references itself and sends `ref_audio` per request — no expiry, no plan
 *     dependency. (Provider voices also carry `retention_notice` 30 days.)
 *   - `GET /v1/audio/voices` returns the same 66 presets our catalogue lists,
 *     but with a default page size of 10 — so the static catalogue stays the
 *     source of truth and the API is only consulted for workspace voices.
 *
 * RATE LIMIT — the direct transport's real ceiling (measured 2026-11-08):
 *   Mistral publishes **no** input-length limit for speech generation, but the
 *   workspace enforces a rolling 60-second window of **12 000 input
 *   characters**, checked and reserved before the request is accepted:
 *
 *     x-ratelimit-limit-input-characters-minute: 12000
 *     x-ratelimit-remaining-input-characters-minute: <12000 - spent>
 *
 *   A 12 000-char request is refused with `429 rate_limited` (code 1300) with
 *   11 999 remaining; a 500- then 4 000-char pair leaves 7 500. Successful
 *   requests spend the window too, so this is a budget, not just a burst guard:
 *   11 000 chars renders in 19 s (~578 chars/s of wall time), and a 1 500-char
 *   request 19 s later is refused with 1 000 remaining. Chunking therefore has
 *   to *pace* itself, not merely split — see `_reserveChars`.
 *
 * OpenRouter transport (verified 2026-10-31, scripts/probe-voxtral-live.js):
 * raw s16le 24 kHz bytestream via `content-type: audio/pcm;rate=24000;channels=1`.
 *
 * PCM contract: returns raw s16le 24kHz mono bytes via Node Readable.
 * Node's pipePcmToClient handles PCM→MP3/Opus/AAC transcode.
 */

import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { SAMPLE_RATE, durationMs, trimEdgeSilence } from '../dialogue-audio.js';
import { upstreamError, providerMessage } from './errors.js';
import { WorkerError } from '../engine/worker.js';

const log = logger.child('cloud.mistral');

/**
 * The provider's cap on a reference clip: "Reference audio duration 52.47s
 * exceeds the maximum allowed duration of 30.0s" (code 3051, measured
 * 2026-10-31). Mistral's own docs say "a few seconds to a few minutes" — the
 * live API wins. Longer clips are cut at a silence below the cap, targeting
 * 29.5 s, so a clone never fails on a reference the caller cannot see.
 */
const MAX_REF_SECONDS = 30;
const REF_TARGET_SECONDS = 29.5;
const REF_MIN_SECONDS = 1;

const DIRECT_BASE = 'https://api.mistral.ai/v1';
const DEFAULT_OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

/**
 * Direct transport: 12 000 input characters per rolling minute, measured from
 * `x-ratelimit-limit-input-characters-minute` (2026-11-08). The figure is a
 * workspace setting; if the account is upgraded, the 429 names the new value.
 */
const DIRECT_CHARS_PER_MINUTE = 12000;
const DIRECT_WINDOW_MS = 60000;

/**
 * Per-request budget on the direct transport. 1 000 chars under the window:
 * it covers the delivery tags `tagText` adds to `input` (the billed field, not
 * the text the chunker measured), and a concurrent request already in flight.
 */
const DIRECT_MAX_CHARS = 11000;

/** Largest single request verified end to end on OpenRouter (2026-10-31). */
const OPENROUTER_MAX_CHARS = 15000;

/**
 * How long to wait before submitting `pending` characters, given what the
 * rolling window has already spent.
 *
 * Pure arithmetic, so the pacing rule is probed without a network call. The
 * window is freed oldest-first: the wait ends the moment enough of it has aged
 * out to admit the request.
 *
 * @param {{at: number, chars: number}[]} entries — spend history, oldest first
 * @param {number} pending — characters about to be submitted
 * @param {number} limit — characters allowed per window
 * @param {number} now
 * @returns {{waitMs: number, live: {at: number, chars: number}[]}}
 */
export function windowWaitMs(entries, pending, limit, now) {
  if (pending > limit) {
    // Waiting cannot fix this — the request is bigger than a whole window, so
    // the chunker asked for something the engine can never accept.
    throw new Error(
      `windowWaitMs: ${pending} characters exceed the ${limit}-char window — ` +
      'no amount of pacing admits this request'
    );
  }
  const live = entries.filter(e => now - e.at < DIRECT_WINDOW_MS);
  const used = live.reduce((n, e) => n + e.chars, 0);
  if (used + pending <= limit) return { waitMs: 0, live };

  let freed = 0;
  for (const entry of live) {
    freed += entry.chars;
    if (used - freed + pending <= limit) {
      return { waitMs: Math.max(0, entry.at + DIRECT_WINDOW_MS - now), live };
    }
  }
  // Unreachable: `pending <= limit` was checked, and the loop's last iteration
  // frees the entire window. Asserted so a future filter change fails here
  // instead of spinning.
  throw new Error('windowWaitMs: invariant violated — a request under the limit must fit an empty window');
}

/** Promise that resolves after `ms`, rejecting early when `signal` aborts. */
function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error('request aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(signal?.reason ?? new Error('request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULT_MODEL = 'mistralai/voxtral-mini-tts-3-0';
const DEFAULT_VOICE = 'voice_3150';

/** Clone references live here (gitignored via `voices/`). Env override for tests. */
const CLONE_DIR = process.env.NSPEECH_MISTRAL_VOICES_DIR
  || fileURLToPath(new URL('../../voices/mistral/', import.meta.url));

/** Sanity bounds on the uploaded clip; the real constraint is 30 s (see above). */
const REF_MIN_BYTES = 1024;
const REF_MAX_BYTES = 25 * 1024 * 1024;

const EMOTIONS = [
  'amused', 'angry', 'anxious', 'apologetic', 'appreciative', 'assertive',
  'bored', 'calm', 'confident', 'confused', 'critical', 'curious',
  'determined', 'disappointed', 'disgusted', 'excited', 'frustrated',
  'grateful', 'happy', 'hopeful', 'playful', 'proud', 'reflective',
  'resigned', 'sad', 'sarcastic', 'skeptical', 'somber', 'surprised',
  'tense', 'tired', 'urgent', 'warm', 'wistful',
];

const PACES = ['very-slow', 'slow', 'moderate', 'fast', 'very-fast'];

/**
 * The voice catalogue, as enumerated by OpenRouter for this model and mirrored
 * by Mistral's own `GET /v1/audio/voices` (66 entries with limit=100).
 *
 * Static on purpose: listing must not need a network call, and Mistral's
 * endpoint pages at 10 by default — a caller would silently see a tenth of the
 * catalogue. Names/languages are Mistral's; Voxtral decides the spoken language
 * from the VOICE, never from a request field.
 */
const BASE_VOICES = [
  { id: 'voice_478', name: 'Sheila', language: 'en-US' },
  { id: 'voice_447', name: 'Margaret', language: 'en-US' },
  { id: 'voice_485', name: 'Rob', language: 'en-US' },
  { id: 'voice_3150', name: 'James', language: 'en-US' },
  { id: 'voice_1787', name: 'Mary', language: 'en-GB' },
  { id: 'voice_1786', name: 'Sky', language: 'en-GB' },
  { id: 'voice_1788', name: 'David', language: 'en-GB' },
  { id: 'voice_590', name: 'Harriet', language: 'en-GB' },
  { id: 'voice_591', name: 'Fred', language: 'en-GB' },
  { id: 'voice_3149', name: 'Hugo', language: 'en-GB' },
  { id: 'voice_3147', name: 'Howard', language: 'en-GB' },
  { id: 'voice_592', name: 'Marie', language: 'fr' },
  { id: 'voice_3137', name: 'Manon', language: 'fr' },
  { id: 'voice_589', name: 'Lea', language: 'fr' },
  { id: 'voice_3141', name: 'Camille', language: 'fr' },
  { id: 'voice_483', name: 'Elena', language: 'es' },
  { id: 'voice_481', name: 'Heidi', language: 'de' },
  { id: 'voice_482', name: 'Lorenzo', language: 'it' },
  { id: 'voice_480', name: 'Gabriela', language: 'pt' },
  { id: 'voice_479', name: 'Maryam', language: 'ar' },
  { id: 'voice_3143', name: 'Jordi', language: 'ca' },
  { id: 'voice_3139', name: 'Ananya', language: 'hi' },
  { id: 'voice_3153', name: 'Himanshu', language: 'hi' },
  { id: 'voice_3146', name: 'Olivia', language: 'hu' },
  { id: 'voice_3133', name: 'Haruto', language: 'ja' },
  { id: 'voice_3136', name: 'Sung', language: 'ko' },
  { id: 'voice_3135', name: 'Jin', language: 'ko' },
  { id: 'voice_3145', name: 'Lotte', language: 'nl' },
  { id: 'voice_3134', name: 'Lars', language: 'no' },
  { id: 'voice_3154', name: 'Leon', language: 'pl' },
  { id: 'voice_3155', name: 'Irina', language: 'ro' },
  { id: 'voice_3132', name: 'Tatiana', language: 'ru' },
  { id: 'voice_3138', name: 'Oran', language: 'tr' },
  { id: 'voice_3140', name: 'Taras', language: 'uk' },
  { id: 'voice_3144', name: 'Huong', language: 'vi' },
  { id: 'voice_3142', name: 'Mei', language: 'zh' },
];

/** Voxtral 2 style slugs, still accepted: one speaker, one slug per emotion. */
const VARIANT_SPEAKERS = [
  { prefix: 'en_paul', name: 'Paul', language: 'en-US',
    variants: ['neutral', 'happy', 'cheerful', 'excited', 'confident', 'sad', 'frustrated', 'angry'] },
  { prefix: 'gb_jane', name: 'Jane', language: 'en-GB',
    variants: ['neutral', 'confident', 'curious', 'confused', 'sarcasm', 'sad', 'shameful', 'jealousy', 'frustrated'] },
  { prefix: 'gb_oliver', name: 'Oliver', language: 'en-GB',
    variants: ['neutral', 'cheerful', 'excited', 'confident', 'curious', 'sad', 'angry'] },
  { prefix: 'fr_marie', name: 'Marie', language: 'fr',
    variants: ['neutral', 'happy', 'excited', 'curious', 'sad', 'angry'] },
];

const PRESET_VOICES = [
  ...BASE_VOICES.map(v => ({
    voice_id: v.id,
    name: `${v.name} · ${v.language}`,
    category: 'builtin',
    voice_type: 'mistral_preset',
    engine: 'mistral',
    language: v.language,
  })),
  ...VARIANT_SPEAKERS.flatMap(s => s.variants.map(emotion => ({
    voice_id: `${s.prefix}_${emotion}`,
    name: `${s.name} · ${s.language} · ${emotion}`,
    category: 'builtin',
    voice_type: 'mistral_preset',
    engine: 'mistral',
    language: s.language,
    emotion,
  }))),
];

const PRESET_IDS = new Set(PRESET_VOICES.map(v => v.voice_id));

function isSentinel(voiceName) {
  return voiceName == null || voiceName === '' || voiceName === 'default';
}

/** Prefix the delivery tags Voxtral reads inline: `[emotion=calm][pace=slow] text`. */
function tagText(text, { emotion, pace }) {
  const tags = (emotion ? `[emotion=${emotion}]` : '') + (pace ? `[pace=${pace}]` : '');
  return tags ? `${tags} ${text}` : text;
}

/** WAV / MP3 by content, because a reference clip may arrive either way. */
export function sniffAudio(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (buf.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  return null;
}

/**
 * Decode any MP3/WAV to s16le 24 kHz mono through the bundled ffmpeg.
 * Reading from stdin avoids a temp file; ffmpeg probes the container itself.
 */
function decodeToPcm(buf) {
  return new Promise((resolve, reject) => {
    const proc = spawn(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', String(SAMPLE_RATE),
      'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    const out = [];
    const errs = [];
    proc.stdout.on('data', (c) => out.push(c));
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', (err) => reject(new WorkerError(500, 'engine_error',
      `reference clip decode failed: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0) return resolve(Buffer.concat(out));
      reject(new WorkerError(400, 'invalid_request_error',
        `reference clip could not be decoded as audio: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
    proc.stdin.on('error', () => { /* ffmpeg bails early on a bad container */ });
    proc.stdin.end(buf);
  });
}

/**
 * Last quiet 20 ms window at or before `limitBytes`, scanning back up to
 * `floorBytes`. Returns the byte offset to cut at, or `limitBytes` when the
 * clip has no silence there (a hard cut with a fade still beats a rejection).
 */
function findQuietCut(pcm, limitBytes, floorBytes) {
  const windowBytes = Math.round(SAMPLE_RATE * 0.02) * 2;
  for (let off = limitBytes - windowBytes; off >= floorBytes; off -= windowBytes) {
    let sum = 0;
    for (let i = 0; i < windowBytes; i += 2) {
      const s = pcm.readInt16LE(off + i) / 32768;
      sum += s * s;
    }
    if (Math.sqrt(sum / (windowBytes / 2)) < 0.008) return off;
  }
  return limitBytes;
}

/** 10 ms linear fade-out so a cut never lands on a hard onset. */
function fadeOut(pcm, ms = 10) {
  const samples = Math.min(Math.round(ms * SAMPLE_RATE / 1000), Math.floor(pcm.length / 2));
  for (let i = 0; i < samples; i++) {
    const idx = pcm.length - 2 - i * 2;
    const gain = i / samples;
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(idx) * gain))), idx);
  }
}

/** Wrap raw s16le mono PCM in a RIFF/WAVE container the provider accepts. */
function pcmToWav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Duration of a RIFF/WAVE container from its header alone (no decode). */
function wavDurationSeconds(buf) {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let fmt = null;
  let dataLen = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && buf.length >= body + 16) {
      fmt = {
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataLen = Math.min(size, buf.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || dataLen == null || !fmt.sampleRate) return null;
  const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
  return bytesPerSecond ? dataLen / bytesPerSecond : null;
}

/**
 * Make an uploaded clip acceptable to the provider: decode, measure, and cut
 * anything over the 30 s cap at a silence. A clip already inside the cap is
 * passed through untouched — no gratuitous re-encode of the caller's audio.
 *
 * @param {Buffer} buf — the uploaded MP3/WAV
 * @returns {Promise<{audio: Buffer, kind: 'wav'|'mp3', seconds: number,
 *                    sourceSeconds: number, trimmed: boolean}>}
 */
export async function prepareReference(buf) {
  const kind = sniffAudio(buf);
  if (!kind) {
    throw new WorkerError(400, 'invalid_request_error',
      'reference clip must be an MP3 or WAV file (the bytes are neither)');
  }

  const pcm = await decodeToPcm(buf);
  if (!pcm.length) {
    throw new WorkerError(400, 'invalid_request_error',
      'reference clip decoded to no audio samples — is it a valid MP3/WAV?');
  }

  const sourceSeconds = durationMs(pcm) / 1000;
  if (sourceSeconds < REF_MIN_SECONDS) {
    throw new WorkerError(400, 'invalid_request_error',
      `reference clip is ${sourceSeconds.toFixed(2)} s — at least ${REF_MIN_SECONDS} s of speech is needed`);
  }
  if (sourceSeconds <= REF_TARGET_SECONDS) {
    return { audio: buf, kind, seconds: sourceSeconds, sourceSeconds, trimmed: false };
  }

  // Drop dead air first: a clip that ends in 8 s of silence is under the cap
  // once trimmed, and the provider hears only speech either way.
  const cleaned = trimEdgeSilence(pcm)?.pcm ?? pcm;
  let cut = cleaned;
  const limitBytes = Math.floor(REF_TARGET_SECONDS * SAMPLE_RATE) * 2;
  if (cleaned.length > limitBytes) {
    const floorBytes = Math.max(Math.floor(REF_MIN_SECONDS * SAMPLE_RATE) * 2, limitBytes - Math.floor(REF_TARGET_SECONDS * SAMPLE_RATE) * 2);
    const offset = findQuietCut(cleaned, limitBytes, Math.max(floorBytes, Math.floor(2 * SAMPLE_RATE) * 2));
    cut = Buffer.from(cleaned.subarray(0, offset));
    fadeOut(cut);
  }

  const seconds = durationMs(cut) / 1000;
  if (seconds > MAX_REF_SECONDS) {
    throw new WorkerError(400, 'invalid_request_error',
      `reference clip is ${sourceSeconds.toFixed(1)} s and could not be cut below the provider's ${MAX_REF_SECONDS} s cap`);
  }

  log.info('reference clip trimmed', {
    sourceSeconds: +sourceSeconds.toFixed(2), seconds: +seconds.toFixed(2), kind,
  });

  return { audio: pcmToWav(cut), kind: 'wav', seconds, sourceSeconds, trimmed: true };
}

/**
 * Incremental RIFF reader: buffers only until the `data` chunk starts, then
 * hands every byte of audio straight through. Validates the format chunk, so a
 * provider format change fails here instead of becoming chipmunk audio.
 */
export function createWavStreamParser() {
  let pending = Buffer.alloc(0);
  let streaming = false;
  let fmtChecked = false;

  function checkFmt(body) {
    const audioFormat = pending.readUInt16LE(body);
    const channels = pending.readUInt16LE(body + 2);
    const sampleRate = pending.readUInt32LE(body + 4);
    const bitsPerSample = pending.readUInt16LE(body + 14);
    fmtChecked = true;
    if (audioFormat !== 1 || channels !== 1 || sampleRate !== 24000 || bitsPerSample !== 16) {
      throw new WorkerError(502, 'upstream_error',
        `Voxtral returned WAV ${audioFormat === 1 ? 'PCM' : `format ${audioFormat}`}, ` +
        `${channels}ch, ${sampleRate} Hz, ${bitsPerSample}-bit; nSpeech's PCM contract is mono 24 kHz s16le.`);
    }
  }

  return {
    /** @returns {Buffer|null} audio bytes newly available (null = still in the header) */
    feed(chunk) {
      if (streaming) return chunk;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;

      if (pending.length >= 12) {
        if (pending.toString('ascii', 0, 4) !== 'RIFF' || pending.toString('ascii', 8, 12) !== 'WAVE') {
          throw new WorkerError(502, 'upstream_error',
            `Voxtral returned ${pending.toString('ascii', 0, 12).replace(/[^\x20-\x7e]/g, '.')} ` +
            `instead of a WAV container.`);
        }
      } else {
        return null;
      }

      let offset = 12;
      while (true) {
        if (offset + 8 > pending.length) return null;
        const id = pending.toString('ascii', offset, offset + 4);
        const size = pending.readUInt32LE(offset + 4);
        const body = offset + 8;

        if (id === 'fmt ') {
          if (pending.length < body + 16) return null;
          checkFmt(body);
        } else if (id === 'data') {
          if (pending.length < body) return null;
          streaming = true;
          const audio = pending.subarray(body);
          pending = Buffer.alloc(0);
          return audio.length ? audio : null;
        }

        const next = body + size + (size % 2);
        if (next > pending.length) return null;
        offset = next;
      }
    },
    get streaming() { return streaming; },
    get fmtChecked() { return fmtChecked; },
  };
}

/** Pull `event:` / `data:` out of one SSE block. */
function parseSseBlock(block) {
  const eventName = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim();
  const dataLine = /^data:\s*(.+)$/m.exec(block)?.[1];
  let data = null;
  if (dataLine) {
    try { data = JSON.parse(dataLine); } catch { data = null; }
  }
  return { event: eventName, data };
}

/** SSE of one WAV container → a byte stream of its audio payload. */
export async function* pcmFromWavSse(webStream) {
  const reader = webStream.getReader();
  const decoder = new TextDecoder();
  const parser = createWavStreamParser();
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });

      let idx;
      while ((idx = text.indexOf('\n\n')) !== -1) {
        const block = text.slice(0, idx);
        text = text.slice(idx + 2);
        const { event, data } = parseSseBlock(block);

        if (event === 'speech.audio.delta') {
          if (!data?.audio_data) continue;
          const audio = parser.feed(Buffer.from(data.audio_data, 'base64'));
          if (audio?.length) yield audio;
        } else if (event === 'speech.audio.done') {
          return;
        } else if (event === 'error' || data?.error) {
          throw upstreamError(502, JSON.stringify(data ?? block), 'Voxtral TTS stream failed');
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

export class MistralAdapter {
  /**
   * Per-request char limit, used by the chunk gate and the planner.
   *
   * Transport-aware because the two transports have different ceilings and only
   * one of them was ever measured. Direct is the rolling **12 000 chars/minute**
   * window (`DIRECT_MAX_CHARS` keeps a margin under it); OpenRouter is the
   * 15 000-char request verified end to end on 2026-10-31.
   */
  get maxChars() {
    return this.transport() === 'direct' ? DIRECT_MAX_CHARS : OPENROUTER_MAX_CHARS;
  }

  constructor() {
    this._mistralKey = null;
    this._openRouterKey = null;
    this._baseUrl = null;
    this._workspaceVoicesCache = null;
    this._workspaceVoicesAt = 0;
    /** path:mtime:size → base64 reference, so a clone is decoded once. */
    this._referenceCache = new Map();
    /** {@link windowWaitMs} history for the direct transport's char budget. */
    this._charWindow = [];
  }

  /** 'direct' when a Mistral key exists, else 'openrouter'. */
  transport() {
    return process.env.MISTRAL_API_KEY ? 'direct' : 'openrouter';
  }

  _getMistralKey() {
    if (this._mistralKey) return this._mistralKey;
    const key = process.env.MISTRAL_API_KEY;
    if (!key) throw new Error('MISTRAL_API_KEY not set in .env. Get one at https://console.mistral.ai/');
    this._mistralKey = key;
    return key;
  }

  _getOpenRouterKey() {
    if (this._openRouterKey) return this._openRouterKey;
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) {
      throw new Error(
        'Neither MISTRAL_API_KEY nor OPENROUTER_API_KEY is set in .env — ' +
        'Voxtral needs one of them (Mistral direct is required for voice cloning).'
      );
    }
    this._openRouterKey = key;
    return key;
  }

  _getOpenRouterBase() {
    if (this._baseUrl) return this._baseUrl;
    this._baseUrl = (process.env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE).replace(/\/+$/, '');
    return this._baseUrl;
  }

  /** Always ready — no model to load. Reports which transport is in use. */
  health() {
    try {
      this._getMistralKey();
      return { status: 'ready', transport: 'direct', voice_cloning: true };
    } catch {
      try {
        this._getOpenRouterKey();
        return { status: 'ready', transport: 'openrouter', voice_cloning: false };
      } catch (err) {
        return { status: 'dead', error: err.message };
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  generatePcmStream
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * @param {object} params
   * @param {string} params.text
   * @param {string} params.voice_name — preset id or a locally cloned name
   * @param {number} [params.speed] — unsupported; ignored with a warning
   * @param {string} [params.instruct_text] — unsupported (no style instructions)
   * @param {object} [params.extra_body] — `emotion`, `pace`, `expressiveness`, `phoneme_hints`
   * @param {string} [params.model] — provider model id
   * @param {AbortSignal} [params.signal]
   * @returns {Promise<Readable>}
   */
  async generatePcmStream({ text, voice_name, speed, instruct_text, extra_body, model, signal }) {
    const transport = this.transport();
    const clonePath = this._resolveClone(voice_name);

    if (clonePath && transport !== 'direct') {
      throw new WorkerError(400, 'voice_cloning_unavailable',
        `Voice ${JSON.stringify(voice_name)} is a reference clone, which needs the direct Mistral API. ` +
        'Set MISTRAL_API_KEY (OpenRouter\'s Mistral endpoints declare supports_voice_cloning: false).');
    }

    const refAudio = clonePath ? await this._referenceBase64(clonePath) : undefined;
    const body = buildRequestBody({ transport, text, voice_name, refAudio, speed, instruct_text, extra_body, model });

    log.info('Voxtral generate', {
      transport,
      model: body.model,
      voice: refAudio ? `clone:${voice_name}` : body.voice_id,
      textLen: text.length,
      taggedLen: body.input.length,
      emotion: extra_body?.emotion,
      pace: extra_body?.pace,
      textPreview: (text || '').slice(0, 200) + ((text || '').length > 200 ? '...' : ''),
    });

    return transport === 'direct'
      ? this._directStream(body, signal)
      : this._openRouterStream(body, signal);
  }

  /**
   * Spend `len` characters of the direct transport's per-minute budget, waiting
   * when the window is full.
   *
   * This is what makes chunking actually work on this engine. The window is
   * spent by *accepted* requests, and a chunk renders far faster than the
   * window refills (11 000 chars → 19 s, against 12 000/minute), so submitting
   * chunks back to back guarantees the second one a 429 — after the first has
   * been paid for. Measured 2026-11-08: 11 000 then 1 500 → 429 with 1 000 left.
   *
   * Reserving rather than reacting to a 429 means a long document never fails
   * mid-render; the only cost is that a later chunk's first byte is delayed.
   *
   * @param {number} len — characters about to be submitted (`body.input.length`)
   * @param {AbortSignal} [signal]
   */
  async _reserveChars(len, signal) {
    if (len > DIRECT_CHARS_PER_MINUTE) {
      // Reachable only from a caller that skipped the chunk gate (a preview
      // text, say). Failing here names the reason instead of surfacing
      // windowWaitMs' invariant as a 500, or sleeping for a request that can
      // never be admitted.
      throw new WorkerError(400, 'invalid_request_error',
        `Voxtral's direct API accepts under ${DIRECT_CHARS_PER_MINUTE} characters per request ` +
        `(got ${len}) — longer text has to go through chunking.`);
    }
    for (;;) {
      const now = Date.now();
      const { waitMs, live } = windowWaitMs(this._charWindow, len, DIRECT_CHARS_PER_MINUTE, now);
      this._charWindow = live;
      if (waitMs === 0) {
        this._charWindow.push({ at: now, chars: len });
        return;
      }
      log.info('Voxtral rate window full — pacing the next chunk', {
        pendingChars: len,
        windowChars: live.reduce((n, e) => n + e.chars, 0),
        limit: DIRECT_CHARS_PER_MINUTE,
        waitMs,
      });
      await sleep(waitMs, signal);
    }
  }

  /** Mistral direct: SSE of one WAV container, header stripped, audio streamed. */
  async _directStream(body, signal) {
    await this._reserveChars(body.input.length, signal);

    const resp = await fetch(`${DIRECT_BASE}/audio/speech`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this._getMistralKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      log.error('Voxtral direct TTS failed', { status: resp.status, body: errText.slice(0, 500) });

      // The provider's own words, plus the fix nSpeech can actually offer: the
      // reference clip is the caller's, not the text they are synthesising.
      if (resp.status === 400 && /exceeds the maximum allowed duration/.test(errText)) {
        throw new WorkerError(400, 'invalid_request_error',
          `${providerMessage(errText)} — this is the REFERENCE CLIP, not the generated audio. ` +
          `nSpeech cuts a reference to ${REF_TARGET_SECONDS} s when a voice is cloned; re-clone this voice ` +
          'from a shorter recording, or delete it and clone again.');
      }
      // 404 → voice_not_found; the body says exactly which voice.
      throw upstreamError(resp.status, errText, 'Voxtral TTS failed');
    }

    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.startsWith('text/event-stream')) {
      const errText = await resp.text();
      throw upstreamError(502, errText,
        `Voxtral TTS returned ${contentType || 'no content-type'} instead of an event stream`);
    }

    return Readable.from(pcmFromWavSse(resp.body));
  }

  /** OpenRouter: raw s16le 24 kHz bytestream. */
  async _openRouterStream(body, signal) {
    const resp = await fetch(`${this._getOpenRouterBase()}/audio/speech`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this._getOpenRouterKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      log.error('Voxtral TTS failed', { status: resp.status, body: errText.slice(0, 500) });

      // The voice is the only user-controlled value on this path, so a 404 is
      // an unknown voice far more often than an outage — and OpenRouter
      // flattens both into "Provider returned 404". Name both possibilities.
      if (resp.status === 404) {
        throw new WorkerError(404, 'voice_not_found',
          `Voice ${JSON.stringify(body.voice)} was rejected by ${body.model} ` +
          `(OpenRouter: ${providerMessage(errText)}). The voice may be unknown, or the model ` +
          `may have no available endpoint right now. Listed voices: GET /v1/voices?engine=mistral`
        );
      }
      throw upstreamError(resp.status, errText, 'Voxtral TTS failed', 'model_not_found');
    }

    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.startsWith('audio/')) {
      const errText = await resp.text();
      throw upstreamError(502, errText, `Voxtral TTS returned ${contentType || 'no content-type'}`);
    }

    const rate = /rate=(\d+)/.exec(contentType);
    const channels = /channels=(\d+)/.exec(contentType);
    if ((rate && Number(rate[1]) !== 24000) || (channels && Number(channels[1]) !== 1)) {
      throw new WorkerError(502, 'upstream_error',
        `Voxtral TTS returned ${contentType}; nSpeech's PCM contract is mono 24 kHz s16le.`);
    }

    return Readable.fromWeb(resp.body);
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  Voice management
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Presets (static, complete) + clone references kept in nSpeech + any
   * workspace voices the Mistral account has (paid plans only).
   */
  async listVoices() {
    const clones = this._listClones();
    const workspace = await this._listWorkspaceVoices();

    if (workspace.length) {
      log.info('workspace voices listed', { count: workspace.length });
    }
    return { voices: [...PRESET_VOICES.map(v => ({ ...v })), ...workspace, ...clones] };
  }

  /**
   * Clone a voice by storing its reference clip. The clone is nSpeech's own:
   * requests send `ref_audio` each time, so nothing expires and no paid plan is
   * involved (Mistral's saved voices need one and carry a 30-day retention).
   */
  async cloneVoice({ audio, voice_name }) {
    if (this.transport() !== 'direct') {
      throw new WorkerError(400, 'voice_cloning_unavailable',
        'Voxtral TTS via OpenRouter cannot clone a voice: its Mistral endpoints declare ' +
        'supports_voice_cloning: false. Add MISTRAL_API_KEY to clone through api.mistral.ai.');
    }
    if (!Buffer.isBuffer(audio) || !audio.length) {
      throw new WorkerError(400, 'invalid_request_error', 'clone requires an audio reference clip');
    }
    if (audio.length < REF_MIN_BYTES || audio.length > REF_MAX_BYTES) {
      throw new WorkerError(400, 'invalid_request_error',
        `reference clip must be between ${REF_MIN_BYTES} bytes and 25 MB (got ${audio.length})`);
    }

    // Validates the container and cuts anything over the provider's 30 s cap.
    const prepared = await prepareReference(audio);

    const name = this._sanitiseName(voice_name);
    const dir = this._voicesDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    // One file per name: a re-clone with a different container replaces it.
    for (const existing of readdirSync(dir)) {
      const base = existing.replace(/\.[^.]+$/, '');
      if (base === name) unlinkSync(join(dir, existing));
    }

    const path = join(dir, `${name}.${prepared.kind}`);
    writeFileSync(path, prepared.audio);
    log.info('clone stored', {
      voice: name, format: prepared.kind, bytes: prepared.audio.length,
      seconds: +prepared.seconds.toFixed(2), sourceSeconds: +prepared.sourceSeconds.toFixed(2),
      trimmed: prepared.trimmed, path,
    });

    return {
      voice_id: name,
      name,
      category: 'cloned',
      voice_type: 'cloned',
      engine: 'mistral',
      format: prepared.kind,
      bytes: prepared.audio.length,
      seconds: +prepared.seconds.toFixed(2),
      source_seconds: +prepared.sourceSeconds.toFixed(2),
      trimmed: prepared.trimmed,
    };
  }

  /**
   * Preview a reference clip without storing it: the upload is sent as
   * `ref_audio` for one request, which is exactly how a stored clone renders.
   */
  async previewVoice({ audio, preview_text }) {
    if (this.transport() !== 'direct') return this.cloneVoice({ audio });

    if (!Buffer.isBuffer(audio) || !audio.length) {
      throw new WorkerError(400, 'invalid_request_error', 'preview requires an audio reference clip');
    }
    if (audio.length > REF_MAX_BYTES) {
      throw new WorkerError(400, 'invalid_request_error',
        `reference clip must be at most 25 MB (got ${audio.length})`);
    }

    // Same preparation as a stored clone — the provider's 30 s cap applies to
    // every reference, stored or not.
    const prepared = await prepareReference(audio);

    const body = buildRequestBody({
      transport: 'direct',
      text: preview_text || 'This is a preview of the cloned voice.',
      voice_name: 'default',
      refAudio: prepared.audio.toString('base64'),
    });

    const stream = await this._directStream(body);
    return {
      pcmStream: stream,
      extraHeaders: {
        'X-Reference-Seconds': prepared.seconds.toFixed(2),
        'X-Reference-Trimmed': prepared.trimmed ? 'true' : 'false',
      },
    };
  }

  async deleteVoice(voiceId) {
    const path = this._resolveClone(voiceId);
    if (path) {
      unlinkSync(path);
      log.info('clone deleted', { voice: voiceId, path });
      return { deleted: true, voice_id: voiceId };
    }
    if (PRESET_IDS.has(voiceId)) {
      throw new WorkerError(400, 'invalid_request_error',
        `Voice ${JSON.stringify(voiceId)} is a Mistral preset — provider-owned, nothing to delete.`);
    }
    throw new WorkerError(404, 'voice_not_found',
      `Voice ${JSON.stringify(voiceId)} is not a clone stored by nSpeech for this engine.`);
  }

  async mixVoices() {
    throw new WorkerError(400, 'invalid_request_error', 'Voxtral TTS does not support voice mixing.');
  }

  // ── clone store ─────────────────────────────────────────────────────────

  _voicesDir() {
    return process.env.NSPEECH_MISTRAL_VOICES_DIR || CLONE_DIR;
  }

  _sanitiseName(voiceName) {
    const name = (voiceName ?? '').toString().trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || name.includes('..')) {
      throw new WorkerError(400, 'invalid_request_error',
        `voice name ${JSON.stringify(name)} must be 1–64 chars of [A-Za-z0-9._-] and start alphanumeric`);
    }
    return name;
  }

  /** Map a voice id to a stored reference clip, if one exists. */
  _resolveClone(voiceName) {
    if (isSentinel(voiceName) || PRESET_IDS.has(voiceName)) return null;
    const dir = this._voicesDir();
    if (!existsSync(dir)) return null;
    const base = voiceName.replace(/\.[^.]+$/, '');
    for (const ext of ['.wav', '.mp3']) {
      const path = join(dir, `${base}${ext}`);
      if (existsSync(path)) return path;
    }
    return null;
  }

  /**
   * Base64 reference for a stored clone, guaranteed to be inside the provider's
   * 30 s cap.
   *
   * A clip stored before the cap was known (or before it was enforced) would
   * otherwise fail on every request with `3051`. Such a file is trimmed and
   * **rewritten** wherever it is first used, so the fix is permanent and the
   * decode is paid once (then cached by path + mtime + size).
   */
  async _referenceBase64(path) {
    const stat = statSync(path);
    const key = `${path}:${stat.mtimeMs}:${stat.size}`;
    const cached = this._referenceCache.get(key);
    if (cached) return cached;

    const buf = readFileSync(path);
    let prepared = null;

    // WAV states its own duration — no decode needed for the common case.
    if (sniffAudio(buf) === 'wav') {
      const seconds = wavDurationSeconds(buf);
      if (seconds !== null && seconds <= REF_TARGET_SECONDS) {
        prepared = { audio: buf, seconds, sourceSeconds: seconds, trimmed: false };
      }
    }
    if (!prepared) prepared = await prepareReference(buf);

    if (prepared.trimmed) {
      const healed = path.replace(/\.[^.]+$/, '.wav');
      writeFileSync(healed, prepared.audio);
      if (healed !== path) unlinkSync(path);
      log.warn('stored reference exceeded the provider cap — trimmed in place', {
        path, sourceSeconds: +prepared.sourceSeconds.toFixed(2), seconds: +prepared.seconds.toFixed(2),
      });
      this._referenceCache.clear();
    }

    const base64 = prepared.audio.toString('base64');
    if (this._referenceCache.size > 32) this._referenceCache.clear();
    this._referenceCache.set(key, base64);
    return base64;
  }

  _listClones() {
    const dir = this._voicesDir();
    if (!existsSync(dir)) return [];
    const voices = [];
    for (const file of readdirSync(dir)) {
      const ext = extname(file).toLowerCase();
      if (ext !== '.wav' && ext !== '.mp3') continue;
      const name = file.slice(0, -ext.length);
      voices.push({
        voice_id: name,
        name,
        category: 'cloned',
        voice_type: 'cloned',
        engine: 'mistral',
        format: ext.slice(1),
      });
    }
    return voices.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Voices saved in the Mistral workspace. Gated behind a paid plan (403 today)
   * — tried, and a failure is a trace, never a listing failure.
   */
  async _listWorkspaceVoices() {
    if (this.transport() !== 'direct') return [];
    const now = Date.now();
    if (this._workspaceVoicesCache && now - this._workspaceVoicesAt < 15 * 60 * 1000) {
      return this._workspaceVoicesCache;
    }
    try {
      const resp = await fetch(`${DIRECT_BASE}/audio/voices?limit=100&offset=0`, {
        headers: { 'Authorization': `Bearer ${this._getMistralKey()}` },
      });
      if (!resp.ok) {
        log.warn('workspace voice listing failed — presets and clones only', { status: resp.status });
        return [];
      }
      const data = await resp.json();
      const voices = (data.items || [])
        .filter(v => v.type !== 'preset')
        .map(v => ({
          voice_id: v.slug || v.id,
          name: `${v.name} · ${(v.languages?.[0] || 'saved').replace('_', '-')}`,
          category: 'cloned',
          voice_type: 'mistral_saved',
          engine: 'mistral',
          language: (v.languages?.[0] || '').replace('_', '-') || undefined,
          retention_days: v.retention_notice,
        }));
      this._workspaceVoicesCache = voices;
      this._workspaceVoicesAt = now;
      return voices;
    } catch (err) {
      log.warn('workspace voice listing unreachable — presets and clones only', { error: err.message });
      return [];
    }
  }
}

/**
 * Build the provider request. Pure, so both transports are asserted offline by
 * scripts/probe-voxtral-adapter.js without spending characters.
 *
 * @param {object} p
 * @param {'direct'|'openrouter'} p.transport
 * @returns {object} request body
 */
export function buildRequestBody({ transport, text, voice_name, refAudio, speed, instruct_text, extra_body, model }) {
  const eb = (extra_body && typeof extra_body === 'object') ? extra_body : {};
  const direct = transport === 'direct';

  if (typeof text !== 'string' || !text.trim()) {
    throw new WorkerError(400, 'invalid_request_error', 'input must be a non-empty string');
  }
  if (refAudio && typeof refAudio !== 'string') {
    throw new WorkerError(400, 'invalid_request_error', 'refAudio must be a base64 string');
  }
  if (refAudio && !direct) {
    throw new WorkerError(400, 'voice_cloning_unavailable',
      'OpenRouter cannot carry a reference clip for this model (supports_voice_cloning: false).');
  }

  const voice = isSentinel(voice_name) ? DEFAULT_VOICE : voice_name;
  if (!refAudio && (typeof voice !== 'string' || !voice.trim())) {
    throw new WorkerError(400, 'invalid_request_error', 'voice must be a non-empty string');
  }
  if (!refAudio && !PRESET_IDS.has(voice)) {
    log.warn('voice not in the listed Voxtral catalogue — forwarding as-is', { voice });
  }

  // Delivery tags: validated, because the provider drops unknown values
  // silently and the caller would hear nothing wrong and nothing changed.
  const emotion = eb.emotion;
  if (emotion !== undefined && emotion !== null && emotion !== '') {
    if (!EMOTIONS.includes(emotion)) {
      throw new WorkerError(400, 'invalid_request_error',
        `extra_body.emotion ${JSON.stringify(emotion)} is not a Voxtral emotion. ` +
        `Valid values: ${EMOTIONS.join(', ')}`);
    }
  }
  const pace = eb.pace;
  if (pace !== undefined && pace !== null && pace !== '') {
    if (!PACES.includes(pace)) {
      throw new WorkerError(400, 'invalid_request_error',
        `extra_body.pace ${JSON.stringify(pace)} is not a Voxtral pace. ` +
        `Valid values: ${PACES.join(', ')}`);
    }
  }

  // Loud about the fields this engine cannot honour — silent absorption is
  // how "the setting did nothing" bugs start.
  if (speed !== undefined && speed !== null && speed !== 1) {
    log.warn('Voxtral TTS has no speed control — `speed` ignored (use extra_body.pace)', {
      requested: speed,
    });
  }
  if (instruct_text) {
    log.warn('Voxtral TTS has no style instructions at launch — `instructions` ignored', {
      instructionsLen: instruct_text.length,
    });
  }
  if (eb.language) {
    log.warn('Voxtral takes its language from the VOICE — extra_body.language ignored', {
      requested: eb.language,
    });
  }

  const input = tagText(text, { emotion, pace });

  if (!direct) {
    return {
      model: model || DEFAULT_MODEL,
      input,
      voice,
      response_format: 'pcm',
    };
  }

  // Direct: WAV (24 kHz s16le, header states it) streamed as SSE. `pcm` on this
  // transport is float32 — see the module docblock.
  const body = {
    model: (model || DEFAULT_MODEL).replace(/^mistralai\//, ''),
    input,
    response_format: 'wav',
    stream: true,
  };

  if (refAudio) body.ref_audio = refAudio;
  else body.voice_id = voice;

  const expressiveness = eb.expressiveness;
  if (expressiveness !== undefined && expressiveness !== null) {
    const value = Number(expressiveness);
    if (!Number.isFinite(value) || value < 1 || value > 5) {
      throw new WorkerError(400, 'invalid_request_error',
        `extra_body.expressiveness must be a number from 1.0 to 5.0 (got ${JSON.stringify(expressiveness)})`);
    }
    body.expressiveness = value;
  }
  if (eb.phoneme_hints !== undefined) body.phoneme_hints = eb.phoneme_hints;

  return body;
}
