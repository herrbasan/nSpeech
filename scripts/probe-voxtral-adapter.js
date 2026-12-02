/**
 * Probe: the Voxtral TTS adapter (Mistral direct + OpenRouter), offline.
 *
 *   node scripts/probe-voxtral-adapter.js
 *
 * Everything here is ours rather than the provider's, so `fetch` is stubbed and
 * a temp directory stands in for the clone store — nothing is billed and no
 * voice file is touched:
 *   - registry resolution (slug, aliases, engine name, one default)
 *   - transport selection (direct when MISTRAL_API_KEY exists)
 *   - request bodies for BOTH transports, incl. the ref_audio clone payload
 *   - the WAV stream parser (split headers, format validation)
 *   - the SSE → PCM reader (one container split across deltas, error events)
 *   - the clone store (write, list, resolve, delete, name safety, refusals)
 *   - limits, catalogue, and the API surface the dashboard reads
 *
 * The provider's own behaviour (24 kHz, float32 `pcm`, cloning identity,
 * saved-voice gating) is measured in scripts/probe-voxtral-direct-live.js —
 * that one spends money.
 */
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const require = createRequire(join(ROOT, 'server', 'package.json'));
const Fastify = require('fastify');

// Isolate the clone store before the adapter module resolves its directory.
const CLONE_DIR = mkdtempSync(join(tmpdir(), 'nspeech-mistral-probe-'));
process.env.NSPEECH_MISTRAL_VOICES_DIR = CLONE_DIR;
process.env.OPENROUTER_API_KEY = 'probe-openrouter-key';
delete process.env.MISTRAL_API_KEY;
delete process.env.OPENROUTER_BASE_URL;

const { engineNameFor } = await import('../server/engine/manager.js');
const { registerAdminRoutes } = await import('../server/api/admin.js');
const { registerVoiceRoutes } = await import('../server/api/voices.js');
const { resolveCloud, listCloudEngines, cloudEngineName } = await import('../server/cloud/registry.js');
const {
  MistralAdapter, buildRequestBody, createWavStreamParser, pcmFromWavSse, sniffAudio, prepareReference,
  windowWaitMs,
} = await import('../server/cloud/mistral.js');
const { shouldChunk, maxCharsFor } = await import('../server/chunking.js');
const { assertVoiceValid } = await import('../server/voice-validation.js');

const MODEL = 'mistral_voxtral_mini_tts_3';
const PROVIDER_MODEL = 'mistralai/voxtral-mini-tts-3-0';
const DIRECT_MODEL = 'voxtral-mini-tts-3-0';

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

function eq(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function ok(value, message) {
  if (!value) throw new Error(message);
}

async function throws(fn, what) {
  try { await fn(); } catch (err) { return err; }
  throw new Error(`${what}: no error thrown`);
}

// ── fixtures ───────────────────────────────────────────────────────────────

/** A minimal but valid RIFF/WAVE, so the parser sees exactly what it expects. */
function makeWav({ sampleRate = 24000, channels = 1, bits = 16, seconds = 0.1 } = {}) {
  const bytesPerSample = bits / 8;
  const dataLen = Math.round(sampleRate * seconds) * channels * bytesPerSample;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLen, 40);
  const data = Buffer.alloc(dataLen);
  for (let i = 0; i + 1 < data.length; i += 2) data.writeInt16LE((i / 2) % 1000, i);
  return { wav: Buffer.concat([header, data]), data };
}

/** Minimal RIFF `fmt ` reader for assertions (the parser validates separately). */
function wavInfoOf(buf) {
  let offset = 12;
  const out = {};
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      out.audioFormat = buf.readUInt16LE(body);
      out.channels = buf.readUInt16LE(body + 2);
      out.sampleRate = buf.readUInt32LE(body + 4);
      out.bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      out.dataLen = size;
      break;
    }
    offset = body + size + (size % 2);
  }
  return out;
}

/** Duration of a WAV payload from its header, for probe assertions. */
function wavDurationSecondsFor(buf) {
  const info = wavInfoOf(buf);
  if (!info.sampleRate || info.dataLen == null) return null;
  return info.dataLen / (info.sampleRate * info.channels * (info.bitsPerSample / 8));
}

/** SSE body as Mistral sends it: base64 fragments of one WAV container. */
function sseFromWav(wav, { chunkSize = 700, eventName = 'speech.audio.delta', trailer = 'speech.audio.done' } = {}) {
  const blocks = [];
  for (let i = 0; i < wav.length; i += chunkSize) {
    const slice = wav.subarray(i, i + chunkSize);
    blocks.push(`event: ${eventName}\ndata: ${JSON.stringify({ audio_data: slice.toString('base64') })}\n\n`);
  }
  blocks.push(`event: ${trailer}\ndata: ${JSON.stringify({ usage: { characters: 12 } })}\n\n`);
  return Buffer.from(blocks.join(''), 'utf8');
}

/** A web ReadableStream over one buffer (what `Response.body` is). */
function webStream(buf) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buf));
      controller.close();
    },
  });
}

function streamOf(buf, chunk = 512) {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < buf.length; i += chunk) controller.enqueue(new Uint8Array(buf.subarray(i, i + chunk)));
      controller.close();
    },
  });
}

async function drain(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

const realFetch = globalThis.fetch;
let lastRequest = null;

function stubFetch(handler) {
  globalThis.fetch = async (url, opts = {}) => {
    lastRequest = { url, opts, body: opts.body ? JSON.parse(opts.body) : null };
    return handler(lastRequest);
  };
}

// ── Registry ───────────────────────────────────────────────────────────────

check('resolveCloud("mistral") → the default Voxtral model', () => {
  const r = resolveCloud('mistral');
  ok(r, 'bare prefix did not resolve');
  eq(r.model, PROVIDER_MODEL, 'provider model');
});

check('every addressable slug and alias resolves to the same provider model', () => {
  for (const slug of [MODEL, 'voxtral', 'voxtral_mini_tts_3', 'mistral_voxtral']) {
    const r = resolveCloud(slug);
    ok(r, `${slug} did not resolve`);
    eq(r.model, PROVIDER_MODEL, `${slug} provider model`);
  }
});

check('cloudEngineName / engineNameFor map slugs → "mistral"', () => {
  eq(cloudEngineName(MODEL), 'mistral', 'cloudEngineName(slug)');
  eq(cloudEngineName('voxtral'), 'mistral', 'cloudEngineName(alias)');
  eq(engineNameFor(MODEL), 'mistral', 'engineNameFor(slug)');
});

// ── Transport selection ────────────────────────────────────────────────────
// Importing the server modules above pulls in config.js, which loads .env into
// process.env — so the real keys are present even though this probe deleted
// them at the top. Clear the one under test AFTER the imports.
delete process.env.MISTRAL_API_KEY;

check('OpenRouter transport when only the OpenRouter key exists', () => {
  const a = new MistralAdapter();
  eq(a.transport(), 'openrouter', 'transport');
  const h = a.health();
  eq(h.status, 'ready', 'health');
  eq(h.transport, 'openrouter', 'health transport');
  eq(h.voice_cloning, false, 'cloning flag');
});

check('direct transport (with cloning) when MISTRAL_API_KEY exists', () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const h = new MistralAdapter().health();
  eq(new MistralAdapter().transport(), 'direct', 'transport');
  eq(h.status, 'ready', 'health');
  eq(h.transport, 'direct', 'health transport');
  eq(h.voice_cloning, true, 'cloning flag');
  delete process.env.MISTRAL_API_KEY;
});

check('health is dead when neither key is present', () => {
  const saved = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const h = new MistralAdapter().health();
  eq(h.status, 'dead', 'health');
  ok(/MISTRAL_API_KEY/.test(h.error) && /OPENROUTER_API_KEY/.test(h.error), `error mentions both keys: ${h.error}`);
  process.env.OPENROUTER_API_KEY = saved;
});

check('listCloudEngines exposes mistral with exactly one default', () => {
  const entry = listCloudEngines().find(e => e.name === 'mistral');
  ok(entry, 'mistral absent from listCloudEngines');
  eq(entry.type, 'cloud', 'type');
  eq(entry.models.length, 1, 'model count');
  eq(entry.defaultModel, MODEL, 'defaultModel');
  eq(entry.models.filter(m => m.default).length, 1, 'default count');
});

// ── Request bodies: OpenRouter ─────────────────────────────────────────────

check('OpenRouter body: pcm, no stream flag, default voice', () => {
  const body = buildRequestBody({ transport: 'openrouter', text: 'hello', voice_name: 'default' });
  eq(body.model, PROVIDER_MODEL, 'model');
  eq(body.voice, 'voice_3150', 'voice');
  eq(body.response_format, 'pcm', 'format');
  eq(body.stream, undefined, 'stream flag');
  eq(body.input, 'hello', 'input');
});

check('OpenRouter refuses a reference clip outright', () => {
  const err = (() => {
    try { buildRequestBody({ transport: 'openrouter', text: 'x', voice_name: 'voice_481', refAudio: 'AAAA' }); } catch (e) { return e; }
  })();
  ok(err, 'no error thrown');
  eq(err.code, 'voice_cloning_unavailable', 'code');
});

// ── Request bodies: direct ─────────────────────────────────────────────────

check('direct body: wav + stream, provider model id, voice_id', () => {
  const body = buildRequestBody({ transport: 'direct', text: 'hallo', voice_name: 'voice_481', model: PROVIDER_MODEL });
  eq(body.model, DIRECT_MODEL, 'model stripped of the OpenRouter prefix');
  eq(body.voice_id, 'voice_481', 'voice_id');
  eq(body.response_format, 'wav', 'format');
  eq(body.stream, true, 'stream');
  eq(body.ref_audio, undefined, 'no ref_audio');
  eq(body.voice, undefined, 'no OpenRouter-style voice field');
});

check('direct body: a clone sends ref_audio INSTEAD of voice_id', () => {
  const body = buildRequestBody({
    transport: 'direct', text: 'x', voice_name: 'my-clone', refAudio: 'QUJD',
  });
  eq(body.ref_audio, 'QUJD', 'ref_audio');
  eq(body.voice_id, undefined, 'voice_id must be absent');
});

check('emotion and pace become inline tags, emotion first', () => {
  const body = buildRequestBody({
    transport: 'direct', text: 'Text.', voice_name: 'voice_481',
    extra_body: { emotion: 'calm', pace: 'slow' },
  });
  eq(body.input, '[emotion=calm][pace=slow] Text.', 'tagged input');
});

check('unknown emotion / pace / expressiveness are rejected, not dropped', () => {
  const bad = [
    { extra_body: { emotion: 'ecstatic' }, match: /not a Voxtral emotion/ },
    { extra_body: { pace: 'ludicrous' }, match: /not a Voxtral pace/ },
    { extra_body: { expressiveness: 9 }, match: /1\.0 to 5\.0/ },
    { extra_body: { expressiveness: 'warm' }, match: /1\.0 to 5\.0/ },
  ];
  for (const { extra_body, match } of bad) {
    let err;
    try { buildRequestBody({ transport: 'direct', text: 'x', voice_name: 'voice_481', extra_body }); } catch (e) { err = e; }
    ok(err, `no error for ${JSON.stringify(extra_body)}`);
    eq(err.status, 400, 'status');
    ok(match.test(err.message), `message: ${err.message}`);
  }
});

check('expressiveness and phoneme_hints pass through on the direct transport only', () => {
  const direct = buildRequestBody({
    transport: 'direct', text: 'x', voice_name: 'voice_481',
    extra_body: { expressiveness: 2.5, phoneme_hints: [['nSpeech', ['n', 'i', 's', 'p', 'i', 'tʃ']]] },
  });
  eq(direct.expressiveness, 2.5, 'expressiveness');
  ok(Array.isArray(direct.phoneme_hints), 'phoneme_hints');
  const viaOpenRouter = buildRequestBody({
    transport: 'openrouter', text: 'x', voice_name: 'voice_481', extra_body: { expressiveness: 2.5 },
  });
  eq(viaOpenRouter.expressiveness, undefined, 'OpenRouter has no expressiveness field');
});

check('empty input is rejected before any request is made', () => {
  for (const text of ['', '   ', undefined]) {
    let err;
    try { buildRequestBody({ transport: 'direct', text, voice_name: 'voice_481' }); } catch (e) { err = e; }
    ok(err, `no error for ${JSON.stringify(text)}`);
    eq(err.status, 400, 'status');
  }
});

check('unsupported fields stay out of both bodies', () => {
  for (const transport of ['direct', 'openrouter']) {
    const body = buildRequestBody({
      transport, text: 'x', voice_name: 'voice_481',
      speed: 2, instruct_text: 'whisper', extra_body: { language: 'de', emotion: 'sad' },
    });
    eq(body.speed, undefined, `${transport} speed`);
    eq(body.instructions, undefined, `${transport} instructions`);
    eq(body.language, undefined, `${transport} language`);
  }
});

// ── Limits ─────────────────────────────────────────────────────────────────

check('maxChars is transport-aware: direct 11 000 under the 12 000/min window, OpenRouter 15 000', () => {
  const adapter = resolveCloud('mistral').adapter;

  // OpenRouter: the largest single request verified end to end (2026-10-31).
  eq(adapter.maxChars, 15000, 'openrouter maxChars');
  eq(maxCharsFor(adapter, PROVIDER_MODEL), 15000, 'openrouter maxCharsFor');
  eq(shouldChunk('a'.repeat(15000), adapter, PROVIDER_MODEL), false, '15 000 not chunked');
  eq(shouldChunk('a'.repeat(15001), adapter, PROVIDER_MODEL), true, '15 001 chunked');

  // Direct: Mistral refuses 12 000+ chars outright (measured 2026-11-08), so the
  // budget sits under it — a 12 488-char request used to go out unchunked.
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  try {
    const direct = resolveCloud('mistral').adapter;
    eq(direct.maxChars, 11000, 'direct maxChars');
    eq(maxCharsFor(direct, PROVIDER_MODEL), 11000, 'direct maxCharsFor');
    eq(shouldChunk('a'.repeat(11000), direct, PROVIDER_MODEL), false, '11 000 not chunked');
    eq(shouldChunk('a'.repeat(11001), direct, PROVIDER_MODEL), true, '11 001 chunked');
    eq(shouldChunk('a'.repeat(12488), direct, PROVIDER_MODEL), true, 'the reported 12 488-char request is chunked');
  } finally {
    delete process.env.MISTRAL_API_KEY;
  }
});

check('windowWaitMs frees the window oldest-first', () => {
  const LIMIT = 12000;
  const now = 1_000_000;
  // 11 000 chars submitted 19 s ago (the measured direct render time).
  const spent = [{ at: now - 19000, chars: 11000 }];

  // The measured failure: 1 500 chars right after → 1 000 remaining → wait.
  const soon = windowWaitMs(spent, 1500, LIMIT, now);
  eq(soon.waitMs, 41000, 'waits out the 11 000-char entry (60 000 − 19 000)');
  eq(soon.live.length, 1, 'entry stays live');

  // Once it has aged out, the same request is admitted immediately.
  eq(windowWaitMs(spent, 1500, LIMIT, now + 41000).waitMs, 0, 'admitted after the window slides');
  eq(windowWaitMs(spent, 1500, LIMIT, now + 41000).live.length, 0, 'expired entry dropped');

  // Two entries: the wait ends when enough has aged out, not when all has.
  const two = [{ at: now - 50000, chars: 8000 }, { at: now - 10000, chars: 3000 }];
  eq(windowWaitMs(two, 4000, LIMIT, now).waitMs, 10000, 'frees the 8 000 entry at its own expiry');
});

check('windowWaitMs refuses a request larger than a whole window', () => {
  let threw = null;
  try {
    windowWaitMs([], 12000, 12000 - 1, 1_000_000);
  } catch (err) {
    threw = err.message;
  }
  ok(threw && /no amount of pacing admits this request/.test(threw), `expected a throw, got ${threw}`);
});

// ── WAV stream parser ──────────────────────────────────────────────────────

check('WAV parser returns exactly the payload, even split byte by byte', () => {
  const { wav, data } = makeWav({ seconds: 0.05 });
  const parser = createWavStreamParser();
  const out = [];
  for (const byte of wav) {
    const chunk = parser.feed(Buffer.from([byte]));
    if (chunk?.length) out.push(chunk);
  }
  const joined = Buffer.concat(out);
  eq(joined.length, data.length, 'payload length');
  ok(joined.equals(data), 'payload bytes differ');
  eq(parser.fmtChecked, true, 'fmt validated');
});

check('WAV parser passes bulk audio straight through after the header', () => {
  const { wav, data } = makeWav({ seconds: 0.05 });
  const parser = createWavStreamParser();
  const first = parser.feed(wav);
  ok(first && first.length === data.length, 'first feed returns the payload');
  const tail = Buffer.from([1, 2, 3, 4]);
  ok(parser.feed(tail).equals(tail), 'subsequent feeds are untouched');
});

check('WAV parser refuses a format change (16 kHz, stereo, 8-bit, non-WAV)', () => {
  for (const opts of [{ sampleRate: 16000 }, { channels: 2 }, { bits: 8 }]) {
    const { wav } = makeWav(opts);
    let err;
    try { createWavStreamParser().feed(wav); } catch (e) { err = e; }
    ok(err, `no error for ${JSON.stringify(opts)}`);
    eq(err.status, 502, 'status');
  }
  let err;
  try { createWavStreamParser().feed(Buffer.from('{"error":"nope"}'.padEnd(32, ' '), 'utf8')); } catch (e) { err = e; }
  ok(err, 'no error for non-RIFF bytes');
  eq(err.status, 502, 'non-RIFF status');
});

// ── SSE → PCM ──────────────────────────────────────────────────────────────

await checkAsync('SSE reader reassembles one WAV split across deltas', async () => {
  const { wav, data } = makeWav({ seconds: 0.2 });
  const sse = sseFromWav(wav, { chunkSize: 137 }); // many small deltas
  const out = await drain(Readable_from(pcmFromWavSse(streamOf(sse, 61))));
  eq(out.length, data.length, 'payload length');
  ok(out.equals(data), 'payload bytes differ');
});

await checkAsync('SSE reader stops at speech.audio.done and ignores unknown events', async () => {
  const { wav, data } = makeWav({ seconds: 0.05 });
  const sse = Buffer.concat([
    Buffer.from(sseFromWav(wav, { chunkSize: 4096 })),
    Buffer.from(`event: speech.audio.delta\ndata: ${JSON.stringify({ audio_data: Buffer.alloc(64).toString('base64') })}\n\n`),
  ]);
  const out = await drain(Readable_from(pcmFromWavSse(webStream(sse))));
  eq(out.length, data.length, 'a delta after done must not be appended');
});

await checkAsync('SSE reader turns an error event into a 502', async () => {
  const sse = Buffer.from(`event: error\ndata: ${JSON.stringify({ error: { message: 'upstream exploded' } })}\n\n`);
  const err = await throws(() => drain(Readable_from(pcmFromWavSse(webStream(sse)))), 'SSE error event');
  eq(err.status, 502, 'status');
  ok(/upstream exploded/.test(err.message), `message: ${err.message}`);
});

/** Local shim so the probe does not import node:stream twice. */
function Readable_from(iterable) {
  return require('node:stream').Readable.from(iterable);
}

// ── Catalogue ──────────────────────────────────────────────────────────────

await checkAsync('_reserveChars refuses a request no window could ever admit, as a typed 400', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  try {
    const adapter = new MistralAdapter();
    let err = null;
    try {
      await adapter._reserveChars(12001);
    } catch (e) {
      err = e;
    }
    ok(err, 'expected a throw');
    eq(err.status, 400, 'status');
    eq(err.code, 'invalid_request_error', 'code');
    ok(/chunking/.test(err.message), `message points at chunking: ${err.message}`);
    eq(adapter._charWindow.length, 0, 'nothing reserved by a refused request');
  } finally {
    delete process.env.MISTRAL_API_KEY;
  }
});

await checkAsync('_reserveChars spends the window and drops expired entries', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  try {
    const adapter = new MistralAdapter();

    // An entry older than the window no longer counts.
    adapter._charWindow = [{ at: Date.now() - 61000, chars: 12000 }];
    await adapter._reserveChars(1000);
    eq(adapter._charWindow.length, 1, 'expired entry dropped, new one recorded');
    eq(adapter._charWindow[0].chars, 1000, 'reserved chars');

    // Room remains for a second request inside the same minute.
    await adapter._reserveChars(10000);
    eq(adapter._charWindow.reduce((n, e) => n + e.chars, 0), 11000, 'window spent to 11 000');
  } finally {
    delete process.env.MISTRAL_API_KEY;
  }
});

await checkAsync('catalogue is complete, unique and stamped with the engine', async () => {
  const { voices } = await new MistralAdapter().listVoices();
  const presets = voices.filter(v => v.voice_type === 'mistral_preset');
  eq(presets.length, 66, 'preset count');
  const ids = presets.map(v => v.voice_id);
  eq(new Set(ids).size, ids.length, 'duplicate voice ids');
  ok(ids.includes('voice_481'), 'German voice voice_481 missing');
  ok(ids.includes('gb_jane_neutral'), 'Voxtral-2 slug gb_jane_neutral missing');
  for (const v of presets) {
    eq(v.engine, 'mistral', `${v.voice_id} engine`);
    eq(v.category, 'builtin', `${v.voice_id} category`);
    ok(v.language, `${v.voice_id} has no language`);
  }
  eq(presets.find(v => v.voice_id === 'voice_481').language, 'de', 'voice_481 language');
});

await checkAsync('an unlisted voice is forwarded, not rejected locally', async () => {
  await assertVoiceValid({ engineName: 'mistral', voiceName: 'voice_9999' });
});

// ── Clone store ────────────────────────────────────────────────────────────

const { wav: refWav } = makeWav({ seconds: 1 });

await checkAsync('cloneVoice refuses on the OpenRouter transport', async () => {
  const err = await throws(() => new MistralAdapter().cloneVoice({ audio: refWav, voice_name: 'probe-clone' }), 'openrouter clone');
  eq(err.status, 400, 'status');
  eq(err.code, 'voice_cloning_unavailable', 'code');
  ok(/MISTRAL_API_KEY/.test(err.message), 'message names the way forward');
});

await checkAsync('cloneVoice stores the clip and lists it as a cloned voice', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const adapter = new MistralAdapter();
  const result = await adapter.cloneVoice({ audio: refWav, voice_name: 'probe-clone' });
  eq(result.voice_id, 'probe-clone', 'voice_id');
  eq(result.category, 'cloned', 'category');
  eq(result.format, 'wav', 'detected format');

  const files = readdirSync(CLONE_DIR);
  ok(files.includes('probe-clone.wav'), `file not written: ${files.join(',')}`);

  const { voices } = await adapter.listVoices();
  const clone = voices.find(v => v.voice_id === 'probe-clone');
  ok(clone, 'clone missing from listVoices');
  eq(clone.voice_type, 'cloned', 'voice_type');
  eq(clone.engine, 'mistral', 'engine');
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('a stored clone renders through ref_audio, not voice_id', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const { wav } = makeWav({ seconds: 0.05 });
  stubFetch(() => new Response(sseFromWav(wav), { headers: { 'content-type': 'text/event-stream' } }));

  const stream = await new MistralAdapter().generatePcmStream({
    text: 'clone me', voice_name: 'probe-clone', model: PROVIDER_MODEL,
  });
  const bytes = await drain(stream);

  eq(lastRequest.url, 'https://api.mistral.ai/v1/audio/speech', 'endpoint');
  eq(lastRequest.opts.headers.Authorization, 'Bearer probe-mistral-key', 'auth header');
  eq(lastRequest.body.model, DIRECT_MODEL, 'model');
  eq(lastRequest.body.voice_id, undefined, 'voice_id must be absent for a clone');
  ok(typeof lastRequest.body.ref_audio === 'string' && lastRequest.body.ref_audio.length > 100, 'ref_audio sent');
  eq(lastRequest.body.response_format, 'wav', 'format');
  ok(bytes.length > 0, 'no audio bytes returned');

  globalThis.fetch = realFetch;
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('a clone cannot be used when the direct key is missing', async () => {
  const err = await throws(() => new MistralAdapter().generatePcmStream({
    text: 'x', voice_name: 'probe-clone', model: PROVIDER_MODEL,
  }), 'clone without key');
  eq(err.status, 400, 'status');
  ok(/direct Mistral API/.test(err.message), `message: ${err.message}`);
});

await checkAsync('clone names are validated', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  for (const name of ['../escape', 'with space', '', 'x'.repeat(80), '.hidden']) {
    const err = await throws(() => new MistralAdapter().cloneVoice({ audio: refWav, voice_name: name }), `name ${name}`);
    eq(err.status, 400, `status for ${JSON.stringify(name)}`);
  }
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('reference clips must be MP3 or WAV, and plausible in size', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const adapter = new MistralAdapter();
  const notAudio = Buffer.alloc(4096, 0x20);
  let err = await throws(() => adapter.cloneVoice({ audio: notAudio, voice_name: 'junk' }), 'junk bytes');
  eq(err.status, 400, 'junk status');
  err = await throws(() => adapter.cloneVoice({ audio: Buffer.alloc(10), voice_name: 'tiny' }), 'tiny clip');
  eq(err.status, 400, 'tiny status');
  delete process.env.MISTRAL_API_KEY;
});

check('audio sniffing distinguishes wav, mp3 and neither', () => {
  const { wav } = makeWav();
  eq(sniffAudio(wav), 'wav', 'wav');
  eq(sniffAudio(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)])), 'mp3', 'id3 mp3');
  eq(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00])), 'mp3', 'frame-sync mp3');
  eq(sniffAudio(Buffer.alloc(64, 0x20)), null, 'plain text');
});

await checkAsync('prepareReference leaves a short clip untouched and reports its duration', async () => {
  const { wav } = makeWav({ seconds: 3 });
  const prepared = await prepareReference(wav);
  eq(prepared.trimmed, false, 'trimmed flag');
  eq(prepared.kind, 'wav', 'kind');
  ok(Math.abs(prepared.seconds - 3) < 0.05, `seconds: ${prepared.seconds}`);
  ok(prepared.audio === wav, 'a short clip must not be re-encoded');
});

await checkAsync('prepareReference cuts a too-long clip below the 30 s provider cap', async () => {
  // 40 s of tone, then 3 s of silence at the end: the trim must land on speech
  // and land under 29.5 s, and the result must still be valid 24 kHz mono s16.
  const { wav } = makeWav({ seconds: 40 });
  const prepared = await prepareReference(wav);
  eq(prepared.trimmed, true, 'trimmed flag');
  eq(prepared.kind, 'wav', 'kind after trimming');
  ok(prepared.sourceSeconds > 39, `source seconds: ${prepared.sourceSeconds}`);
  ok(prepared.seconds <= 29.5, `still too long: ${prepared.seconds}`);
  ok(prepared.seconds > 5, `over-trimmed: ${prepared.seconds}`);

  const info = (() => {
    const parser = createWavStreamParser();
    const audio = parser.feed(prepared.audio);
    return { audio, ...wavInfoOf(prepared.audio) };
  })();
  eq(info.channels, 1, 'channels');
  eq(info.sampleRate, 24000, 'sampleRate');
  eq(info.bitsPerSample, 16, 'bits');
  ok(info.audio && info.audio.length === info.dataLen, 'payload matches the header');
});

await checkAsync('prepareReference rejects junk bytes with a 400', async () => {
  const err = await throws(() => prepareReference(Buffer.alloc(4096, 0x20)), 'junk');
  eq(err.status, 400, 'status');
});

await checkAsync('a stored over-long reference is trimmed and rewritten on first use', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  // Simulate a clone stored before the cap was enforced: a 40 s WAV on disk.
  const { wav } = makeWav({ seconds: 40 });
  writeFileSync(join(CLONE_DIR, 'legacy-long.wav'), wav);

  const { wav: streamWav } = makeWav({ seconds: 0.05 });
  stubFetch(() => new Response(sseFromWav(streamWav), { headers: { 'content-type': 'text/event-stream' } }));

  const stream = await new MistralAdapter().generatePcmStream({
    text: 'legacy clone', voice_name: 'legacy-long', model: PROVIDER_MODEL,
  });
  await drain(stream);

  const sent = Buffer.from(lastRequest.body.ref_audio, 'base64');
  const sentSeconds = wavDurationSecondsFor(sent);
  ok(sentSeconds !== null && sentSeconds <= 29.5, `reference sent is ${sentSeconds}s`);

  const healed = readFileSync(join(CLONE_DIR, 'legacy-long.wav'));
  ok(healed.length < wav.length, 'the stored clip was not rewritten shorter');
  ok(wavDurationSecondsFor(healed) <= 29.5, 'the rewritten clip is still too long');

  globalThis.fetch = realFetch;
  delete process.env.MISTRAL_API_KEY;
  await new MistralAdapter().deleteVoice('legacy-long');
});

await checkAsync('a stored short reference is sent untouched (no re-encode)', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const { wav } = makeWav({ seconds: 3 });
  writeFileSync(join(CLONE_DIR, 'short-ref.wav'), wav);

  const { wav: streamWav } = makeWav({ seconds: 0.05 });
  stubFetch(() => new Response(sseFromWav(streamWav), { headers: { 'content-type': 'text/event-stream' } }));
  await drain(await new MistralAdapter().generatePcmStream({
    text: 'short ref', voice_name: 'short-ref', model: PROVIDER_MODEL,
  }));

  ok(Buffer.from(lastRequest.body.ref_audio, 'base64').equals(wav), 'a short reference was altered');

  globalThis.fetch = realFetch;
  delete process.env.MISTRAL_API_KEY;
  await new MistralAdapter().deleteVoice('short-ref');
});

await checkAsync('cloneVoice stores what prepareReference prepared (trimmed to a WAV)', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const { wav } = makeWav({ seconds: 40 });
  const result = await new MistralAdapter().cloneVoice({ audio: wav, voice_name: 'long-clip' });
  eq(result.trimmed, true, 'trimmed');
  eq(result.format, 'wav', 'format');
  ok(result.seconds <= 29.5, `stored seconds: ${result.seconds}`);
  ok(readdirSync(CLONE_DIR).includes('long-clip.wav'), 'file not stored as wav');
  await new MistralAdapter().deleteVoice('long-clip');
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('deleteVoice removes a clone, refuses presets, 404s unknown ids', async () => {
  const adapter = new MistralAdapter();
  const gone = await adapter.deleteVoice('probe-clone');
  eq(gone.deleted, true, 'deleted');
  ok(!readdirSync(CLONE_DIR).includes('probe-clone.wav'), 'file still present');

  const presetErr = await throws(() => adapter.deleteVoice('voice_3150'), 'preset delete');
  eq(presetErr.status, 400, 'preset status');
  ok(/preset/.test(presetErr.message), 'message mentions preset');

  const unknownErr = await throws(() => adapter.deleteVoice('nope-not-a-voice'), 'unknown delete');
  eq(unknownErr.status, 404, 'unknown status');
});

await checkAsync('previewVoice renders the upload without storing it', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  const { wav } = makeWav({ seconds: 0.05 });
  stubFetch(() => new Response(sseFromWav(wav), { headers: { 'content-type': 'text/event-stream' } }));

  const before = readdirSync(CLONE_DIR).length;
  const { pcmStream } = await new MistralAdapter().previewVoice({
    audio: refWav, preview_text: 'Preview sentence.',
  });
  const bytes = await drain(pcmStream);

  ok(bytes.length > 0, 'no audio returned');
  ok(typeof lastRequest.body.ref_audio === 'string', 'ref_audio sent for the preview');
  eq(readdirSync(CLONE_DIR).length, before, 'preview must not write to the clone store');

  globalThis.fetch = realFetch;
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('mixVoices refuses instead of crashing', async () => {
  const err = await throws(() => new MistralAdapter().mixVoices(), 'mix');
  eq(err.status, 400, 'status');
});

// ── Transport error mapping ────────────────────────────────────────────────

await checkAsync('direct 404 → voice_not_found carrying the provider message', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  stubFetch(() => new Response(
    JSON.stringify({ object: 'error', message: "Voice 'voice_9999' not found.", type: 'invalid_voice', code: '1902' }),
    { status: 404, headers: { 'content-type': 'application/json' } },
  ));
  const err = await throws(() => new MistralAdapter().generatePcmStream({
    text: 'x', voice_name: 'voice_9999', model: PROVIDER_MODEL,
  }), 'direct 404');
  eq(err.status, 404, 'status');
  eq(err.code, 'voice_not_found', 'code');
  ok(/voice_9999/.test(err.message), `message: ${err.message}`);
  globalThis.fetch = realFetch;
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('direct: a 200 that is not an event stream is a 502', async () => {
  process.env.MISTRAL_API_KEY = 'probe-mistral-key';
  stubFetch(() => new Response(JSON.stringify({ audio_data: 'AAAA' }),
    { status: 200, headers: { 'content-type': 'application/json' } }));
  const err = await throws(() => new MistralAdapter().generatePcmStream({
    text: 'x', voice_name: 'voice_481', model: PROVIDER_MODEL,
  }), 'json 200');
  eq(err.status, 502, 'status');
  globalThis.fetch = realFetch;
  delete process.env.MISTRAL_API_KEY;
});

await checkAsync('OpenRouter: good stream, 404 mapping, wrong rate refused', async () => {
  const pcm = Buffer.alloc(1024, 7);
  stubFetch(() => new Response(pcm, { headers: { 'content-type': 'audio/pcm;rate=24000;channels=1' } }));
  let bytes = await drain(await new MistralAdapter().generatePcmStream({
    text: 'probe', voice_name: 'voice_481', model: PROVIDER_MODEL,
  }));
  eq(bytes.length, 1024, 'bytes returned');
  eq(lastRequest.url, 'https://openrouter.ai/api/v1/audio/speech', 'endpoint');
  eq(lastRequest.body.response_format, 'pcm', 'OpenRouter format');

  stubFetch(() => new Response(JSON.stringify({ error: { message: 'Provider returned 404', code: 404 } }),
    { status: 404, headers: { 'content-type': 'application/json' } }));
  let err = await throws(() => new MistralAdapter().generatePcmStream({
    text: 'x', voice_name: 'voice_9999', model: PROVIDER_MODEL,
  }), 'openrouter 404');
  eq(err.code, 'voice_not_found', '404 code');
  ok(/voice_9999/.test(err.message), '404 message names the voice');

  stubFetch(() => new Response(Buffer.alloc(32), { headers: { 'content-type': 'audio/pcm;rate=48000;channels=1' } }));
  err = await throws(() => new MistralAdapter().generatePcmStream({
    text: 'x', voice_name: 'voice_481', model: PROVIDER_MODEL,
  }), 'wrong rate');
  eq(err.status, 502, 'rate status');

  stubFetch(() => new Response(Buffer.alloc(32), { headers: { 'content-type': 'audio/pcm;rate=24000;channels=2' } }));
  err = await throws(() => new MistralAdapter().generatePcmStream({
    text: 'x', voice_name: 'voice_481', model: PROVIDER_MODEL,
  }), 'stereo');
  eq(err.status, 502, 'channels status');

  globalThis.fetch = realFetch;
});

await checkAsync('OPENROUTER_BASE_URL reroutes (EU in-region)', async () => {
  process.env.OPENROUTER_BASE_URL = 'https://eu.openrouter.ai/api/v1/';
  stubFetch(() => new Response(Buffer.alloc(16), { headers: { 'content-type': 'audio/pcm;rate=24000;channels=1' } }));
  await drain(await new MistralAdapter().generatePcmStream({ text: 'x', voice_name: 'voice_481', model: PROVIDER_MODEL }));
  eq(lastRequest.url, 'https://eu.openrouter.ai/api/v1/audio/speech', 'EU endpoint');
  delete process.env.OPENROUTER_BASE_URL;
  globalThis.fetch = realFetch;
});

// ── API surface ────────────────────────────────────────────────────────────

const app = Fastify();
registerAdminRoutes(app);
registerVoiceRoutes(app);
await app.ready();

await checkAsync('/v1/voices?engine=mistral serves the catalogue with no network call', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/voices?engine=mistral' });
  eq(res.statusCode, 200, 'status');
  const { voices } = JSON.parse(res.body);
  ok(voices.length >= 66, `only ${voices.length} voices`);
  const heidi = voices.find(v => v.voice_id === 'voice_481');
  ok(heidi, 'voice_481 missing');
  eq(heidi.engine, 'mistral', 'engine stamp');
  eq(heidi.language, 'de', 'language');
});

await checkAsync('/v1/models advertises Voxtral as the mistral default', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/models' });
  eq(res.statusCode, 200, 'status');
  const entry = JSON.parse(res.body).data.find(m => m.id === MODEL);
  ok(entry, `${MODEL} absent from /v1/models`);
  eq(entry.engine, 'mistral', 'engine');
  eq(entry.provider_model, PROVIDER_MODEL, 'provider_model');
  eq(entry.default, true, 'default flag');
});

await checkAsync('/v1/admin/engines lists mistral with its model catalog', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/admin/engines' });
  eq(res.statusCode, 200, 'status');
  const entry = JSON.parse(res.body).engines.find(e => e.name === 'mistral');
  ok(entry, 'mistral absent from /v1/admin/engines');
  eq(entry.defaultModel, MODEL, 'defaultModel');
  // The route reports health.status as a string; the transport itself is on
  // adapter.health() (asserted above).
  eq(entry.health, 'ready', 'health');
});

await app.close();
rmSync(CLONE_DIR, { recursive: true, force: true });

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}  ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
