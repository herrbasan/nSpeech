/**
 * Probe: at what input size does Mistral's direct TTS API start refusing?
 *
 * Reported 2026-11-08: a 12 488-char request to `voxtral-mini-tts-3-0` answered
 * 429 `{type:"rate_limited", code:"1300"}` in 375 ms — far too fast to be a
 * token budget burning down mid-render. Either the request is too big, or the
 * workspace's per-minute allowance is smaller than one large request.
 *
 * Only the status matters here: a 200 has its body cancelled immediately, so
 * nothing waits for 20 minutes of audio.
 *
 *   node scripts/probe-mistral-size-limit.js [lengths...]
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

const KEY = env('MISTRAL_API_KEY');

const SENTENCE = 'The quiet machinery of a long afternoon turns over once, then settles. ';

function textOf(len) {
  let out = '';
  while (out.length < len) out += SENTENCE;
  return out.slice(0, len);
}

async function attempt(len) {
  const started = Date.now();
  const resp = await fetch('https://api.mistral.ai/v1/audio/speech', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'voxtral-mini-tts-3-0',
      input: textOf(len),
      voice_id: 'voice_3150',
      response_format: 'wav',
      stream: true,
    }),
  });
  const msToHeaders = Date.now() - started;

  const ratelimit = {};
  for (const [k, v] of resp.headers) {
    if (process.env.DUMP_ALL_HEADERS || /rate|retry|limit/i.test(k)) ratelimit[k] = v;
  }

  if (!resp.ok) {
    const body = (await resp.text()).slice(0, 300);
    return { len, status: resp.status, msToHeaders, ratelimit, body };
  }

  // Consume fully so the render really finishes and the character budget is
  // genuinely spent — that is what the next request in the window will face.
  let bytes = 0;
  for await (const part of resp.body) bytes += part.length;

  return { len, status: resp.status, msToHeaders, msTotal: Date.now() - started, bytes, ratelimit };
}

const lengths = process.argv.slice(2).map(Number).filter(n => Number.isFinite(n) && n > 0);
const plan = lengths.length ? lengths : [500, 2000, 4000, 6000, 8000, 10000, 12488];

for (const len of plan) {
  const r = await attempt(len);
  console.log(JSON.stringify(r));
  if (r.status === 429) break;
}
