/**
 * Probe: what does a Gemini TTS SSE stream actually carry, per model?
 *
 * The adapter pushes any `audio/*` delta straight into the s16le pipe, so the
 * mime_type of the delta decides whether that is correct or whether a RIFF
 * header lands mid-stream. Docs say 3.8 streams `audio/l16` and 3.1 streams
 * `audio/l16`; unary 3.8 is `audio/wav` (verified). This checks the deltas.
 *
 *   node scripts/probe-gemini-stream-deltas.js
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

async function stream(model, extra = {}) {
  console.log(`\n=== ${model} ${JSON.stringify(extra)} ===`);
  const resp = await fetch(`${BASE}/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: [{
        type: 'user_input',
        content: [{ type: 'text', text: 'One two three, testing the wire.' }],
      }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: 'Kore' }] },
      stream: true,
      ...extra,
    }),
  });

  if (!resp.ok) {
    console.log(`  HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
    return;
  }

  let buffer = '';
  const seen = new Map();
  let audioBytes = 0;
  let audioBlocks = 0;
  const heads = [];

  for await (const part of resp.body) {
    buffer += Buffer.from(part).toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);

      let eventName = null;
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) eventName = line.slice(7).trim();
        else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
      }
      if (!dataLines.length) continue;
      // Gemini terminates the stream with `data: [DONE]`, which is not JSON.
      if (dataLines.join('').trim() === '[DONE]') continue;

      const payload = JSON.parse(dataLines.join('\n'));
      const type = eventName ?? payload.event_type;
      seen.set(type, (seen.get(type) || 0) + 1);

      // Echo the shape of the first occurrence of each event type.
      if (seen.get(type) === 1) {
        const shape = JSON.stringify(payload);
        console.log(`  ${type}: ${shape.slice(0, 260)}`);
      }

      const delta = payload.delta;
      if (delta?.data && delta.mime_type?.startsWith('audio/')) {
        const buf = Buffer.from(delta.data, 'base64');
        audioBytes += buf.length;
        audioBlocks += 1;
        if (heads.length < 2) heads.push(buf.subarray(0, 4).toString('latin1'));
      }
    }
  }

  console.log(`  events: ${JSON.stringify([...seen])}`);
  console.log(`  audio blocks=${audioBlocks} bytes=${audioBytes} heads=${JSON.stringify(heads)}`);
}

await stream('gemini-3.1-flash-tts-preview');
await stream('gemini-3.8-flash-tts');
await stream('gemini-3.8-flash-lite-tts');
