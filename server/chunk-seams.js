/**
 * Per-chunk seam smoothing for engines whose output drifts within a single
 * request (zonos3: +1.4–2.5 dB RMS climb and −1…−3 dB HF decay over ~20 s,
 * saturating after; no engine knob removes it without breaking something
 * else — measured 2026-11-16, scripts/probe-zonos3-drift-matrix.js).
 *
 * Because the drift resets at every request, a chunk boundary is a contrast:
 * chunk N ends loud (and dull), chunk N+1 starts at opening level, bright,
 * often on a soft noise pre-roll. At paragraph scale that contrast reads as an
 * extreme break. This module removes the two components that are ours to fix:
 *
 *   head trim  — leading sub-speech windows (the engine's breath/noise
 *                pre-roll) are cut back to a short guard before the first
 *                speech window, with a fade-in so the cut never clicks.
 *   tail trim  — trailing sub-speech windows past a longer guard.
 *   level flatten — a slowly-varying gain (2 s smoothing, ±6 dB cap) holds the
 *                chunk at its opening speech level, so the end of chunk N
 *                meets the start of chunk N+1. Silence windows are skipped by
 *                the gain computation and never amplified.
 *
 * What it deliberately does NOT do: correct the HF tilt. That needs a
 * time-varying shelf; the tilt is 1–3 dB and render-dependent, and the level
 * step plus the noise pre-roll dominate the audible break.
 *
 * Input/output: s16le 24 kHz mono Buffers (the PCM contract).
 */
const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2;

const dbToLin = db => Math.pow(10, db / 20);

function windowRmsDb(pcm, startSample, nSamples) {
  let acc = 0;
  const end = Math.min(pcm.length / BYTES_PER_SAMPLE, startSample + nSamples);
  for (let i = startSample; i < end; i++) {
    const v = pcm.readInt16LE(i * BYTES_PER_SAMPLE) / 32768;
    acc += v * v;
  }
  const n = end - startSample;
  if (n <= 0) return null;
  const rms = Math.sqrt(acc / n);
  return 20 * Math.log10(rms + 1e-12);
}

function fade(buf, fromSamples, toSamples, direction) {
  const n = toSamples - fromSamples;
  if (n <= 0) return;
  for (let i = 0; i < n; i++) {
    const gain = direction === 'in' ? i / n : 1 - i / n;
    const pos = (fromSamples + i) * BYTES_PER_SAMPLE;
    buf.writeInt16LE(Math.round(buf.readInt16LE(pos) * gain), pos);
  }
}

/**
 * @param {Buffer} pcm s16le 24 kHz mono
 * @returns {Buffer} trimmed + level-flattened copy
 */
export function smoothSeams(pcm) {
  if (pcm.length < SAMPLE_RATE * BYTES_PER_SAMPLE) return pcm; // < 1 s: nothing to work with
  const totalSamples = pcm.length / BYTES_PER_SAMPLE;

  // ── speech-window scan (20 ms windows) ────────────────────────────────
  const win = Math.round(SAMPLE_RATE * 0.02);
  const SPEECH_DB = -35;   // below this a window is pre-roll/breath/room tone
  const SILENCE_DB = -45;  // below this a window is a pause, not speech

  const nWin = Math.floor(totalSamples / win);
  const rms = new Float64Array(nWin);
  for (let i = 0; i < nWin; i++) rms[i] = windowRmsDb(pcm, i * win, win);

  let firstSpeech = -1, lastSpeech = -1;
  for (let i = 0; i < nWin; i++) {
    if (rms[i] > SPEECH_DB) { if (firstSpeech < 0) firstSpeech = i; lastSpeech = i; }
  }
  if (firstSpeech < 0) return pcm; // silent chunk: leave it alone

  // ── head/tail trim ────────────────────────────────────────────────────
  const headGuard = Math.round(SAMPLE_RATE * 0.04);  // 40 ms
  const tailGuard = Math.round(SAMPLE_RATE * 0.12);  // 120 ms
  const startSample = Math.max(0, firstSpeech * win - headGuard);
  const endSample = Math.min(totalSamples, (lastSpeech + 1) * win + tailGuard);
  const out = Buffer.alloc((endSample - startSample) * BYTES_PER_SAMPLE);
  pcm.copy(out, 0, startSample * BYTES_PER_SAMPLE, endSample * BYTES_PER_SAMPLE);
  fade(out, 0, Math.round(SAMPLE_RATE * 0.005), 'in'); // 5 ms fade-in

  // ── level flatten (0.5 s analysis windows, 2 s smoothing) ────────────
  const bigWin = SAMPLE_RATE / 2;
  const nBig = Math.floor((endSample - startSample) / bigWin);
  if (nBig < 6) return out; // too short to flatten meaningfully
  const bigRms = new Array(nBig);
  for (let i = 0; i < nBig; i++) {
    bigRms[i] = windowRmsDb(out, i * bigWin, bigWin);
  }
  const isSpeech = bigRms.map(v => v > SILENCE_DB);
  const speechIdx = isSpeech.map((s, i) => s ? i : -1).filter(i => i >= 0);
  if (speechIdx.length < 3) return out;

  // Reference: the chunk's opening speech level (first ~2 s of speech).
  const refDb = speechIdx.slice(0, 4).reduce((s, i) => s + bigRms[i], 0) / Math.min(4, speechIdx.length);

  // Desired gain per window: pull speech back to the reference; hold pauses.
  const gainDb = new Array(nBig).fill(0);
  let lastGain = 0;
  for (let i = 0; i < nBig; i++) {
    if (isSpeech[i]) {
      lastGain = Math.max(-6, Math.min(6, refDb - bigRms[i]));
    }
    gainDb[i] = lastGain; // pauses inherit the surrounding speech gain
  }
  // Backfill: windows before the first speech get the first speech gain.
  const firstGain = gainDb[speechIdx[0]];
  for (let i = 0; i < speechIdx[0]; i++) gainDb[i] = firstGain;

  // 2 s smoothing (±2 windows) on the gain curve.
  const smooth = new Array(nBig);
  for (let i = 0; i < nBig; i++) {
    let acc = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(nBig - 1, i + 2); j++) { acc += gainDb[j]; n++; }
    smooth[i] = acc / n;
  }

  // Apply: linear interpolation between window centers.
  for (let i = 0; i < nBig; i++) {
    const from = i * bigWin;
    const to = Math.min((endSample - startSample), (i + 1) * bigWin);
    const nextGain = smooth[Math.min(nBig - 1, i + 1)];
    for (let s = from; s < to; s++) {
      const t = (s - from) / bigWin;
      const g = dbToLin(smooth[i] + (nextGain - smooth[i]) * t);
      const pos = s * BYTES_PER_SAMPLE;
      const v = Math.round(out.readInt16LE(pos) * g);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), pos);
    }
  }
  return out;
}
