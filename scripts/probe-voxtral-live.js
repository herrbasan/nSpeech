/**
 * Live probe — OpenRouter Voxtral TTS (mistralai/voxtral-mini-tts-3-0).
 *
 * Answers the questions the docs leave open, by asking the API:
 *   A  baseline render        — is PCM s16le 24 kHz mono, and how is it billed?
 *   B  unknown voice          — which status/code does a bad voice produce?
 *   C  speed                  — accepted, ignored, or 400?
 *   D  input_references       — does stateless voice cloning actually work?
 *   E  long input             — does the ~4k char ceiling exist?
 *   F  instructions           — accepted by Voxtral or rejected?
 *
 * Usage: node scripts/probe-voxtral-live.js [A B C D E F]
 *   Default = A B C D  (E costs ~$0.06 of characters).
 *
 * Spend: every successful render bills input characters ($13/M). Failed
 * requests are not billed. A–D cost well under $0.01 in total.
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = 'https://openrouter.ai/api/v1/audio/speech';
const MODEL = 'mistralai/voxtral-mini-tts-3-0';

function env(key) {
  if (process.env[key]) return process.env[key];
  const raw = readFileSync(resolve(ROOT, '.env'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && m[1] === key) return m[2].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error(`${key} not found in .env`);
}

const API_KEY = env('OPENROUTER_API_KEY');
// The adapter reads process.env (the server's config.js loads .env at startup);
// the probe must do the same before importing it.
process.env.OPENROUTER_API_KEY ??= API_KEY;

async function call(body) {
  const started = Date.now();
  const resp = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const ctype = resp.headers.get('content-type') || '';
  const genId = resp.headers.get('x-generation-id');
  const ms = Date.now() - started;

  if (!resp.ok) {
    const text = await resp.text();
    return { ok: false, status: resp.status, ctype, genId, ms, bytes: 0, body: text.slice(0, 300) };
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  return { ok: true, status: resp.status, ctype, genId, ms, bytes: buf.length, buf };
}

/** s16le mono at 24 kHz → seconds, and a crude "is this really PCM" check. */
function describePcm(buf) {
  const samples = buf.length / 2;
  const seconds = samples / 24000;
  let peak = 0;
  let nonZero = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const v = Math.abs(buf.readInt16LE(i));
    if (v > peak) peak = v;
    if (v > 200) nonZero++;
  }
  return {
    seconds: +seconds.toFixed(2),
    peak,
    voicedRatio: +(nonZero / samples).toFixed(3),
  };
}

function line(tag, r, extra = {}) {
  const base = {
    test: tag,
    ok: r.ok,
    status: r.status,
    ctype: r.ctype,
    bytes: r.bytes,
    ms: r.ms,
    genId: r.genId,
    ...extra,
  };
  if (!r.ok) base.error = r.body;
  console.log(JSON.stringify(base));
}

function refAudio({ withTranscript }) {
  const wav = readFileSync(resolve(ROOT, 'venv/f5tts/env/Lib/site-packages/f5_tts/infer/examples/basic/basic_ref_en.wav'));
  const parts = [
    { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wav.toString('base64')}` } },
  ];
  if (withTranscript) {
    parts.push({ type: 'text', text: 'Some call me nature, others call me mother nature.' });
  }
  return parts;
}

/** Duration stated by a WAV header (any sample rate), for before/after reporting. */
function wavHeaderSeconds(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  let offset = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  let dataLen = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(body + 2);
      rate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      dataLen = Math.min(size, buf.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!rate || dataLen == null) return null;
  return +(dataLen / (rate * channels * (bits / 8))).toFixed(2);
}

const tests = {
  // A — baseline: does PCM come back, and at what rate?
  async A() {
    const r = await call({ model: MODEL, input: 'Hello from nSpeech. This is a baseline probe.', voice: 'voice_3150', response_format: 'pcm' });
    if (r.ok) {
      const d = describePcm(r.buf);
      line('A baseline', r, d);
      // Written out for an ear check / ffprobe.
      const { writeFileSync } = await import('node:fs');
      writeFileSync(resolve(ROOT, '_scratch/voxtral-baseline.pcm'), r.buf);
    } else line('A baseline', r);
  },

  // B — unknown voice: 400 invalid_voice, 404, or 502?
  async B() {
    const r = await call({ model: MODEL, input: 'voice check', voice: 'not_a_voice_xyz', response_format: 'pcm' });
    line('B unknown-voice', r);
  },

  // C — speed: same sentence at three settings; duration decides whether it
  // is honoured or silently ignored (a 200 alone proves nothing).
  async C() {
    const sentence = 'The quick brown fox jumps over the lazy dog, and then it rests beneath the old oak tree.';
    for (const speed of [undefined, 0.7, 1.5]) {
      const body = { model: MODEL, input: sentence, voice: 'voice_3150', response_format: 'pcm' };
      if (speed !== undefined) body.speed = speed;
      const r = await call(body);
      const tag = `C speed=${speed ?? 'omitted'}`;
      if (r.ok) line(tag, r, describePcm(r.buf));
      else line(tag, r);
    }
  },

  // D — stateless cloning through input_references (the user's question).
  async D() {
    // D1: reference with a transcript, no `voice`.
    const r1 = await call({ model: MODEL, input: 'Cloned voice probe, one.', response_format: 'pcm', input_references: refAudio({ withTranscript: true }) });
    if (r1.ok) line('D clone+transcript', r1, describePcm(r1.buf));
    else line('D clone+transcript', r1);

    // D2: reference without a transcript.
    const r2 = await call({ model: MODEL, input: 'Cloned voice probe, two.', response_format: 'pcm', input_references: refAudio({ withTranscript: false }) });
    if (r2.ok) line('D clone-no-transcript', r2, describePcm(r2.buf));
    else line('D clone-no-transcript', r2);

    // D3: reference AND a preset voice — which wins?
    const r3 = await call({ model: MODEL, input: 'Cloned voice probe, three.', voice: 'voice_3150', response_format: 'pcm', input_references: refAudio({ withTranscript: true }) });
    if (r3.ok) line('D clone+voice', r3, describePcm(r3.buf));
    else line('D clone+voice', r3);
  },

  // E — long input: is there a character ceiling (docs say nothing, aggregators claim 4096)?
  async E() {
    const sentence = 'The quick brown fox jumps over the lazy dog. ';
    let text = '';
    while (text.length < 4000) text += sentence;
    text = text.slice(0, 4000);
    const r = await call({ model: MODEL, input: text, voice: 'voice_3150', response_format: 'pcm' });
    if (r.ok) line(`E long=${text.length}`, r, describePcm(r.buf));
    else line(`E long=${text.length}`, r);
  },

  // E8 — how high does the ceiling actually go? 8000 chars, if it passes,
  // means a 14K-char article needs 2 chunks instead of 4 (fewer seams).
  async E8() {
    const sentence = 'The quick brown fox jumps over the lazy dog. ';
    let text = '';
    while (text.length < 8000) text += sentence;
    text = text.slice(0, 8000);
    const r = await call({ model: MODEL, input: text, voice: 'voice_3150', response_format: 'pcm' });
    if (r.ok) line(`E8 long=${text.length}`, r, describePcm(r.buf));
    else line(`E8 long=${text.length}`, r);
  },

  // G — the documented voice enum is the catalogue: spot-check a German
  // preset and a Voxtral-2 style slug.
  async G() {
    for (const voice of ['voice_481', 'gb_jane_neutral']) {
      const r = await call({ model: MODEL, input: 'Voice spot check.', voice, response_format: 'pcm' });
      if (r.ok) line(`G voice=${voice}`, r, describePcm(r.buf));
      else line(`G voice=${voice}`, r);
    }
  },

  // H — determinism + caching: the same text twice. Identical bytes and an
  // instant second call means the provider caches; different bytes mean every
  // render is fresh (which the render cache's value depends on).
  async H() {
    const text = 'Caching probe. ' + 'A fairly ordinary sentence about nothing in particular. '.repeat(12);
    const a = await call({ model: MODEL, input: text, voice: 'voice_3150', response_format: 'pcm' });
    const b = await call({ model: MODEL, input: text, voice: 'voice_3150', response_format: 'pcm' });
    if (!a.ok || !b.ok) { line('H cache', a.ok ? b : a); return; }
    const { createHash } = await import('node:crypto');
    const h = buf => createHash('sha256').update(buf).digest('hex').slice(0, 16);
    console.log(JSON.stringify({
      test: 'H determinism', chars: text.length,
      firstMs: a.ms, secondMs: b.ms,
      firstSec: describePcm(a.buf).seconds, secondSec: describePcm(b.buf).seconds,
      identical: h(a.buf) === h(b.buf), hashA: h(a.buf), hashB: h(b.buf),
    }));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(resolve(ROOT, '_scratch/voxtral-cache-a.pcm'), a.buf);
    writeFileSync(resolve(ROOT, '_scratch/voxtral-cache-b.pcm'), b.buf);
  },

  // I — does doubling the input double the audio, or does the provider repeat
  // a shorter render? Duration ratio answers it without listening.
  async I() {
    const one = 'One sentence, spoken once, for the duplication check.';
    const r1 = await call({ model: MODEL, input: one, voice: 'voice_3150', response_format: 'pcm' });
    const r2 = await call({ model: MODEL, input: `${one} ${one} ${one} ${one}`, voice: 'voice_3150', response_format: 'pcm' });
    const d1 = r1.ok ? describePcm(r1.buf).seconds : null;
    const d2 = r2.ok ? describePcm(r2.buf).seconds : null;
    console.log(JSON.stringify({
      test: 'I duplication', once: d1, fourTimes: d2,
      ratio: d1 && d2 ? +(d2 / d1).toFixed(2) : null,
      onceMs: r1.ms, fourMs: r2.ms,
      note: 'ratio ≈ 4 means real generation; ≈ 1 means the provider repeated itself',
    }));
  },

  // J — the Ghost fixture is 14,123 chars. If a single request carries it,
  // longer articles need zero chunk seams, which is strictly better than
  // stitching. This is the expensive probe (~$0.21) and worth it once.
  async J() {
    const sentence = 'The quick brown fox jumps over the lazy dog. ';
    let text = '';
    while (text.length < 15000) text += sentence;
    text = text.slice(0, 15000);
    const r = await call({ model: MODEL, input: text, voice: 'voice_3150', response_format: 'pcm' });
    if (r.ok) line(`J long=${text.length}`, r, describePcm(r.buf));
    else line(`J long=${text.length}`, r);
  },

  // K — is there any passthrough route for cloning? `provider.options` is a
  // generic escape hatch; Mistral's own field is `ref_audio` (base64).
  async K() {
    const wav = readFileSync(resolve(ROOT, 'venv/f5tts/env/Lib/site-packages/f5_tts/infer/examples/basic/basic_ref_en.wav'));
    for (const withVoice of [false, true]) {
      const body = {
        model: MODEL,
        input: 'Passthrough cloning probe.',
        response_format: 'pcm',
        provider: { options: { ref_audio: wav.toString('base64') } },
      };
      if (withVoice) body.voice = 'voice_3150';
      const r = await call(body);
      const tag = `K provider.options ref_audio voice=${withVoice ? 'voice_3150' : 'omitted'}`;
      if (r.ok) line(tag, r, describePcm(r.buf));
      else line(tag, r);
    }
  },

  // L — end-to-end through the ADAPTER: the real generatePcmStream, the real
  // tag mapping, the real stream handoff. Proves the integration, not the API.
  async L() {
    const { MistralAdapter } = await import('../server/cloud/mistral.js');
    const started = Date.now();
    const stream = await new MistralAdapter().generatePcmStream({
      text: 'Der Abgrund blickt zurück, und das ist gut so.',
      voice_name: 'voice_481',
      extra_body: { emotion: 'calm', pace: 'slow' },
      model: 'mistralai/voxtral-mini-tts-3-0',
    });
    const chunks = [];
    for await (const c of stream) chunks.push(Buffer.from(c));
    const buf = Buffer.concat(chunks);
    console.log(JSON.stringify({
      test: 'L adapter end-to-end', ok: true, bytes: buf.length,
      ms: Date.now() - started, ...describePcm(buf),
    }));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(resolve(ROOT, '_scratch/voxtral-adapter-probe.pcm'), buf);
  },

  // M — the whole server path: POST /v1/audio/speech through speech.js,
  // params resolution, voice validation, the adapter and the ffmpeg transcode.
  // No manager init, no worker spawn: `mistral` resolves to a cloud adapter.
  async M() {
    const { createRequire } = await import('node:module');
    const { join } = await import('node:path');
    const require = createRequire(join(ROOT, 'server', 'package.json'));
    const Fastify = require('fastify');
    const { registerSpeechRoute } = await import('../server/api/speech.js');

    const app = Fastify();
    registerSpeechRoute(app);
    await app.ready();

    const started = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/audio/speech',
      payload: {
        model: 'mistral',
        input: 'Guten Tag. Dies ist ein Test der Voxtral-Stimme über nSpeech.',
        voice: 'voice_481',
        response_format: 'mp3',
        extra_body: { emotion: 'warm' },
      },
    });
    await app.close();

    console.log(JSON.stringify({
      test: 'M /v1/audio/speech', ok: res.statusCode === 200, status: res.statusCode,
      ctype: res.headers['content-type'],
      streamMode: res.headers['x-stream-mode'],
      renderCache: res.headers['x-render-cache'],
      bytes: res.rawPayload?.length ?? 0,
      ms: Date.now() - started,
      ...(res.statusCode === 200 ? {} : { error: res.body.slice(0, 300) }),
    }));
  },

  // N — ear-test clips through the full route (mp3), written to _scratch.
  // *.mp3 is gitignored, so this leaves the tree clean. The third clip is a
  // VOICE CLONE made from the first clip's own audio, for an A/B by ear.
  async N() {
    const { createRequire } = await import('node:module');
    const { join } = await import('node:path');
    const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');

    const dir = mkdtempSync(join(tmpdir(), 'nspeech-mistral-ear-'));
    process.env.NSPEECH_MISTRAL_VOICES_DIR = dir;

    const require = createRequire(join(ROOT, 'server', 'package.json'));
    const Fastify = require('fastify');
    const { registerSpeechRoute } = await import('../server/api/speech.js');
    const { MistralAdapter } = await import('../server/cloud/mistral.js');

    const app = Fastify();
    registerSpeechRoute(app);
    await app.ready();

    const render = async (body) => {
      const res = await app.inject({ method: 'POST', url: '/v1/audio/speech', payload: { response_format: 'mp3', ...body } });
      if (res.statusCode !== 200) throw new Error(`${res.statusCode}: ${res.body.slice(0, 200)}`);
      return res.rawPayload;
    };

    const deText = 'Der Abgrund blickt zurück. Es ist eine dieser Nächte, in denen die Stadt ihre Stimme senkt '
      + 'und nur noch das Ticken der Heizung übrig bleibt. Ich sitze am Fenster, ein Glas Wasser vor mir, '
      + 'und zähle die Minuten, bis der erste Zug vorbeifährt.';
    const deCloneText = 'Nichts daran ist besonders. Und doch hat jeder Satz, den ich in den letzten Stunden '
      + 'geschrieben habe, genau auf diesen Moment gewartet.';

    const clips = [];

    // 1 — preset German voice
    const de = await render({ model: 'mistral', voice: 'voice_481', input: deText });
    clips.push({ file: 'voxtral-ear-test-de.mp3', bytes: de });

    // 2 — English preset with delivery tags
    const en = await render({
      model: 'mistral', voice: 'gb_jane_neutral', input:
        'The drill begins at the kitchen table, not in the yard. She sets the cup down, counts '
        + 'three breaths, and says the sentence she has rehearsed since Tuesday.',
      extra_body: { emotion: 'reflective', pace: 'slow' },
    });
    clips.push({ file: 'voxtral-ear-test-en.mp3', bytes: en });

    // 3 — a clone of clip 1, speaking different text in the same language
    const adapter = new MistralAdapter();
    const cloned = await adapter.cloneVoice({ audio: de, voice_name: 'ear-clone-de' });
    const deCloned = await render({ model: 'mistral', voice: 'ear-clone-de', input: deCloneText });
    clips.push({ file: 'voxtral-ear-test-clone-de.mp3', bytes: deCloned });
    await adapter.deleteVoice('ear-clone-de');

    await app.close();
    rmSync(dir, { recursive: true, force: true });

    for (const clip of clips) {
      const out = resolve(ROOT, '_scratch', clip.file);
      writeFileSync(out, clip.bytes);
      console.log(JSON.stringify({ test: `N ${clip.file}`, ok: true, bytes: clip.bytes.length, out, ...(clip.note || {}) }));
    }
    console.log(JSON.stringify({ test: 'N clone', cloned_from: 'voxtral-ear-test-de.mp3', voice: cloned.voice_id }));
  },

  // S — heal a stored reference that predates the 30 s cap, using the REAL
  // voice already on disk. Prints the duration before and after, then renders.
  async S() {
    const { readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = resolve(ROOT, 'voices', 'mistral');
    const name = process.argv[3] || 'herrbasan-de';

    const { MistralAdapter } = await import('../server/cloud/mistral.js');
    const adapter = new MistralAdapter();

    const path = adapter._resolveClone(name);
    if (!path) return line('S heal', { ok: false, error: `no stored reference named ${name}`, dir, files: [] });

    const before = { path, bytes: statSync(path).size, header: wavHeaderSeconds(readFileSync(path)) };
    const started = Date.now();
    let bytes = 0;
    for await (const c of await adapter.generatePcmStream({
      text: 'Dieser Satz prueft, ob die gekuerzte Referenz jetzt spricht.',
      voice_name: name,
      model: 'mistralai/voxtral-mini-tts-3-0',
    })) bytes += Buffer.from(c).length;

    const after = { path, bytes: statSync(path).size, header: wavHeaderSeconds(readFileSync(path)) };
    console.log(JSON.stringify({
      test: 'S heal',
      ok: bytes > 0, renderedSeconds: +(bytes / 2 / 24000).toFixed(2), ms: Date.now() - started,
      before, after,
    }));
  },

  // R — a reference clip longer than the provider's 30 s cap: does the trim
  // actually make it cloneable, and does preview trim too?
  async R() {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    const dir = mkdtempSync(join(tmpdir(), 'nspeech-mistral-longref-'));
    process.env.NSPEECH_MISTRAL_VOICES_DIR = dir;

    const { MistralAdapter } = await import('../server/cloud/mistral.js');
    const adapter = new MistralAdapter();

    const sentence = 'Die Stadt senkt ihre Stimme, und nur das Ticken der Heizung bleibt übrig. ';
    let text = '';
    while (text.length < 520) text += sentence;

    const chunks = [];
    for await (const c of await adapter.generatePcmStream({
      text, voice_name: 'voice_481', model: 'mistralai/voxtral-mini-tts-3-0',
    })) chunks.push(Buffer.from(c));
    const pcm = Buffer.concat(chunks);

    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(24000, 24);
    header.writeUInt32LE(48000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(pcm.length, 40);
    const wav = Buffer.concat([header, pcm]);

    const refSeconds = +(pcm.length / 2 / 24000).toFixed(2);
    console.log(JSON.stringify({ test: 'R0 reference built', chars: text.length, seconds: refSeconds }));

    const cloned = await adapter.cloneVoice({ audio: wav, voice_name: 'long-ref-clone' });
    console.log(JSON.stringify({ test: 'R1 clone of a >30 s clip', ...cloned }));

    const { pcmStream, extraHeaders } = await adapter.previewVoice({
      audio: wav, preview_text: 'Vorschau mit einer gekürzten Referenz.',
    });
    let previewBytes = 0;
    for await (const c of pcmStream) previewBytes += Buffer.from(c).length;
    console.log(JSON.stringify({
      test: 'R2 preview of a >30 s clip', ok: previewBytes > 0,
      seconds: +(previewBytes / 2 / 24000).toFixed(2), headers: extraHeaders,
    }));

    let cloneBytes = 0;
    for await (const c of await adapter.generatePcmStream({
      text: 'Diese Stimme stammt aus einer langen Aufnahme und wurde gekürzt.',
      voice_name: 'long-ref-clone',
      model: 'mistralai/voxtral-mini-tts-3-0',
    })) cloneBytes += Buffer.from(c).length;
    console.log(JSON.stringify({
      test: 'R3 render with the trimmed clone', ok: cloneBytes > 0,
      seconds: +(cloneBytes / 2 / 24000).toFixed(2),
    }));

    await adapter.deleteVoice('long-ref-clone');
    rmSync(dir, { recursive: true, force: true });
  },

  // Q — the two multipart voice routes the dashboard uses: POST /v1/voices/clone
  // (store a reference) and POST /v1/voices/preview (render without storing).
  async Q() {
    const { createRequire } = await import('node:module');
    const { join } = await import('node:path');
    const { mkdtempSync, readdirSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');

    const dir = mkdtempSync(join(tmpdir(), 'nspeech-mistral-multipart-'));
    process.env.NSPEECH_MISTRAL_VOICES_DIR = dir;

    const require = createRequire(join(ROOT, 'server', 'package.json'));
    const Fastify = require('fastify');
    const { registerVoiceRoutes } = await import('../server/api/voices.js');

    const app = Fastify();
    // server/index.js registers this; a bare app rejects multipart with 415.
    app.addContentTypeParser(
      /^multipart\/form-data/,
      { parseAs: 'buffer', bodyLimit: 50 * 1024 * 1024 },
      (_req, payload, done) => done(null, payload),
    );
    registerVoiceRoutes(app);
    await app.ready();

    const refWav = readFileSync(resolve(ROOT, 'venv/f5tts/env/Lib/site-packages/f5_tts/infer/examples/basic/basic_ref_en.wav'));
    const boundary = '----nspeechprobe';
    const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const filePart = (name, filename, buf) => Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: audio/wav\r\n\r\n`),
      buf,
      Buffer.from('\r\n'),
    ]);

    const buildBody = (fields, withFile) => Buffer.concat([
      ...fields.map(([k, v]) => Buffer.from(part(k, v))),
      ...(withFile ? [filePart('audio', 'ref.wav', refWav)] : []),
      Buffer.from(`--${boundary}--\r\n`),
    ]);

    const multipart = { 'content-type': `multipart/form-data; boundary=${boundary}` };

    const cloned = await app.inject({
      method: 'POST', url: '/v1/voices/clone?engine=mistral', headers: multipart,
      payload: buildBody([['name', 'probe-route-clone'], ['prompt_text', 'ignored']], true),
    });
    console.log(JSON.stringify({
      test: 'Q1 clone route', ok: cloned.statusCode === 200, status: cloned.statusCode,
      body: cloned.body.slice(0, 200), stored: readdirSync(dir),
    }));

    const preview = await app.inject({
      method: 'POST', url: '/v1/voices/preview?engine=mistral', headers: multipart,
      payload: buildBody([['name', 'probe-preview'], ['test_phrase', 'Preview through the route.']], true),
    });
    console.log(JSON.stringify({
      test: 'Q2 preview route', ok: preview.statusCode === 200, status: preview.statusCode,
      ctype: preview.headers['content-type'], bytes: preview.rawPayload?.length ?? 0,
      storedAfter: readdirSync(dir),
      ...(preview.statusCode === 200 ? {} : { error: preview.body.slice(0, 300) }),
    }));

    const deleted = await app.inject({ method: 'DELETE', url: '/v1/voices/probe-route-clone?engine=mistral' });
    console.log(JSON.stringify({
      test: 'Q3 delete route', ok: deleted.statusCode === 200, status: deleted.statusCode,
      body: deleted.body.slice(0, 200), remaining: readdirSync(dir),
    }));

    await app.close();
    rmSync(dir, { recursive: true, force: true });
  },

  // P — the acceptance test: clone → list → render through the REAL route →
  // delete. Uses a temp clone store so the working tree is untouched.
  async P() {
    const { createRequire } = await import('node:module');
    const { join } = await import('node:path');
    const { mkdtempSync, readdirSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');

    const dir = mkdtempSync(join(tmpdir(), 'nspeech-mistral-live-'));
    process.env.NSPEECH_MISTRAL_VOICES_DIR = dir;

    const require = createRequire(join(ROOT, 'server', 'package.json'));
    const Fastify = require('fastify');
    const { registerSpeechRoute } = await import('../server/api/speech.js');
    const { MistralAdapter } = await import('../server/cloud/mistral.js');

    const adapter = new MistralAdapter();
    console.log(JSON.stringify({ test: 'P0 transport', ...adapter.health() }));

    // A female reference so the clone is audibly not the male default.
    const refWav = await (async () => {
      const { Readable } = await import('node:stream');
      const stream = await adapter.generatePcmStream({
        text: 'This is the reference recording for the clone, spoken at a normal pace.',
        voice_name: 'voice_481',
        model: 'mistralai/voxtral-mini-tts-3-0',
      });
      const chunks = [];
      for await (const c of stream) chunks.push(Buffer.from(c));
      const pcm = Buffer.concat(chunks);
      // Wrap the PCM as a WAV so the reference is a file Mistral accepts.
      const header = Buffer.alloc(44);
      header.write('RIFF', 0, 'ascii');
      header.writeUInt32LE(36 + pcm.length, 4);
      header.write('WAVE', 8, 'ascii');
      header.write('fmt ', 12, 'ascii');
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(24000, 24);
      header.writeUInt32LE(48000, 28);
      header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34);
      header.write('data', 36, 'ascii');
      header.writeUInt32LE(pcm.length, 40);
      return { wav: Buffer.concat([header, pcm]), seconds: pcm.length / 2 / 24000 };
    })();

    const cloned = await adapter.cloneVoice({ audio: refWav.wav, voice_name: 'probe-clone' });
    console.log(JSON.stringify({ test: 'P1 clone stored', ...cloned, stored: readdirSync(dir), refSeconds: +refWav.seconds.toFixed(2) }));

    const { voices } = await adapter.listVoices();
    const listed = voices.find((v) => v.voice_id === 'probe-clone');
    console.log(JSON.stringify({ test: 'P2 clone listed', found: !!listed, voice_type: listed?.voice_type, total: voices.length }));

    const app = Fastify();
    registerSpeechRoute(app);
    await app.ready();

    const started = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/audio/speech',
      payload: {
        model: 'mistral',
        input: 'This sentence is spoken by a voice cloned from a short reference recording.',
        voice: 'probe-clone',
        response_format: 'mp3',
      },
    });
    await app.close();

    console.log(JSON.stringify({
      test: 'P3 route with clone', ok: res.statusCode === 200, status: res.statusCode,
      ctype: res.headers['content-type'], bytes: res.rawPayload?.length ?? 0, ms: Date.now() - started,
      ...(res.statusCode === 200 ? {} : { error: res.body.slice(0, 300) }),
    }));

    const deleted = await adapter.deleteVoice('probe-clone');
    console.log(JSON.stringify({ test: 'P4 clone deleted', ...deleted, remaining: readdirSync(dir).length }));

    const { rmSync } = await import('node:fs');
    rmSync(dir, { recursive: true, force: true });
  },

  // F — instructions: Voxtral has no style instructions at launch.
  async F() {
    const r = await call({ model: MODEL, input: 'Instruction probe.', voice: 'voice_3150', response_format: 'pcm', instructions: 'Speak like a pirate.' });
    if (r.ok) line('F instructions', r, describePcm(r.buf));
    else line('F instructions', r);
  },
};

const wanted = process.argv.slice(2).map(s => s.toUpperCase());
const run = wanted.length ? wanted : ['A', 'B', 'C', 'D'];
for (const t of run) {
  if (!tests[t]) { console.log(JSON.stringify({ test: t, ok: false, error: 'unknown test' })); continue; }
  await tests[t]();
}
