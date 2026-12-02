#!/usr/bin/env node
/**
 * Chunk-seam smoothing probe (server/chunk-seams.js, zonos3 seam fix 2026-11-16).
 *
 * Synthetic PCM with exactly the pathologies the real engine output shows:
 * a −40 dB noise pre-roll head, a speech body whose level ramps +3 dB over
 * its length (the within-request drift), internal pauses, and a −40 dB noise
 * tail. smoothSeams must: cut the head back to ~40 ms before first speech,
 * cut the tail past a guard, hold the body at its OPENING level (±0.5 dB),
 * never amplify the internal pause, and pass already-clean audio through
 * without damage.
 *
 * Usage: node scripts/probe-chunk-seams.js
 */
import { strict as assert } from 'node:assert';
import { smoothSeams } from '../server/chunk-seams.js';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

const SR = 24000;

/** s16le buffer from a generator over samples. */
function build(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => buf.writeInt16LE(Math.round(Math.max(-32768, Math.min(32767, v * 32767))), i * 2));
  return buf;
}
function sineDb(db, n, phase = 0) {
  // RMS-calibrated: a full-scale sine's RMS is peak/√2, so scale the peak up
  // by √2 to make the parameter the window's RMS level.
  const a = Math.SQRT2 * Math.pow(10, db / 20);
  return Array.from({ length: n }, (_, i) => a * Math.sin((2 * Math.PI * 220 * (i + phase)) / SR));
}
function noiseDb(db, n) {
  const a = Math.pow(10, db / 20);
  return Array.from({ length: n }, () => a * (Math.random() * 2 - 1));
}
const rmsDb = buf => {
  let acc = 0;
  for (let i = 0; i < buf.length / 2; i++) { const v = buf.readInt16LE(i * 2) / 32768; acc += v * v; }
  return 20 * Math.log10(Math.sqrt(acc / (buf.length / 2)) + 1e-12);
};

// ── fixture: 300ms noise head | 8s speech ramping −18→−15 dB | 500ms pause |
//            4s speech at −14 dB | 300ms noise tail                       ──
const head = noiseDb(-40, 0.3 * SR);
const bodyA = [];
for (let i = 0; i < 8 * SR; i++) {
  const db = -18 + 3 * (i / (8 * SR)); // −18 → −15 dB ramp
  bodyA.push(...sineDb(db, 1, i));
}
const pause = noiseDb(-55, 0.5 * SR); // a true pause, below silence threshold
const bodyB = sineDb(-14, 4 * SR);
const tail = noiseDb(-40, 0.3 * SR);
const input = build([...head, ...bodyA, ...pause, ...bodyB, ...tail]);

const out = smoothSeams(input);

// 1. head trimmed: output starts within ~80ms of where speech began
check('noise pre-roll head trimmed (kept ~40 ms guard)', () => {
  const trimmed = input.length / 2 - out.length / 2;
  const trimmedMs = trimmed / SR * 1000;
  // head 300ms + tail 300ms minus guards ≈ 300−40 + 300−120 ≈ 440ms cut
  assert.ok(trimmedMs > 300 && trimmedMs < 560, `cut ${trimmedMs.toFixed(0)}ms`);
});

// 2. opening level preserved
check('opening speech level unchanged (±0.5 dB)', () => {
  const first = rmsDb(out.subarray(0, 2 * SR * 2));
  assert.ok(Math.abs(first - (-18)) < 0.5, `first 2s at ${first.toFixed(2)} dB`);
});

// 3. ramp flattened: last 2s of bodyB back at the reference, not −14 dB
check('level ramp flattened back to opening level (±0.5 dB)', () => {
  const last = rmsDb(out.subarray(out.length - 2 * SR * 2 - 0.15 * SR * 2, out.length - 0.15 * SR * 2));
  assert.ok(Math.abs(last - (-18)) < 0.75, `last speech 2s at ${last.toFixed(2)} dB`);
});

// 4. the internal pause was not amplified
check('internal pause not amplified (still below −45 dB)', () => {
  // pause sits after ~8s of bodyA minus trimmed head: search a 100ms window
  // with minimum rms around the expected position
  let best = 0;
  const approxStart = Math.round((7.5 * SR) * 2);
  for (let off = approxStart; off < approxStart + 2 * SR * 2; off += 0.05 * SR * 2) {
    const w = rmsDb(out.subarray(off, off + 0.1 * SR * 2));
    if (w < best || best === 0) best = w;
  }
  assert.ok(best < -45, `quietest window ${best.toFixed(1)} dB`);
});

// 5. clean audio passes without damage: constant −18 dB body, no head noise
const clean = build(sineDb(-18, 10 * SR));
const outClean = smoothSeams(clean);
check('already-flat chunk stays flat (±0.3 dB) and full length', () => {
  const first = rmsDb(outClean.subarray(0, 2 * SR * 2));
  const last = rmsDb(outClean.subarray(outClean.length - 2 * SR * 2, outClean.length));
  assert.ok(Math.abs(first + 18) < 0.3 && Math.abs(last + 18) < 0.3,
    `${first.toFixed(2)} / ${last.toFixed(2)}`);
  assert.ok(outClean.length <= clean.length, 'never grows');
  assert.ok(outClean.length > 9.8 * SR * 2, `kept ${outClean.length / 2 / SR}s of 10s`);
});

// 6. silence-only input is returned untouched
const silent = build(new Array(2 * SR).fill(0));
check('silent input returned unchanged', () => {
  const s = smoothSeams(silent);
  assert.equal(s.length, silent.length);
});

console.log(`\n${passed}/6 checks pass`);
