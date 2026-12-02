/**
 * Live check: does a 12 488-char request — the shape that answered 429 on
 * 2026-11-08 — now chunk and complete on the direct transport?
 *
 * Exercises the real path (chunk gate → planner → MistralAdapter → rate
 * pacing), not a re-implementation of it. The second chunk is the interesting
 * one: it can only succeed if `_reserveChars` held it back until the
 * 12 000-chars-per-minute window slid.
 *
 *   node scripts/probe-mistral-chunking-live.js [chars]
 *
 * Costs ~$0.16 at $13/M characters.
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

if (!env('MISTRAL_API_KEY')) throw new Error('MISTRAL_API_KEY required (direct transport)');
process.env.MISTRAL_API_KEY = env('MISTRAL_API_KEY');

const { resolveCloud } = await import('../server/cloud/registry.js');
const chunking = await import('../server/chunking.js');

const TARGET = Number(process.argv[2] || 12488);

const PARAGRAPHS = [
  'The question is not whether the machine can speak, but whether anyone still listens when it does.',
  'A long afternoon settles over the room, and the quiet machinery turns over once before it finds its pace.',
  'Every sentence carries the shape of the argument that produced it, which is why reading aloud is a test of writing.',
  'What follows is not an answer but a demonstration: the same paragraph, rendered again, heard rather than seen.',
  'There is a particular honesty in a voice that cannot interrupt, and a particular risk in one that never stops.',
];

let text = '';
for (let i = 0; text.length < TARGET; i++) {
  text += PARAGRAPHS[i % PARAGRAPHS.length] + '\n\n';
}
text = text.slice(0, TARGET);

const { adapter, model } = resolveCloud('mistral');
const maxChars = chunking.maxCharsFor(adapter, model);
const chunked = chunking.shouldChunk(text, adapter, model);

console.log(JSON.stringify({
  transport: adapter.transport(),
  model,
  chars: text.length,
  maxChars,
  chunked,
}));

if (!chunked) {
  console.error('FAIL: the reported 12 488-char shape is still sent as one request');
  process.exit(1);
}

const t0 = Date.now();
const stream = await chunking.generateChunkedStream({
  text,
  engine: adapter,
  voiceName: 'voice_3150',
  subModel: model,
  extraBody: {},
});

let bytes = 0;
try {
  for await (const part of stream) bytes += part.length;
} catch (err) {
  console.error('FAIL: the chunked render threw —', err.message);
  process.exit(1);
}

const ms = Date.now() - t0;
console.log(JSON.stringify({
  ok: true,
  pcmBytes: bytes,
  audioSeconds: Math.round(bytes / 48000),
  wallSeconds: Math.round(ms / 1000),
  realTimeFactor: Number((bytes / 48000 / (ms / 1000)).toFixed(1)),
}));
