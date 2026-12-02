#!/usr/bin/env node
/**
 * Sentence-strategy chunking probe (zonos3 drift fix, 2026-11-16).
 *
 * Engines whose registry entry sets `chunk_strategy: "sentence"` must get
 * whole-sentence chunks — never a comma split or hard cut — because their
 * per-request drift reset only helps if every request is small AND the text
 * is not mangled. This pins:
 *   1. packing: sentences accumulate up to maxChars, joined exactly as split
 *   2. an oversized sentence stands as its own chunk, unsplit (any punctuation inside)
 *   3. no content is lost or duplicated: chunks rejoin to the sentence sequence
 *   4. buildChunkRequests: overlap forced to 0, continuity fields still present
 *   5. generateChunkedStream: a sentence-strategy engine's plan honors the flag
 *      through the engine object, with the silence gap between chunks
 *   6. legacy behavior unchanged: without the flag, a long unpunctuated
 *      sentence is still hard-cut (the old budget is law for other engines)
 *
 * Usage: node scripts/probe-sentence-chunking.js
 */
import { strict as assert } from 'node:assert';
import { splitIntoChunks, buildChunkRequests, generateChunkedStream } from '../server/chunking.js';

let passed = 0;
const check = (name, fn) => {
  const r = fn();
  if (r && typeof r.then === 'function') {
    return r.then(() => { passed++; console.log(`  ok  ${name}`); });
  }
  passed++;
  console.log(`  ok  ${name}`);
  return undefined;
};

const SENTENCES = [
  'First sentence is short.',                       // 24
  'Second sentence is a little longer than the first one.', // 55
  'Third one lands here.',                          // 23
];
const LONG_WITH_COMMAS = 'This single sentence, which refuses to end, contains several commas, a semicolon; and still more words, far past any packing budget, yet must never be split at any of them.';
const LONG_UNPUNCTUATED = 'A '.repeat(120).trim() + ' sentence without any internal punctuation at all whatsoever';

// ── 1. packing ─────────────────────────────────────────────────────────────
check('sentenceOnly packs sentences up to maxChars', () => {
  const text = SENTENCES.join(' ');
  const chunks = splitIntoChunks(text, 80, { sentenceOnly: true });
  assert.deepEqual(chunks.map(c => c.text), [
    'First sentence is short. Second sentence is a little longer than the first one.', // 80 = budget
    'Third one lands here.',
  ]);
});

// ── 2. oversized sentence: own chunk, unsplit ──────────────────────────────
check('sentenceOnly never comma-splits an oversized sentence', () => {
  const text = ['Short one.', LONG_WITH_COMMAS, 'Also short.'].join(' ');
  const chunks = splitIntoChunks(text, 80, { sentenceOnly: true });
  assert.equal(chunks.length, 3);
  assert.equal(chunks[1].text, LONG_WITH_COMMAS);
  assert.ok(LONG_WITH_COMMAS.length > 80);
});

check('sentenceOnly never hard-cuts an unpunctuated oversized sentence', () => {
  const chunks = splitIntoChunks(LONG_UNPUNCTUATED, 80, { sentenceOnly: true });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text, LONG_UNPUNCTUATED);
});

// ── 3. lossless rejoin ──────────────────────────────────────────────────────
check('sentence sequence survives chunking (no loss, no duplication)', () => {
  const text = [...SENTENCES, LONG_WITH_COMMAS, 'End.'].join(' ');
  const chunks = splitIntoChunks(text, 90, { sentenceOnly: true });
  const rejoined = chunks.map(c => c.text).join(' ');
  const expected = [ ...SENTENCES, LONG_WITH_COMMAS, 'End.'].join(' ');
  assert.equal(rejoined, expected);
});

// ── 4. buildChunkRequests ───────────────────────────────────────────────────
check('buildChunkRequests forces overlap 0 and keeps continuity fields', () => {
  const text = SENTENCES.join(' ');
  const reqs = buildChunkRequests(text, 60, { overlapParagraphs: 3, sentenceOnly: true });
  assert.ok(reqs.length >= 2);
  for (const r of reqs) assert.equal(r.overlapText, '');
  assert.ok(reqs[1].chunkExtra.previous_text.length > 0);
});

// ── 5. generateChunkedStream plumbing ───────────────────────────────────────
await check('generateChunkedStream honors engine.sentenceChunking (plan + gap)', async () => {
  const text = SENTENCES.join(' ');
  const plans = [];
  const fakeEngine = {
    sentenceChunking: true,
    maxChars: 60,
    async *generatePcmStream(req) {
      plans.push(req.text);
      yield Buffer.alloc(4800, 0x7f); // 0.1 s of nonzero s16 @24k
    },
  };
  const stream = await generateChunkedStream({
    text, engine: fakeEngine, voiceName: 'x', extraBody: { chunk_silence_ms: 100 },
  });
  const parts = [];
  for await (const p of stream) parts.push(p);
  const out = Buffer.concat(parts);
  // plan is sentence-scale, not one 102-char request
  assert.ok(plans.length >= 2, `expected >=2 requests, got ${plans.length}: ${JSON.stringify(plans)}`);
  // n chunks × 4800 B + (n-1) × 100ms gap (2400 samples × 2 B = 4800 B)
  const gaps = plans.length - 1;
  assert.equal(
    out.length, plans.length * 4800 + gaps * 4800,
    `plans=${JSON.stringify(plans)} parts=${parts.map(p => p.length)}`,
  );
});

// ── 6. legacy behavior unchanged ────────────────────────────────────────────
check('without the flag, an unpunctuated sentence is still hard-cut', () => {
  const chunks = splitIntoChunks(LONG_UNPUNCTUATED, 80);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(c => c.text.length <= 80));
});

console.log(`\n${passed}/7 checks pass`);
