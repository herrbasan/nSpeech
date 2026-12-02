#!/usr/bin/env node
/**
 * Zonos3 startup-transient probe (2026-11-16, evening).
 *
 * David's ear verdict on sentence chunking: every chunk starts bright and
 * dulls within a second or two — the per-request transient itself is the
 * remaining problem. This probe measures it at 0.25 s resolution and tries
 * the engine's conditioning knobs against it:
 *
 *   speaker_cfg_scale  — "uncond + s·(cond−uncond)"; strengthens the speaker/
 *                        condition pull throughout the request
 *   condition_values.fmax — pin the brightness condition row explicitly
 *                        (unset = unknown bucket; the model improvises)
 *   silence_prefill_frames — codec-matched silence rows that open the stream
 *                        before speech (default 3 = 0.2 s)
 *
 * Each variant renders the SAME two sentences with the SAME seed and voice,
 * direct against /v2/generate; scripts/analyze-spectrum.js reports the first
 * seconds at 0.25 s bins plus a steady-state reference band.
 *
 * Usage: node scripts/probe-zonos3-transient.js [--voice Melon_EN|Wolfgang]
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'logs', 'zonos3-eval', 'transient');
const ANALYZER = join(ROOT, 'scripts', 'analyze-spectrum.js');
const RATE = 44100;
const SEED = 1234;
const BIN = 0.25;

const argVoice = process.argv.includes('--voice')
  ? process.argv[process.argv.indexOf('--voice') + 1] : 'Melon_EN';

const cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const BASE = `http://127.0.0.1:${cfg.engines.zonos3.port}`;

// Two sentences in one request: the transient lands on sentence 1, the tail
// of sentence 2 is the steady-state reference.
const TEXT_EN = 'Sixty-seven sensors scattered across the ceiling measured the sound in the spacious hall, and the technicians recorded every single reading. The measurement took most of the evening because each sensor needed its own careful calibration pass.';
const TEXT_DE = 'Siebenundsechzig Sensoren an der Decke maßen den Schall in der riesigen Halle, und die Techniker notierten jede einzelne Messung. Die Messung dauerte den ganzen Abend, weil jeder Sensor seine eigene sorgfältige Kalibrierung brauchte.';

const VARIANTS = [
  { tag: 'base', body: {} },
  { tag: 'prefill0', body: { silence_prefill_frames: 0 } },
  { tag: 'prefill1', body: { silence_prefill_frames: 1 } },
  { tag: 'prefill2', body: { silence_prefill_frames: 2 } },
  { tag: 'whole', body: { stream_decode: 'whole' } },
];

async function generate(body) {
  const resp = await fetch(`${BASE}/v2/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  if (!resp.ok) throw new Error(`${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  return Buffer.from(await resp.arrayBuffer());
}

function analyze(file) {
  const r = spawnSync(process.execPath, [ANALYZER, file, '--raw-f32', '--rate', String(RATE), '--bin', String(BIN), '--json'],
    { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`analyzer: ${r.stderr.slice(0, 300)}`);
  return JSON.parse(r.stdout);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const wolfgangId = (await (await fetch(`${BASE}/v2/speakers`)).json())
    .speakers.find(s => /wolfgang/i.test(s.label))?.id;

  const isClone = /^melon/i.test(argVoice);
  const voice = isClone
    ? { speaker_mode: 'embedding', speaker_audio_base64: readFileSync(join(ROOT, 'venv', 'zonos3', 'voices', `${argVoice}.wav`)).toString('base64') }
    : { speaker_mode: 'embedding', speaker_embedding_id: wolfgangId };
  const language = isClone ? 'en_us' : 'de';
  const text = isClone ? TEXT_EN : TEXT_DE;
  console.log(`voice ${argVoice} (${isClone ? 'clone' : 'shipped'}), ${text.length} chars, seed ${SEED}\n`);

  const results = [];
  for (const v of VARIANTS) {
    let pcm;
    try {
      pcm = await generate({ text, language, stream: true, seed: SEED, ...voice, ...v.body });
    } catch (e) {
      console.log(`${v.tag.padEnd(10)} FAILED: ${e.message}`);
      results.push({ tag: v.tag, error: e.message });
      continue;
    }
    const file = join(OUT_DIR, `${argVoice}-${v.tag}.f32`);
    writeFileSync(file, pcm);
    const rows = analyze(file);
    const dur = pcm.length / 4 / RATE;
    // transient window: first 4 s; steady: 6 s .. end (skip the middle transition)
    const early = rows.filter(r => r.sec * BIN < 4 && r.hf_db != null).map(r => r.hf_db);
    const steady = rows.filter(r => r.sec * BIN >= 6 && r.sec * BIN < Math.min(12, dur) && r.hf_db != null).map(r => r.hf_db);
    const maxEarly = early.length ? Math.max(...early) : null;
    const meanSteady = steady.length ? steady.reduce((s, x) => s + x, 0) / steady.length : null;
    const delta = maxEarly != null && meanSteady != null ? maxEarly - meanSteady : null;
    results.push({
      tag: v.tag, dur: +dur.toFixed(1),
      hf_first4: early.map(x => x.toFixed(1)).join(' '),
      max_early: maxEarly?.toFixed(1), steady_mean: meanSteady?.toFixed(1),
      step_db: delta?.toFixed(2),
    });
    console.log(`${v.tag.padEnd(10)} ${dur.toFixed(1)}s  hf[0..4s]=${results.at(-1).hf_first4}`);
    console.log(`${''.padEnd(10)} max_early=${results.at(-1).max_early} steady=${results.at(-1).steady_mean} STEP=${results.at(-1).step_db} dB`);
  }

  console.log('\n=== summary (hf = 4-9kHz band ratio, dB; STEP = bright start minus steady) ===');
  for (const r of results.filter(r => !r.error)) {
    console.log(`${r.tag.padEnd(10)} step ${r.step_db} dB   steady ${r.steady_mean} dB   (${r.dur}s)`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
