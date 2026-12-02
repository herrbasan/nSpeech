/**
 * Probe: the custom-voice lifecycle on Gemini 3.8 — design, list, synthesise,
 * delete — plus the replication payload shape.
 *
 * Voice design is the one voice feature that can be verified end to end without
 * a human: it takes a text description, returns a `voice_...` id AND a
 * `sample_audio` WAV, so create → use → delete is fully testable.
 *
 * Replication cannot be completed here: it needs a consent recording of a real
 * adult speaker reciting a fixed sentence, and Google rejects synthetic audio.
 * The probe therefore checks the *payload shape* only — the error names the
 * first missing field, which is proof the field names are right.
 *
 *   node scripts/probe-gemini-voice-lifecycle.js
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function env(key) {
  if (process.env[key]) return process.env[key];
  const raw = readFileSync(resolve(ROOT, '.env'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && m[1] === key) return m[2].trim();
  }
  throw new Error(`${key} not found in .env`);
}

const KEY = env('GEMINI_API_KEY');
const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const H = { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' };

async function api(path, opts = {}) {
  const resp = await fetch(`${BASE}${path}`, { headers: H, ...opts });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* error bodies are sometimes plain text */ }
  return { status: resp.status, ok: resp.ok, json, text };
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── 1. Voice design ─────────────────────────────────────────────────────────

console.log('\n=== voice design ===');
let designed = null;

// `prompted.prompt` is wrong (the API answers "Unknown parameter 'prompt' at
// 'voice.prompted'"); `prompted.input` is the field.
const bad = await api('/voices', {
  method: 'POST',
  body: JSON.stringify({
    store: true,
    voice: { model: 'gemini-3.8-flash-tts', type: 'prompted', display_name: 'probe-bad', prompted: { prompt: 'x' } },
  }),
});
record('a wrong field name is rejected with a named error',
  bad.status === 400 && /Unknown parameter 'prompt'/.test(bad.text),
  bad.text.replace(/\s+/g, ' ').slice(0, 120));

const created = await api('/voices', {
  method: 'POST',
  body: JSON.stringify({
    store: true,
    voice: {
      model: 'gemini-3.8-flash-tts',
      type: 'prompted',
      display_name: 'nSpeech probe — warm astronomer',
      gender: 'male',
      language_code: 'en-GB',
      prompted: {
        input: 'A warm, thoughtful astronomer in his late 60s with a gentle British accent, speaking with quiet wonder.',
      },
    },
  }),
});

if (!created.ok) {
  record('voice design create', false, created.text.replace(/\s+/g, ' ').slice(0, 300));
} else {
  designed = created.json;
  record('voice design create', !!designed?.id, `id=${designed?.id} type=${designed?.type}`);

  const sample = designed?.sample_audio;
  const sampleBytes = sample?.data ? Buffer.from(sample.data, 'base64').length : 0;
  record('create returns sample_audio (WAV)', sampleBytes > 0,
    `mime=${sample?.mime_type} bytes=${sampleBytes} head=${sample?.data ? Buffer.from(sample.data, 'base64').subarray(0, 4).toString('latin1') : '-'}`);
}

// ── 2. It appears in the listing ────────────────────────────────────────────

console.log('\n=== listing ===');
const list = await api('/voices?page_size=1000&type=prompted');
const listed = list.json?.voices?.find(v => v.id === designed?.id);
record('a designed voice is listed by type=prompted', !!listed, listed ? `display_name=${listed.display_name}` : 'not found');

// ── 3. Synthesise with it ───────────────────────────────────────────────────

console.log('\n=== synthesis with the designed voice ===');
if (designed?.id) {
  const synth = await api('/interactions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gemini-3.8-flash-tts',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'One two three.' }] }],
      response_format: { type: 'audio', mime_type: 'audio/l16' },
      generation_config: { speech_config: [{ voice: designed.id }] },
    }),
  });
  let bytes = 0;
  for (const step of synth.json?.steps ?? []) {
    for (const part of step.content ?? []) {
      if (part.mime_type?.startsWith('audio/') && part.data) bytes += Buffer.from(part.data, 'base64').length;
    }
  }
  record('the designed voice synthesises', synth.ok && bytes > 0, `${bytes} bytes (${(bytes / 48000).toFixed(2)} s)`);
}

// ── 4. Delete ───────────────────────────────────────────────────────────────

console.log('\n=== delete ===');
if (designed?.id) {
  const del = await api(`/voices/${designed.id}`, { method: 'DELETE' });
  record('delete succeeds', del.ok, `HTTP ${del.status} ${del.text.replace(/\s+/g, ' ').slice(0, 120)}`);

  const after = await api('/voices?page_size=1000&type=prompted');
  const still = after.json?.voices?.some(v => v.id === designed.id);
  record('the deleted voice is gone from the listing', !still, still ? 'still listed' : 'absent');
}

// ── 5. Replication: payload shape only ─────────────────────────────────────

console.log('\n=== voice replication payload shape ===');

const voiceDir = join(ROOT, 'voices', 'mistral');
const wav = (() => {
  try {
    const file = readdirSync(voiceDir).find(f => /^herrbasan.*\.wav$/.test(f)) || readdirSync(voiceDir).find(f => f.endsWith('.wav'));
    return file ? readFileSync(join(voiceDir, file)) : null;
  } catch {
    return null;
  }
})();

if (!wav) {
  console.log('SKIP  no reference wav under voices/f5tts');
} else {
  const missingConsent = await api('/voices', {
    method: 'POST',
    body: JSON.stringify({
      store: true,
      voice: {
        model: 'gemini-3.8-flash-tts',
        type: 'replicated',
        display_name: 'nSpeech probe — replicate',
        replicated: {
          source_audio: { mime_type: 'audio/wav', data: wav.toString('base64') },
          consent_audio: { mime_type: 'audio/wav', data: '' },
        },
      },
    }),
  });
  record('replicated payload is accepted up to the consent clip',
    missingConsent.status === 400 && /consent/i.test(missingConsent.text),
    missingConsent.text.replace(/\s+/g, ' ').slice(0, 200));
}

const failed = results.filter(r => !r.ok).length;
console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}  ${results.length - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
