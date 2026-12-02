#!/usr/bin/env node
/**
 * Zonos3 drift-mitigation matrix at CHUNK scale (2026-11-16 night).
 *
 * The seam break David hears (e2e-800-EN at ~54 s) is a brightness contrast:
 * chunk 1 ends dull (centroid 1824 Hz), chunk 2 starts bright (4068 Hz).
 * Level is flat — only HF drifts. So the fix must flatten the WITHIN-CHUNK HF
 * decay. The engine knobs never tested together at 50 s scale:
 *
 *   speaker_cfg_scale   — conditioning pull throughout the request
 *   condition_values    — pin the fmax (brightness) / loudness condition rows
 *
 * Each variant renders the SAME 745-char text (the real chunk 1) with the same
 * seed; scripts/analyze-spectrum.js yields per-2 s bins. Winner = smallest
 * first→last HF drift while keeping the absolute HF level high.
 *
 * Usage: node scripts/probe-zonos3-drift-matrix.js
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'logs', 'zonos3-eval', 'drift-matrix');
const ANALYZER = join(ROOT, 'scripts', 'analyze-spectrum.js');
const RATE = 44100;
const SEED = 1234;

const cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const BASE = `http://127.0.0.1:${cfg.engines.zonos3.port}`;

const TEXT = 'The swift brown fox crosses the silent, misty forest just before sunrise. She sells seashells by the seashore, collecting shells for her sister\u2019s small shop. Sixty-seven sensors scattered across the ceiling measured the sound in the spacious hall. Most scientists agree that simple explanations usually survive several skeptical reviews. The city\u2019s oldest cinema still shows silent films every second Sunday evening. He whispered a secret so soft that only the closest listener could sense it. Crossing the icy bridge slowly, the horses stepped carefully past the broken fence. A single candle lit the study, casting slow shadows across the ceiling and the shelves. The engine hissed softly as the train slid to a stop beside the station\u2019s edge.';

const VARIANTS = [
  { tag: 'base', body: {} },
  { tag: 'cfg2', body: { speaker_cfg_scale: 2 } },
  { tag: 'cfg3', body: { speaker_cfg_scale: 3 } },
  { tag: 'fmax-mid', body: { condition_values: { fmax: 15585.9 } } },
  { tag: 'fmax-hi', body: { condition_values: { fmax: 17765.6 } } },
  { tag: 'loud-20', body: { condition_values: { loudness: -20 } } },
  { tag: 'cfg2-fmax-hi', body: { speaker_cfg_scale: 2, condition_values: { fmax: 17765.6 } } },
  { tag: 'cfg3-loud-20', body: { speaker_cfg_scale: 3, condition_values: { loudness: -20 } } },
];

async function generate(body) {
  const resp = await fetch(`${BASE}/v2/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  if (!resp.ok) throw new Error(`${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  return Buffer.from(await resp.arrayBuffer());
}

const mean = a => a.reduce((s, x) => s + x, 0) / a.length;

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const b64 = readFileSync(join(ROOT, 'venv', 'zonos3', 'voices', 'Melon_EN.wav')).toString('base64');
  console.log(`${TEXT.length} chars, seed ${SEED}\n`);

  const results = [];
  for (const v of VARIANTS) {
    const t0 = Date.now();
    let pcm;
    try {
      pcm = await generate({
        text: TEXT, language: 'en_us', stream: true, seed: SEED,
        speaker_mode: 'embedding', speaker_audio_base64: b64,
        silence_prefill_frames: 0, ...v.body,
      });
    } catch (e) {
      console.log(`${v.tag.padEnd(13)} FAILED: ${e.message}`);
      continue;
    }
    const file = join(OUT_DIR, `${v.tag}.f32`);
    writeFileSync(file, pcm);
    const r = spawnSync(process.execPath, [ANALYZER, file, '--raw-f32', '--rate', String(RATE), '--bin', '2', '--json'],
      { encoding: 'utf8', maxBuffer: 1 << 27 });
    if (r.status !== 0) { console.log(`${v.tag}: analyzer failed`); continue; }
    const rows = JSON.parse(r.stdout);
    const dur = pcm.length / 4 / RATE;
    const hf = rows.filter(x => x.hf_db != null && x.sec < Math.floor(dur));
    const rms = rows.filter(x => x.rms_db != null && x.sec < Math.floor(dur));
    const hfFirst = mean(hf.slice(0, 3).map(x => x.hf_db));   // first ~6 s
    const hfLast = mean(hf.slice(-4).map(x => x.hf_db));      // last ~8 s
    const rmsFirst = mean(rms.slice(0, 3).map(x => x.rms_db));
    const rmsLast = mean(rms.slice(-4).map(x => x.rms_db));
    results.push({
      tag: v.tag, dur: +dur.toFixed(0),
      hf_first: +hfFirst.toFixed(1), hf_last: +hfLast.toFixed(1),
      hf_drift: +(hfLast - hfFirst).toFixed(2),
      rms_first: +rmsFirst.toFixed(1), rms_last: +rmsLast.toFixed(1),
      rms_drift: +(rmsLast - rmsFirst).toFixed(2),
      wall: ((Date.now() - t0) / 1000).toFixed(1),
    });
    console.log(`${v.tag.padEnd(13)} ${dur.toFixed(0)}s (wall ${results.at(-1).wall}s)  hf ${results.at(-1).hf_first} -> ${results.at(-1).hf_last} (drift ${results.at(-1).hf_drift})  rms ${results.at(-1).rms_first} -> ${results.at(-1).rms_last} (drift ${results.at(-1).rms_drift})`);
  }

  console.log('\n=== summary (drift = last 8 s minus first 6 s; smaller |drift| = flatter chunk = softer seam) ===');
  for (const r of results.sort((a, b) => Math.abs(a.hf_drift) - Math.abs(b.hf_drift))) {
    console.log(`${r.tag.padEnd(13)} hf_drift ${String(r.hf_drift).padStart(6)} dB  rms_drift ${String(r.rms_drift).padStart(6)} dB  hf_level ${r.hf_last}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
