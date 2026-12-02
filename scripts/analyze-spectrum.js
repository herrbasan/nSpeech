#!/usr/bin/env node
/**
 * Per-second spectral analysis of an audio file, via the bundled ffmpeg.
 *
 * Used to settle the Zonos3 degradation question (docs/handover_2026-11-16_zonos3.md §5):
 * "muffled" is a high-frequency story, so the metrics are chosen for it —
 *   rms      full-band level (dB) — the known ×1.6–2.1 ramp shows here
 *   hf       energy 4–9 kHz relative to total (dB) — the "muffled" metric
 *   centroid spectral centroid (Hz) — brightness, phoneme-dependent
 *   rolloff  frequency under which 85 % of energy sits (Hz) — drops when HF decays
 *   flatness spectral flatness (0–1) — noise-like vs tonal
 *
 * Usage:
 *   node scripts/analyze-spectrum.js <file> [--raw-f32] [--rate 44100] [--bin 1] [--json]
 *
 * --raw-f32 reads headerless float32 mono (the zonos3 engine's native stream).
 * Any other input goes through ffmpeg's demuxer (wav, mp3, …).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const FFMEPG = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'nvideo', 'deps', 'win', 'bin', 'ffmpeg.exe');

function parseArgs(argv) {
  const a = { bin: 1, rate: 44100, rawF32: false, rawS16: false, json: false, file: null };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--raw-f32') a.rawF32 = true;
    else if (v === '--raw-s16') a.rawS16 = true;
    else if (v === '--json') a.json = true;
    else if (v === '--bin') a.bin = Number(argv[++i]);
    else if (v === '--rate') a.rate = Number(argv[++i]);
    else if (!v.startsWith('--') && !a.file) a.file = v;
    else { console.error(`unknown arg ${v}`); process.exit(2); }
  }
  if (!a.file) { console.error('usage: analyze-spectrum.js <file> [--raw-f32|--raw-s16] [--rate N] [--bin s] [--json]'); process.exit(2); }
  return a;
}

/** Run ffmpeg with an -af chain, return ametadata=print stdout lines. */
function runFilter(args, chain) {
  const input = args.rawF32
    ? ['-f', 'f32le', '-ar', String(args.rate), '-ac', '1', '-i', args.file]
    : args.rawS16
      ? ['-f', 's16le', '-ar', String(args.rate), '-ac', '1', '-i', args.file]
      : ['-i', args.file];
  const r = spawnSync(FFMEPG, ['-hide_banner', '-nostats', '-loglevel', 'error',
    ...input, '-af', chain, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`ffmpeg failed (${r.status}): ${r.stderr.slice(0, 500)}`);
  return r.stdout;
}

/**
 * Parse ametadata=print output into [{t, [key]: value}] entries.
 * Frames look like:  frame:12  pts:553024  pts_time:12.530615  then key=value lines.
 */
function parseMetadata(out) {
  const frames = [];
  let cur = null;
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^frame:\d+\s+pts:\d+\s+pts_time:([\d.]+)/);
    if (m) { cur = { t: parseFloat(m[1]), kv: {} }; frames.push(cur); continue; }
    const kv = line.match(/^(lavfi\.[\w.\-]+)=(\S+)$/);
    if (kv && cur) cur.kv[kv[1]] = kv[2];
  }
  return frames;
}

const num = (s) => {
  const v = parseFloat(s);
  return Number.isFinite(v) ? v : null; // "-inf" (silent window) → null
};

/** Bucket frames into `bin`-second bins; `how` picks per-frame value → per-bin aggregate. */
function binFrames(frames, binSec, how) {
  const bins = new Map();
  for (const f of frames) {
    const v = how(f);
    if (v == null || !Number.isFinite(v)) continue;
    const b = Math.floor(f.t / binSec);
    if (!bins.has(b)) bins.set(b, []);
    bins.get(b).push(v);
  }
  return [...bins.entries()].sort((a, b) => a[0] - b[0])
    .map(([b, vs]) => ({ sec: b, n: vs.length, v: vs.reduce((s, x) => s + x, 0) / vs.length }));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const reset = Math.round(args.rate * args.bin);

  // Pass 1+2: full-band and 4–9 kHz band RMS. astats closes one window per `reset`
  // samples; the last frame in a bucket carries the final window value.
  const rmsChain = (band) =>
    `${band ? `highpass=f=4000,lowpass=f=9000,` : ''}astats=metadata=1:reset=${reset},` +
    `ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-`;
  const full = parseMetadata(runFilter(args, rmsChain(false)));
  const band = parseMetadata(runFilter(args, rmsChain(true)));
  const lastPerBin = (frames) => {
    const m = new Map();
    for (const f of frames) {
      const v = num(f.kv['lavfi.astats.Overall.RMS_level']);
      if (v == null) continue;
      m.set(Math.floor(f.t / args.bin), v); // later frames overwrite → last wins
    }
    return m;
  };
  const fullBins = lastPerBin(full);
  const bandBins = lastPerBin(band);

  // Pass 3: spectral stats per FFT window (2048 samples ≈ 46 ms @44.1k), averaged per bin.
  const spec = parseMetadata(runFilter(args,
    'aspectralstats=win_size=2048:win_func=hann:measure=centroid+rolloff+flatness,ametadata=mode=print:file=-'));
  // Keys carry the channel index: lavfi.aspectralstats.1.centroid
  const stat = (name) => (f) => num(f.kv[`lavfi.aspectralstats.1.${name}`]);
  const centroid = binFrames(spec, args.bin, stat('centroid'));
  const rolloff = binFrames(spec, args.bin, stat('rolloff'));
  const flatness = binFrames(spec, args.bin, stat('flatness'));

  const lastSec = Math.max(fullBins.size ? [...fullBins.keys()].at(-1) : 0, centroid.length ? centroid.at(-1).sec : 0);
  const rows = [];
  for (let s = 0; s <= lastSec; s++) {
    const rms = fullBins.get(s) ?? null;
    const hfRms = bandBins.get(s) ?? null;
    rows.push({
      sec: s,
      rms_db: rms != null ? +rms.toFixed(1) : null,
      hf_db: rms != null && hfRms != null ? +(hfRms - rms).toFixed(1) : null, // band energy relative to total
      centroid_hz: centroid.find(c => c.sec === s)?.v != null ? Math.round(centroid.find(c => c.sec === s).v) : null,
      rolloff_hz: rolloff.find(c => c.sec === s)?.v != null ? Math.round(rolloff.find(c => c.sec === s).v) : null,
      flatness: flatness.find(c => c.sec === s)?.v != null ? +flatness.find(c => c.sec === s).v.toFixed(3) : null,
    });
  }

  if (args.json) { console.log(JSON.stringify(rows)); return; }
  console.log(`  sec |   rms |    hf | centroid | rolloff | flatness`);
  for (const r of rows) {
    const f = (v, w) => v == null ? '-'.padStart(w) : String(v).padStart(w);
    console.log(`${String(r.sec).padStart(5)} | ${f(r.rms_db, 5)} | ${f(r.hf_db, 5)} | ${f(r.centroid_hz, 8)} | ${f(r.rolloff_hz, 7)} | ${f(r.flatness, 7)}`);
  }
}

main();
