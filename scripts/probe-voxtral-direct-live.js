/**
 * Live probe — Mistral's OWN API (api.mistral.ai), not OpenRouter.
 *
 *   node scripts/probe-voxtral-direct-live.js [D1 A1 A2 B1 B2 C1 E1]
 *
 * Why this exists: OpenRouter's Mistral endpoints declare
 * `supports_voice_cloning: false`, so cloning is only reachable by calling
 * Mistral directly. This probe establishes the direct transport's shapes —
 * response encoding, PCM sample rate, cloning payloads, streaming events and
 * error bodies — because they differ from OpenRouter's (JSON + base64 vs a raw
 * bytestream).
 *
 * Spend: every successful render bills input characters ($13/M). Each test
 * here is a few dozen characters — the whole run is a fraction of a cent.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://api.mistral.ai/v1';
const MODEL = 'voxtral-mini-tts-3-0';
const REF_WAV = 'venv/f5tts/env/Lib/site-packages/f5_tts/infer/examples/basic/basic_ref_en.wav';

function env(key) {
  if (process.env[key]) return process.env[key];
  const raw = readFileSync(resolve(ROOT, '.env'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && m[1] === key) return m[2].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error(`${key} not found in .env`);
}

const API_KEY = env('MISTRAL_API_KEY');
process.env.MISTRAL_API_KEY ??= API_KEY;

const HEADERS = { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };

async function speech(body) {
  const started = Date.now();
  const resp = await fetch(`${BASE}/audio/speech`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
  const ctype = resp.headers.get('content-type') || '';
  const text = await resp.text();
  const ms = Date.now() - started;
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { ok: resp.ok, status: resp.status, ctype, ms, text, json };
}

/** Decode audio_data and describe it as s16le mono 24 kHz. */
function describe(base64) {
  const buf = Buffer.from(base64, 'base64');
  const samples = buf.length / 2;
  let peak = 0;
  let voiced = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (v > peak) peak = v;
    if (v > 200) voiced += 1;
  }
  return {
    bytes: buf.length,
    seconds24k: +(samples / 24000).toFixed(2),
    peak,
    voicedRatio: +(voiced / samples).toFixed(3),
  };
}

/** WAV header facts — the only way to learn the real sample rate, since PCM has no header. */
function wavInfo(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return { error: 'not a RIFF/WAVE file', magic: buf.toString('ascii', 0, 12) };
  }
  let offset = 12;
  let fmt = null;
  let dataLen = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataLen = size;
    }
    offset = body + size + (size % 2);
  }
  return { ...fmt, dataLen, fileBytes: buf.length };
}

/** WAV bytes → normalised-free int16 samples, with the header facts alongside. */
function wavToSamples(buf) {
  const info = wavInfo(buf);
  const data = buf.subarray(buf.length - info.dataLen);
  const samples = new Float64Array(Math.floor(data.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
  return { info, samples };
}

/**
 * Median F0 over voiced frames (autocorrelation, 60–600 Hz). A crude but
 * decisive speaker cue: cloning a female reference must not land on a male
 * preset's pitch.
 */
function estimateF0(samples, rate) {
  const frame = Math.round(rate * 0.043);
  const hop = Math.round(frame / 2);
  const values = [];
  for (let start = 0; start + frame < samples.length; start += hop) {
    let mean = 0;
    for (let i = 0; i < frame; i++) mean += samples[start + i];
    mean /= frame;
    const x = new Float64Array(frame);
    let energy = 0;
    for (let i = 0; i < frame; i++) { x[i] = samples[start + i] - mean; energy += x[i] * x[i]; }
    if (Math.sqrt(energy / frame) < 300) continue;
    let bestLag = -1;
    let bestR = 0;
    for (let lag = Math.round(rate / 600); lag <= Math.round(rate / 60); lag++) {
      let r = 0;
      let norm = 0;
      for (let i = 0; i + lag < frame; i++) { r += x[i] * x[i + lag]; norm += x[i] * x[i]; }
      const score = norm ? r / norm : 0;
      if (score > bestR) { bestR = score; bestLag = lag; }
    }
    if (bestR > 0.45 && bestLag > 0) values.push(rate / bestLag);
  }
  values.sort((a, b) => a - b);
  return {
    voicedFrames: values.length,
    medianHz: values.length ? Math.round(values[Math.floor(values.length / 2)]) : null,
  };
}

function line(tag, extra) {
  console.log(JSON.stringify({ test: tag, ...extra }));
}

const tests = {
  // A3 — wav vs pcm for the SAME input, back to back. If pcm has twice the
  // bytes of the wav payload, `pcm` is not 16-bit at 24 kHz and must not be
  // fed to nSpeech's 24 kHz pipeline.
  async A3() {
    const input = 'The quick brown fox jumps over the lazy dog and keeps running.';
    const w = await speech({ model: MODEL, input, voice_id: 'voice_3150', response_format: 'wav' });
    const p = await speech({ model: MODEL, input, voice_id: 'voice_3150', response_format: 'pcm' });
    const wavBytes = w.json?.audio_data ? Buffer.from(w.json.audio_data, 'base64') : null;
    const pcmBytes = p.json?.audio_data ? Buffer.from(p.json.audio_data, 'base64') : null;
    if (!wavBytes || !pcmBytes) return line('A3 wav vs pcm', { wav: w.status, pcm: p.status });
    const info = wavInfo(wavBytes);
    line('A3 wav vs pcm', {
      chars: input.length,
      wav: { ...info, seconds: +(info.dataLen / 2 / 24000).toFixed(2) },
      pcmBytes: pcmBytes.length,
      pcmSecondsAt24k_s16: +(pcmBytes.length / 2 / 24000).toFixed(2),
      pcmSecondsAt48k_s16: +(pcmBytes.length / 2 / 48000).toFixed(2),
      pcmSecondsAt24k_f32: +(pcmBytes.length / 4 / 24000).toFixed(2),
      ratioPcmToWavData: +(pcmBytes.length / info.dataLen).toFixed(2),
    });
  },

  // A4 — identify what `response_format: "pcm"` really carries. Two candidate
  // readings fit the 2× byte count: 48 kHz s16le, or 24 kHz float32. The
  // discriminator: in float32 the odd 16-bit halves are sign+exponent bytes and
  // cluster in a narrow band; in s16le they are ordinary samples.
  async A4() {
    const input = 'PCM format identification probe, speaking at a normal pace.';
    const w = await speech({ model: MODEL, input, voice_id: 'voice_3150', response_format: 'wav' });
    const p = await speech({ model: MODEL, input, voice_id: 'voice_3150', response_format: 'pcm' });
    const wav = w.json?.audio_data ? Buffer.from(w.json.audio_data, 'base64') : null;
    const pcm = p.json?.audio_data ? Buffer.from(p.json.audio_data, 'base64') : null;
    if (!wav || !pcm) return line('A4 pcm identity', { wav: w.status, pcm: p.status });

    const info = wavInfo(wav);
    const data = wav.subarray(wav.length - info.dataLen);

    const rms = (buf, stride) => {
      let sum = 0;
      let n = 0;
      for (let i = 0; i + 3 < buf.length; i += stride) {
        const v = buf.readInt16LE(i);
        sum += v * v;
        n += 1;
      }
      return Math.round(Math.sqrt(sum / Math.max(n, 1)));
    };

    // Odd 16-bit halves inside the float32 sign+exponent band.
    let inBand = 0;
    let total = 0;
    for (let i = 2; i + 1 < pcm.length; i += 4) {
      const half = pcm.readUInt16LE(i);
      if ((half >= 0x3800 && half <= 0x4100) || (half >= 0xB800 && half <= 0xC100)) inBand += 1;
      total += 1;
    }

    line('A4 pcm identity', {
      wavSeconds: +(info.dataLen / 2 / 24000).toFixed(2),
      meanAbs: {
        wav: rms(data, 2),
        pcmAt24k: rms(pcm, 2),
      },
      oddHalfInFloatBand: +(inBand / Math.max(total, 1)).toFixed(3),
      verdict: inBand / Math.max(total, 1) > 0.5
        ? 'float32 at 24 kHz (odd halves are exponent bytes)'
        : 's16le — 48 kHz (byte count is 2× the 24 kHz payload)',
    });
  },

  // C2 — streaming + wav: is the SSE stream one split container (RIFF header
  // once, in the first delta) or a series of complete WAV files? Decides
  // whether the direct transport can stream progressively.
  async C2() {
    const resp = await fetch(`${BASE}/audio/speech`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ model: MODEL, input: 'A short streaming test with a WAV container.', voice_id: 'voice_3150', response_format: 'wav', stream: true }),
    });
    const ctype = resp.headers.get('content-type') || '';
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deltas = [];
    let events = [];
    while (deltas.length < 4) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = text.indexOf('\n\n')) !== -1) {
        const block = text.slice(0, idx);
        text = text.slice(idx + 2);
        const eventName = /^event:\s*(.+)$/m.exec(block)?.[1];
        events.push(eventName);
        const dataLine = /^data:\s*(.+)$/m.exec(block)?.[1];
        if (eventName === 'speech.audio.delta' && dataLine) {
          const b = Buffer.from(JSON.parse(dataLine).audio_data || '', 'base64');
          deltas.push({ bytes: b.length, magic: b.subarray(0, 4).toString('ascii') });
        }
      }
    }
    reader.cancel().catch(() => {});
    line('C2 stream wav', { ctype, events: [...new Set(events)], deltas });
  },

  // V1 — saved voices: create → list → synth → delete. Establishes the shape
  // of a workspace voice (vs a preset) and whether DELETE is what we think.
  async V1() {
    const sample = readFileSync(resolve(ROOT, REF_WAV)).toString('base64');
    const created = await fetch(`${BASE}/audio/voices`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ name: 'nspeech-probe', sample_audio: sample, sample_filename: 'ref.wav', languages: ['en'] }),
    });
    const createdText = await created.text();
    line('V1a create voice', { ok: created.ok, status: created.status, body: createdText.slice(0, 500) });

    let created1 = null;
    try { created1 = JSON.parse(createdText); } catch { /* ignore */ }

    const list = await fetch(`${BASE}/audio/voices`, { headers: { 'Authorization': `Bearer ${API_KEY}` } });
    const listJson = await list.json();
    const mine = (listJson.items || []).filter((v) => v.type !== 'preset');
    line('V1b non-preset voices', { count: mine.length, sample: mine.slice(0, 2) });

    if (created1?.id) {
      const spoken = await speech({ model: MODEL, input: 'Saved voice probe.', voice_id: created1.id, response_format: 'pcm' });
      line('V1c synth with saved voice', {
        ok: spoken.ok, status: spoken.status,
        ...(spoken.json?.audio_data ? describe(spoken.json.audio_data) : { body: spoken.text.slice(0, 300) }),
      });

      const del = await fetch(`${BASE}/audio/voices/${created1.id}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${API_KEY}` } });
      const delText = await del.text();
      line('V1d delete voice', { ok: del.ok, status: del.status, body: delText.slice(0, 300) });
    }
  },

  // D2 — does ref_audio actually change the VOICE, or does it 200 while
  // synthesising the default speaker? Mean F0 of the reference vs a clone vs a
  // preset voice, same text: a clone should sit near the reference.
  async D2() {
    const text = 'The quick brown fox jumps over the lazy dog, and then it rests beneath the old oak tree.';

    const f0 = (samples, rate) => {
      const frame = Math.round(rate * 0.043);
      const hop = Math.round(frame / 2);
      const values = [];
      for (let start = 0; start + frame < samples.length; start += hop) {
        let mean = 0;
        for (let i = 0; i < frame; i++) mean += samples[start + i];
        mean /= frame;
        let energy = 0;
        const x = new Float64Array(frame);
        for (let i = 0; i < frame; i++) { x[i] = samples[start + i] - mean; energy += x[i] * x[i]; }
        if (Math.sqrt(energy / frame) < 300) continue;
        let bestLag = -1;
        let bestR = 0;
        for (let lag = Math.round(rate / 600); lag <= Math.round(rate / 60); lag++) {
          let r = 0;
          let norm = 0;
          for (let i = 0; i + lag < frame; i++) { r += x[i] * x[i + lag]; norm += x[i] * x[i]; }
          const score = norm ? r / norm : 0;
          if (score > bestR) { bestR = score; bestLag = lag; }
        }
        if (bestR > 0.45 && bestLag > 0) values.push(rate / bestLag);
      }
      values.sort((a, b) => a - b);
      const median = values.length ? values[Math.floor(values.length / 2)] : null;
      return { voicedFrames: values.length, medianHz: median ? Math.round(median) : null };
    };

    const toSamples = (wavBuf) => {
      const info = wavInfo(wavBuf);
      const data = wavBuf.subarray(wavBuf.length - info.dataLen);
      const out = new Float64Array(Math.floor(data.length / 2));
      for (let i = 0; i < out.length; i++) out[i] = data.readInt16LE(i * 2);
      return { info, samples: out };
    };

    const refBuf = readFileSync(resolve(ROOT, REF_WAV));
    const ref = toSamples(refBuf);

    const cloneRes = await speech({ model: MODEL, input: text, ref_audio: refBuf.toString('base64'), response_format: 'wav' });
    const presetRes = await speech({ model: MODEL, input: text, voice_id: 'voice_3150', response_format: 'wav' });
    const clone = cloneRes.json?.audio_data ? toSamples(Buffer.from(cloneRes.json.audio_data, 'base64')) : null;
    const preset = presetRes.json?.audio_data ? toSamples(Buffer.from(presetRes.json.audio_data, 'base64')) : null;

    line('D2 clone identity', {
      ref: { rate: ref.info.sampleRate, seconds: +(ref.samples.length / ref.info.sampleRate).toFixed(2), ...f0(ref.samples, ref.info.sampleRate) },
      clone: clone ? { rate: clone.info.sampleRate, seconds: +(clone.samples.length / clone.info.sampleRate).toFixed(2), ...f0(clone.samples, clone.info.sampleRate) } : cloneRes.status,
      preset: preset ? { rate: preset.info.sampleRate, seconds: +(preset.samples.length / preset.info.sampleRate).toFixed(2), ...f0(preset.samples, preset.info.sampleRate) } : presetRes.status,
    });
  },

  // D3 — the decisive cloning test: clone a FEMALE reference (Heidi) and a MALE
  // one (James), then synthesise the same text. If each clone lands near its own
  // reference's pitch, ref_audio really changes the speaker.
  async D3() {
    const refText = 'This recording is a reference for the cloning experiment, spoken at a normal pace.';
    const target = 'The quick brown fox jumps over the lazy dog, and then it rests beneath the old oak tree.';

    const render = async (body) => {
      const r = await speech({ model: MODEL, response_format: 'wav', ...body });
      if (!r.json?.audio_data) throw new Error(`render failed ${r.status}: ${r.text.slice(0, 200)}`);
      return Buffer.from(r.json.audio_data, 'base64');
    };

    const heidi = await render({ input: refText, voice_id: 'voice_481' });
    const james = await render({ input: refText, voice_id: 'voice_3150' });

    const out = {
      references: {
        voice_481_heidi: { seconds: +(wavToSamples(heidi).samples.length / 24000).toFixed(2), ...estimateF0(wavToSamples(heidi).samples, 24000) },
        voice_3150_james: { seconds: +(wavToSamples(james).samples.length / 24000).toFixed(2), ...estimateF0(wavToSamples(james).samples, 24000) },
      },
      targets: {},
    };

    for (const [label, ref] of [['clone_of_heidi', heidi], ['clone_of_james', james]]) {
      const buf = await render({ input: target, ref_audio: ref.toString('base64') });
      const { info, samples } = wavToSamples(buf);
      out.targets[label] = { rate: info.sampleRate, seconds: +(samples.length / info.sampleRate).toFixed(2), ...estimateF0(samples, info.sampleRate) };
    }
    for (const [label, id] of [['preset_voice_481', 'voice_481'], ['preset_voice_3150', 'voice_3150']]) {
      const buf = await render({ input: target, voice_id: id });
      const { info, samples } = wavToSamples(buf);
      out.targets[label] = { rate: info.sampleRate, seconds: +(samples.length / info.sampleRate).toFixed(2), ...estimateF0(samples, info.sampleRate) };
    }

    line('D3 clone identity', out);
  },

  // D1 — the voices API: does it list Mistral presets, or workspace voices only?
  async D1() {
    const resp = await fetch(`${BASE}/audio/voices`, { headers: { 'Authorization': `Bearer ${API_KEY}` } });
    const text = await resp.text();
    line('D1 list voices', { ok: resp.ok, status: resp.status, body: text.slice(0, 900) });
  },

  // A1 — PCM render: response encoding and (via duration) the real sample rate.
  async A1() {
    const r = await speech({ model: MODEL, input: 'Hello from the direct Mistral API.', voice_id: 'voice_3150', response_format: 'pcm' });
    if (!r.json?.audio_data) return line('A1 pcm', { ok: r.ok, status: r.status, ctype: r.ctype, keys: r.json ? Object.keys(r.json) : null, body: r.text.slice(0, 300) });
    line('A1 pcm', {
      ok: r.ok, status: r.status, ctype: r.ctype, ms: r.ms,
      keys: Object.keys(r.json), model: r.json.model, usage: r.json.usage,
      ...describe(r.json.audio_data),
    });
  },

  // A2 — WAV render: the header states the sample rate outright, so PCM's
  // implicit rate is proven rather than assumed.
  async A2() {
    const r = await speech({ model: MODEL, input: 'Hello from the direct Mistral API.', voice_id: 'voice_3150', response_format: 'wav' });
    if (!r.json?.audio_data) return line('A2 wav', { ok: r.ok, status: r.status, body: r.text.slice(0, 300) });
    const buf = Buffer.from(r.json.audio_data, 'base64');
    line('A2 wav', { ok: r.ok, status: r.status, ...wavInfo(buf) });
  },

  // B1 — the whole point: stateless cloning with ref_audio only (no voice_id).
  async B1() {
    const ref = readFileSync(resolve(ROOT, REF_WAV)).toString('base64');
    const r = await speech({ model: MODEL, input: 'Cloned voice through the direct API.', ref_audio: ref, response_format: 'pcm' });
    if (!r.json?.audio_data) return line('B1 ref_audio clone', { ok: r.ok, status: r.status, body: r.text.slice(0, 400) });
    line('B1 ref_audio clone', { ok: r.ok, status: r.status, ms: r.ms, ...describe(r.json.audio_data), usage: r.json.usage });
  },

  // B2 — ref_audio together with a preset voice_id: which wins?
  async B2() {
    const ref = readFileSync(resolve(ROOT, REF_WAV)).toString('base64');
    const r = await speech({ model: MODEL, input: 'Cloned voice through the direct API.', voice_id: 'voice_3150', ref_audio: ref, response_format: 'pcm' });
    if (!r.json?.audio_data) return line('B2 ref_audio+voice_id', { ok: r.ok, status: r.status, body: r.text.slice(0, 400) });
    line('B2 ref_audio+voice_id', { ok: r.ok, status: r.status, ms: r.ms, ...describe(r.json.audio_data) });
  },

  // C1 — streaming: event names and payload shape (SSE).
  async C1() {
    const resp = await fetch(`${BASE}/audio/speech`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ model: MODEL, input: 'Streaming probe sentence.', voice_id: 'voice_3150', response_format: 'pcm', stream: true }),
    });
    const ctype = resp.headers.get('content-type') || '';
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let deltas = 0;
    let doneEvent = null;
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = text.indexOf('\n\n')) !== -1) {
        const block = text.slice(0, idx);
        text = text.slice(idx + 2);
        const eventName = /^event:\s*(.+)$/m.exec(block)?.[1];
        const dataLine = /^data:\s*(.+)$/m.exec(block)?.[1];
        if (eventName === 'speech.audio.delta' && dataLine) {
          try { bytes += Buffer.from(JSON.parse(dataLine).audio_data || '', 'base64').length; } catch { /* ignore */ }
          deltas += 1;
        } else if (eventName === 'speech.audio.done') {
          doneEvent = dataLine ? dataLine.slice(0, 200) : '(no data)';
        }
      }
      if (bytes > 48000) break; // enough to characterise the stream
    }
    reader.cancel().catch(() => {});
    line('C1 stream', { status: resp.status, ctype, deltas, bytes, secondsAt24k: +(bytes / 2 / 24000).toFixed(2), doneEvent });
  },

  // E1 — unknown voice_id: status and body, which our error mapping keys on.
  async E1() {
    const r = await speech({ model: MODEL, input: 'x', voice_id: 'voice_9999', response_format: 'pcm' });
    line('E1 unknown voice', { ok: r.ok, status: r.status, body: r.text.slice(0, 400) });
  },

  // E2 — neither voice nor reference: the documented 400.
  async E2() {
    const r = await speech({ model: MODEL, input: 'x', response_format: 'pcm' });
    line('E2 no voice', { ok: r.ok, status: r.status, body: r.text.slice(0, 400) });
  },
};

const wanted = process.argv.slice(2).map((s) => s.toUpperCase());
for (const t of (wanted.length ? wanted : ['D1', 'A1', 'A2', 'B1', 'C1', 'E1', 'E2'])) {
  if (!tests[t]) { console.log(JSON.stringify({ test: t, ok: false, error: 'unknown test' })); continue; }
  await tests[t]();
}
