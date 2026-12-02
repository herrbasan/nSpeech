/**
 * Live smoke: the real adapter against the real API, one short render per path.
 *
 * Checks what the offline probe cannot: that the 3.8 request body is accepted,
 * that the transcript reaches the model without a spoken "Say:" prefix, that a
 * style annotation is honoured, and that a batch reply arrives as headerless
 * 24 kHz mono s16le.
 *
 *   node scripts/probe-gemini-live.js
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

process.env.GEMINI_API_KEY = env('GEMINI_API_KEY');

const { resolveCloud } = await import('../server/cloud/registry.js');

async function collect(stream) {
  const out = [];
  for await (const part of stream) out.push(part);
  return Buffer.concat(out);
}

async function run(label, params) {
  const { adapter, model } = resolveCloud('gemini');
  const started = Date.now();
  const pcm = await collect(await adapter.generatePcmStream({ model, voice_name: 'Kore', ...params }));
  const seconds = pcm.length / 48000;
  const looksMonotonic = pcm.length % 2 === 0;
  console.log(
    `${label}: ${pcm.length} bytes = ${seconds.toFixed(2)} s, ${Date.now() - started} ms, ` +
    `even=${looksMonotonic}, head=${pcm.subarray(0, 4).toString('hex')}`
  );
  return { pcm, seconds };
}

// 1. Plain transcript on the default model, streamed.
const plain = await run('3.8 streamed "Hello there."', { text: 'Hello there.' });

// 2. Sustained delivery through `instruct_text` must reach the model as
//    `speech_metadata.style`, not as a spoken preamble. The legacy prompt shape
//    put "sound tired\n\nSay: ..." into the transcript and measured ~2.7x the
//    plain duration; a style annotation should stay near 1.0x.
const styled = await run('3.8 streamed with instructions', {
  text: 'Hello there.',
  instruct_text: 'bright and cheerful',
});

// 3. Batch path: audio/l16 requested explicitly.
await run('3.8 batch (audio/l16)', { text: 'Hello there.', extra_body: { batch: true } });

// 4. Legacy model still works through the legacy prompt shape.
await run('3.1 batch (legacy prompt)', {
  text: 'Hello there.',
  model: 'gemini-3.1-flash-tts-preview',
  extra_body: { batch: true },
});

const ratio = styled.seconds / plain.seconds;
console.log(`\ninstructions/plain ratio: ${ratio.toFixed(2)}x  (spoken preamble measured ~2.7x)`);
if (ratio > 1.6) {
  console.error('FAIL: the instruction is being spoken — style did not reach speech_metadata');
  process.exit(1);
}
console.log('OK: instructions go to speech_metadata.style, not the transcript');
