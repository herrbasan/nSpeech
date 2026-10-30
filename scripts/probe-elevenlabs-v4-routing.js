/**
 * Probe: `eleven_v4_turbo` reaches ElevenLabs correctly (issue #7).
 *
 *   node scripts/probe-elevenlabs-v4-routing.js
 *
 * Issue #7 asked for the slug to be registered and routing verified with the
 * Melon 3 voice (tLz0KTPteAXd06XSE8k3). The registry work landed in 986e0cd;
 * this probe pins the whole request path offline so a future catalog edit
 * cannot silently drop the slug again.
 *
 * No provider call and no worker spawn: the outbound fetch is stubbed, and the
 * only engine resolution exercised is a cloud adapter.
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import { manager, engineNameFor } from '../server/engine/manager.js';
import { registerAdminRoutes } from '../server/api/admin.js';
import { resolveCloud, listCloudEngines } from '../server/cloud/registry.js';
import { shouldChunk } from '../server/chunking.js';
import { resolveSpeechParams } from '../server/speech-params.js';
import { assertVoiceValid } from '../server/voice-validation.js';

const ROOT = resolve(import.meta.dirname, '..');
const require = createRequire(join(ROOT, 'server', 'package.json'));
const Fastify = require('fastify');

const MODEL = 'eleven_v4_turbo';
const VOICE = 'tLz0KTPteAXd06XSE8k3'; // Melon 3

process.env.ELEVENLABS_API_KEY = 'probe-key-never-sent';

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
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}

function ok(value, what) {
  if (!value) throw new Error(what);
}

// ── Test seam: never touch the real .engine_state.json ─────────────────────
manager._persistState = () => {};
manager.currentEngine = 'kokoro';
manager.defaultEngine = 'kokoro';

// ── 1. Registry ────────────────────────────────────────────────────────────
check('resolveCloud maps the slug to the ElevenLabs adapter and its provider id', () => {
  const hit = resolveCloud(MODEL);
  ok(hit, 'resolveCloud returned null');
  eq(hit.adapter.constructor.name, 'ElevenLabsAdapter', 'adapter');
  eq(hit.model, MODEL, 'provider model');
});

check('the bare engine prefix still lands on the v4 turbo default', () => {
  const hit = resolveCloud('elevenlabs');
  eq(hit.model, MODEL, 'default model');
});

check('listCloudEngines advertises both v4 slugs with exactly one default', () => {
  const eleven = listCloudEngines().find((c) => c.name === 'elevenlabs');
  ok(eleven, 'elevenlabs engine missing');
  const ids = eleven.models.map((m) => m.id);
  ok(ids.includes('eleven_v4'), `eleven_v4 missing from ${ids.join(', ')}`);
  ok(ids.includes(MODEL), `${MODEL} missing from ${ids.join(', ')}`);
  const defaults = eleven.models.filter((m) => m.default);
  eq(defaults.length, 1, 'number of default models');
  eq(defaults[0].id, MODEL, 'default model');
  eq(eleven.defaultModel, MODEL, 'engine defaultModel');
});

check('engineNameFor keys defaults/presets to elevenlabs', () => {
  eq(engineNameFor(MODEL), 'elevenlabs', 'canonical engine name');
  eq(engineNameFor('eleven_v4'), 'elevenlabs', 'sibling slug');
});

// ── 2. Char limits and the chunk gate agree ────────────────────────────────
check('char limit is model-aware and the chunk gate reads the same number', () => {
  const adapter = resolveCloud(MODEL).adapter;
  eq(adapter.getMaxChars(MODEL), 9600, 'getMaxChars');
  eq(adapter.maxChars, 9600, 'maxChars (default model)');
  eq(shouldChunk('x'.repeat(9600), adapter, MODEL), false, '9600 chars stays whole');
  eq(shouldChunk('x'.repeat(9601), adapter, MODEL), true, '9601 chars chunks');
});

// ── 3. The outbound request ────────────────────────────────────────────────
const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), body: JSON.parse(init.body) });
  return new Response(Buffer.alloc(480), {
    status: 200,
    headers: { 'content-type': 'audio/pcm' },
  });
};

async function collect(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

const adapter = resolveCloud(MODEL).adapter;

await checkAsync('batch request carries model_id, PCM format and no forbidden params', async () => {
  calls.length = 0;
  const bytes = await collect(await adapter.generatePcmStream({
    text: 'Ein kurzer Satz für Melon 3.',
    voice_name: VOICE,
    speed: 1.2,
    extra_body: { batch: true, stability: 0.4, guidance_scale: 0.8, expressiveness: 0.5 },
    model: MODEL,
  }));
  eq(bytes.length, 480, 'audio bytes passed through');
  eq(calls.length, 1, 'one provider request');
  const { url, body } = calls[0];
  eq(body.model_id, MODEL, 'model_id');
  ok(url.includes(encodeURIComponent(VOICE)), `voice id in url: ${url}`);
  ok(url.includes('output_format=pcm_24000'), `pcm output: ${url}`);
  ok(!url.includes('optimize_streaming_latency'), 'v4 rejects optimize_streaming_latency');
  ok(!('previous_text' in body), 'no continuity context when not supplied');
  // v4 has no speed/style control — the API accepts them and ignores them, so
  // sending them is a silent no-op. Absence is the assertion.
  ok(!('speed' in body.voice_settings), `speed must not be sent on v4: ${JSON.stringify(body.voice_settings)}`);
  ok(!('style' in body.voice_settings), 'style must not be sent on v4');
  eq(body.voice_settings.stability, 0.4, 'stability passed through');
  eq(body.voice_settings.similarity_boost, 0.8, 'guidance_scale → similarity_boost');
});

await checkAsync('continuity context is forwarded on v4', async () => {
  calls.length = 0;
  await collect(await adapter.generatePcmStream({
    text: 'Der zweite Satz.',
    voice_name: VOICE,
    extra_body: { batch: true, previous_text: 'Der erste Satz.', next_text: 'Der dritte.' },
    model: MODEL,
  }));
  const { body } = calls[0];
  eq(body.previous_text, 'Der erste Satz.', 'previous_text');
  eq(body.next_text, 'Der dritte.', 'next_text');
});

await checkAsync('stream mode hits /stream and still omits the latency param', async () => {
  calls.length = 0;
  await collect(await adapter.generatePcmStream({
    text: 'Streaming.',
    voice_name: VOICE,
    extra_body: { batch: false },
    model: MODEL,
  }));
  const { url } = calls[0];
  ok(url.includes('/stream'), `stream endpoint: ${url}`);
  ok(!url.includes('optimize_streaming_latency'), 'no latency param on v4');
});

await checkAsync('language_code is forwarded, "auto" is omitted', async () => {
  calls.length = 0;
  await collect(await adapter.generatePcmStream({
    text: 'Deutsch.', voice_name: VOICE, extra_body: { batch: true, language: 'de' }, model: MODEL,
  }));
  eq(calls[0].body.language_code, 'de', 'explicit language');

  calls.length = 0;
  await collect(await adapter.generatePcmStream({
    text: 'Auto.', voice_name: VOICE, extra_body: { batch: true, language: 'auto' }, model: MODEL,
  }));
  ok(!('language_code' in calls[0].body), 'auto must not be sent as a literal');
});

globalThis.fetch = realFetch;
calls.length = 0;

// ── 4. Voice validation ────────────────────────────────────────────────────
await checkAsync('Melon 3 passes request-time voice validation', async () => {
  await assertVoiceValid({ engineName: 'elevenlabs', voiceName: VOICE });
});

await checkAsync('a non-ElevenLabs-shaped name is still a 404 before any provider call', async () => {
  let err = null;
  try {
    await assertVoiceValid({ engineName: 'elevenlabs', voiceName: 'Kimi' });
  } catch (e) {
    err = e;
  }
  ok(err, 'expected a rejection');
  eq(err.status, 404, 'status');
  eq(err.code, 'voice_not_found', 'code');
});

// ── 5. The request-resolution path speech.js actually calls ────────────────
await checkAsync('resolveSpeechParams yields the elevenlabs engine + v4 sub-model', async () => {
  const p = await resolveSpeechParams({ model: MODEL, voice: VOICE });
  eq(p.engine.constructor.name, 'ElevenLabsAdapter', 'engine');
  eq(p.subModel, MODEL, 'subModel');
  eq(p.engineName, 'elevenlabs', 'engineName');
  eq(p.voiceName, VOICE, 'voice');
});

// ── 6. The client-facing surface ───────────────────────────────────────────
const app = Fastify();
registerAdminRoutes(app);

await checkAsync('/v1/models advertises eleven_v4_turbo as the ElevenLabs default', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/models' });
  eq(res.statusCode, 200, 'status');
  const models = JSON.parse(res.body).data;
  const entry = models.find((m) => m.id === MODEL);
  ok(entry, `${MODEL} absent from /v1/models`);
  eq(entry.engine, 'elevenlabs', 'engine');
  eq(entry.provider_model, MODEL, 'provider_model');
  eq(entry.default, true, 'default flag');
  const v4 = models.find((m) => m.id === 'eleven_v4');
  ok(v4, 'eleven_v4 absent');
  eq(v4.default, false, 'eleven_v4 is not the default');
});

await app.close();

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}  ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
