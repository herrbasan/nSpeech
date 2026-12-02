/**
 * Probe: what Gemini TTS surface does this account actually have?
 *
 * Answers, without spending anything beyond one 5-character synthesis:
 *   - which TTS models /v1beta/models lists (3.8 Flash, 3.8 Flash-Lite?)
 *   - whether /v1beta/voices (Extended Voice Library + custom voices) is reachable
 *   - whether voice replication is gated behind a paid tier on this project
 *   - what a unary 3.8 render really returns (audio/wav with a RIFF header, per
 *     the docs) versus a streaming one (audio/l16, headerless)
 *
 *   node scripts/probe-gemini-models.js
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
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

function section(title) {
  console.log(`\n=== ${title} ===`);
}

async function listModels() {
  section('models');
  const resp = await fetch(`${BASE}/models?pageSize=200`, { headers: H });
  if (!resp.ok) {
    console.log(`  HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
    return;
  }
  const data = await resp.json();
  const tts = (data.models || []).filter(m => /tts/i.test(m.name));
  if (!tts.length) {
    console.log('  no tts models listed');
    return;
  }
  for (const m of tts) {
    console.log(`  ${m.name}  display="${m.displayName ?? ''}"  in=${m.inputTokenLimit ?? '?'} out=${m.outputTokenLimit ?? '?'}`);
  }
}

async function listVoices() {
  section('voices (GET /v1beta/voices)');
  const resp = await fetch(`${BASE}/voices?page_size=3`, { headers: H });
  const text = await resp.text();
  if (!resp.ok) {
    console.log(`  HTTP ${resp.status}: ${text.slice(0, 400)}`);
    return;
  }
  const data = JSON.parse(text);
  const voices = data.voices || [];
  console.log(`  ${voices.length} returned (page_size=3), next_page_token=${data.next_page_token ? 'yes' : 'no'}`);
  for (const v of voices) {
    console.log(`  ${v.id ?? v.name}  type=${v.type ?? '?'}  lang=${v.language_codes ?? v.languageCodes ?? '?'}  name=${v.display_name ?? v.displayName ?? ''}`);
  }
}

async function replicationAccess() {
  section('voice replication access (POST /v1beta/voices, deliberately invalid)');
  const resp = await fetch(`${BASE}/voices`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      store: true,
      voice: {
        model: 'gemini-3.8-flash-tts',
        type: 'replicated',
        display_name: 'probe-should-fail',
        replicated: {
          source_audio: { mime_type: 'audio/wav', data: '' },
          consent_audio: { mime_type: 'audio/wav', data: '' },
        },
      },
    }),
  });
  console.log(`  HTTP ${resp.status}: ${(await resp.text()).slice(0, 500)}`);
}

async function render(model, streaming) {
  section(`${model} — ${streaming ? 'streaming' : 'unary'}`);
  const body = {
    model,
    input: [{
      type: 'user_input',
      content: [{ type: 'text', text: 'Hello there.' }],
    }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice: 'Kore' }] },
  };
  if (streaming) body.stream = true;

  const resp = await fetch(`${BASE}/interactions`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify(body),
  });
  console.log(`  HTTP ${resp.status}  content-type=${resp.headers.get('content-type')}`);

  if (!resp.ok) {
    console.log(`  ${(await resp.text()).slice(0, 400)}`);
    return;
  }

  if (streaming) {
    let raw = '';
    for await (const part of resp.body) raw += Buffer.from(part).toString('utf8');
    const dataLines = raw.split(/\n\n/).filter(Boolean);
    console.log(`  ${dataLines.length} SSE blocks; first 2:`);
    for (const l of dataLines.slice(0, 2)) console.log(`    ${l.slice(0, 300)}`);
    return;
  }

  const data = await resp.json();
  const audio = [];
  for (const step of data.steps || []) {
    for (const part of step.content || []) {
      if (part.mime_type?.startsWith('audio/') && part.data) audio.push(part);
    }
  }
  console.log(`  output_audio: ${data.output_audio ? 'present' : 'absent'}  audio parts: ${audio.length}`);
  for (const part of audio) {
    const buf = Buffer.from(part.data, 'base64');
    const head = buf.subarray(0, 4).toString('latin1');
    console.log(`    mime=${part.mime_type} bytes=${buf.length} head="${head.replace(/[^\x20-\x7e]/g, '.')}" ${head === 'RIFF' ? '<-- WAV container' : '<-- headerless'}`);
  }
}

await listModels();
await listVoices();
await replicationAccess();

for (const model of ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']) {
  await render(model, false);
}
await render('gemini-3.8-flash-tts', true);
