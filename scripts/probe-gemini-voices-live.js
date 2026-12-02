/**
 * Probe: how the Extended Voice Library ids and speech_metadata behave.
 *
 * Three questions the adapter's design depends on:
 *   1. Do `GET /v1beta/voices` ids (lowercase, e.g. "achernar") synthesize, or
 *      must the capitalised studio name be used?
 *   2. Does `speech_metadata.style` work on 3.8 (and on 3.1 preview)?
 *   3. What does an unknown `voice_...` id look like as an error?
 *
 *   node scripts/probe-gemini-voices-live.js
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

async function synth(label, { model = 'gemini-3.8-flash-tts', voice, text = 'One two three.', style }) {
  const content = {
    type: 'text',
    text,
    ...(style ? { annotations: [{ type: 'speech_metadata', style }] } : {}),
  };
  const resp = await fetch(`${BASE}/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: [{ type: 'user_input', content: [content] }],
      response_format: { type: 'audio', mime_type: 'audio/l16' },
      generation_config: { speech_config: [{ voice }] },
    }),
  });

  if (!resp.ok) {
    console.log(`  FAIL ${label}: HTTP ${resp.status} ${(await resp.text()).slice(0, 220)}`);
    return;
  }
  const data = await resp.json();
  let bytes = 0;
  let mime = '';
  for (const step of data.steps || []) {
    for (const part of step.content || []) {
      if (part.mime_type?.startsWith('audio/') && part.data) {
        bytes += Buffer.from(part.data, 'base64').length;
        mime = part.mime_type;
      }
    }
  }
  console.log(`  OK   ${label}: ${bytes} bytes, mime=${mime}`);
}

await synth('lowercase library id "achernar"', { voice: 'achernar' });
await synth('capitalised "Achernar"', { voice: 'Achernar' });
await synth('speech_metadata.style on 3.8', { voice: 'Kore', style: 'cheerful and friendly' });
await synth('speech_metadata.style on 3.1', { model: 'gemini-3.1-flash-tts-preview', voice: 'Kore', style: 'cheerful and friendly' });
await synth('unknown replicated-style id', { voice: 'voice_doesnotexist123' });
await synth('audio/l16 unary (headerless check)', { voice: 'Kore', text: 'Five.' });
