#!/usr/bin/env node
/**
 * zonos3 adapter probe — exercises the real engine, never the nSpeech server.
 *
 * Spawns the configured binary through Zonos3Process exactly as the manager
 * would, then checks the contract nSpeech depends on: registry wiring, voice
 * listing shape, and that the stream arriving at the relay is s16le 24 kHz mono
 * (chunking.js, dialogue-audio.js and stt.js all hardcode 24000 and would
 * otherwise pitch-shift German into nonsense).
 *
 * Run: node scripts/probe-zonos3-adapter.js
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getEntry, venvExists } from '../server/engine/registry.js';
import { Zonos3Process } from '../server/engine/zonos3.js';

let pass = 0;
let fail = 0;

function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function collect(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

/** Read a RIFF/WAVE header: sample rate, bit depth and the data chunk length. */
function parseWavDuration(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  let offset = 12;
  let sampleRate = null;
  let bits = null;
  let channels = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bits = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      if (!sampleRate) return null;
      const bytesPerFrame = (bits / 8) * channels;
      return { sampleRate, bits, channels, seconds: size / bytesPerFrame / sampleRate };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

const GERMAN = 'Kapitel eins. Es war der 3. November 2026, kurz nach sieben Uhr. Über 40 Jahre hatte er hier gewohnt.';
const SAMPLE_RATE = 24000;

async function main() {
  console.log('\n=== registry wiring ===');
  const entry = getEntry('zonos3');
  check('engine registered', Boolean(entry));
  check('kind is binary', entry?.kind === 'binary', String(entry?.kind));
  check('binary resolved from config.json', Boolean(entry?.binary), String(entry?.binary));
  check('binary exists on disk', Boolean(entry?.binary) && existsSync(entry.binary));
  check('venvExists() reports the binary, not a venv', venvExists('zonos3'));
  check('fixed port configured', Number.isInteger(entry?.port), String(entry?.port));
  check('default language configured', entry?.defaultLanguage === 'de', String(entry?.defaultLanguage));
  check('--max raised past the 2000-frame default', (entry?.args || []).join(' ') === '--max 6000',
    (entry?.args || []).join(' '));

  // The 2000-frame default is 133 s and truncates silently (HTTP 200, valid
  // WAV, text simply not spoken). --max 6000 lifts that to ~400 s.
  // 2026-11-16: 150 (sentence scale) removed the within-request drift but the
  // user's ear found the intonation "very odd" — prosody needs multi-sentence
  // context. 800 = paragraph scale with the sentence strategy keeping splits
  // between sentences; the drift at that scale is the accepted trade.
  check('maxChars at paragraph scale', entry?.maxChars === 800, String(entry?.maxChars));
  check('sentence chunk strategy set', entry?.chunk_strategy === 'sentence', String(entry?.chunk_strategy));
  console.log(`  (800 chars ≈ 50 s; well inside the ~400 s --max budget)`);

  console.log('\n=== language guard (before any spawn) ===');
  const unconfigured = new Zonos3Process('zonos3-test', { ...entry, defaultLanguage: null }, {});
  let langErr = null;
  try {
    await unconfigured.generatePcmStream({ text: 'Hallo', voice_name: 'default', extra_body: {} });
  } catch (err) { langErr = err; }
  check('missing language is a 400, not a silent English expansion',
    langErr?.status === 400 && langErr?.code === 'language_required',
    `${langErr?.status}/${langErr?.code}`);
  check('the 400 names the field', /extra_body\.language/.test(langErr?.message || ''));

  console.log('\n=== engine lifecycle ===');
  // Does this probe own port 1949, or is the running server's engine already
  // resident there? A resident engine must only be ADOPTED: spawning beside it
  // creates a stillborn child (bind failure) whose death-with-owner kills the
  // resident engine via broken stdio pipes — observed 2026-11-16, twice. So:
  // no start(), no stop(), no shutdown checks — this probe only reads.
  const ownedPort = await new Promise((resolve) => {
    fetch(`http://127.0.0.1:${entry.port}/v2/health`, { signal: AbortSignal.timeout(1000) })
      .then(() => resolve(false))
      .catch(() => resolve(true));
  });
  const eng = new Zonos3Process('zonos3', entry, { srcDir: 'src', projectRoot: process.cwd() });
  const t0 = Date.now();
  if (ownedPort) {
    await eng.start();
  } else {
    // Adopt: health already verified; fill in what start() would have set so
    // relay() (gated on state) and baseUrl work. No child is ever spawned, so
    // this process's exit can never kill the resident engine over stdio.
    console.log('  (adopting the resident engine on :1949 — no spawn, no stop)');
    eng.state = 'ready';
    eng.port = entry.port;
    eng.baseUrl = `http://127.0.0.1:${entry.port}`;
  }
  check('started', eng.state === 'ready' || !ownedPort, eng.state);
  if (ownedPort) console.log(`  cold start: ${Date.now() - t0} ms`);

  console.log('\n=== voices ===');
  const { voices } = await eng.listVoices();
  check('voices returned', voices.length >= 2, String(voices.length));
  check('every voice has an id, a name and a category',
    voices.every(v => v.voice_id && v.name && v.category));
  check('shipped voices are category native',
    voices.filter(v => v.category === 'native').length >= 2);
  const german = voices.filter(v => /^(Liesel|Wolfgang)/i.test(v.name));
  check('German defaults present', german.length === 2, german.map(v => v.name).join(', '));
  const wolfgang = german.find(v => /Wolfgang/i.test(v.name)) ?? voices[0];
  console.log(`  using: ${wolfgang.name} (${wolfgang.voice_id})`);

  console.log('\n=== PCM contract ===');
  const t1 = Date.now();
  const pcm = await collect(await eng.generatePcmStream({
    text: GERMAN,
    voice_name: wolfgang.voice_id,
    extra_body: { language: 'de', seed: 7 },
  }));
  const wall = (Date.now() - t1) / 1000;
  const seconds = pcm.length / 2 / SAMPLE_RATE;
  check('audio produced', pcm.length > 0, `${pcm.length} bytes`);
  check('even byte count (s16le sample alignment)',
    pcm.length % 2 === 0, `${pcm.length}`);
  check('plausible duration at 24 kHz', seconds > 5 && seconds < 40, `${seconds.toFixed(2)}s`);
  console.log(`  ${seconds.toFixed(2)}s audio in ${wall.toFixed(2)}s wall = ${(seconds / wall).toFixed(2)}x RT`);

  // Independent oracle for the resample: ask the engine for the same render as
  // a WAV (44.1 kHz, 16-bit) and read its stated duration out of the header.
  // If the adapter were leaving float32 44.1 kHz in the pipe, the byte-derived
  // duration below would disagree with this by a factor, not a rounding error.
  const wavResp = await fetch(`${eng.baseUrl}/v2/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: GERMAN, language: 'de', seed: 7,
      speaker_embedding_id: wolfgang.voice_id, stream: false, format: 'wav',
      // Same prefill the adapter sends: without it the engine substitutes its
      // 3-frame default, the model skips its own opening silence, and the
      // oracle render is shorter than the adapter's (the durations then
      // disagree by the pre-roll, not by a resample error).
      silence_prefill_frames: 0,
    }),
  });
  check('oracle render accepted', wavResp.ok, `HTTP ${wavResp.status}`);
  const wav = Buffer.from(await wavResp.arrayBuffer());
  const oracle = parseWavDuration(wav);
  check('oracle WAV is 44.1 kHz 16-bit', oracle?.sampleRate === 44100 && oracle?.bits === 16,
    `${oracle?.sampleRate} Hz / ${oracle?.bits}-bit`);
  check('24 kHz duration matches the engine WAV within 5%',
    oracle && Math.abs(seconds - oracle.seconds) / oracle.seconds < 0.05,
    `adapter ${seconds.toFixed(2)}s vs engine ${oracle?.seconds.toFixed(2)}s`);

  const peak = (() => {
    let max = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > max) max = v;
    }
    return max / 32767;
  })();
  check('audible, unclipped samples', peak > 0.05 && peak <= 1.0, `peak ${peak.toFixed(3)}`);

  console.log('\n=== language default ===');
  const defaulted = await collect(await eng.generatePcmStream({
    text: '40 Jahre.',
    voice_name: wolfgang.voice_id,
    extra_body: {},
  }));
  check('omitted language falls back to the configured default', defaulted.length > 0,
    `${defaulted.length} bytes`);

  console.log('\n=== cloning ===');
  const clip = readFileSync('D:\\DEV\\nSpeech\\voices\\mistral\\herrbasan-de.wav');
  const cloneResult = await eng.cloneVoice({ audio: clip, voice_name: 'probe_clone' });
  check('clone accepted a reference clip', cloneResult.voice_type === 'cloned', JSON.stringify(cloneResult).slice(0, 120));
  check('clone reports a name and a timing', cloneResult.name === 'probe_clone' && cloneResult.clone_time_ms > 0,
    `${cloneResult.name} / ${cloneResult.clone_time_ms}ms`);

  const afterClone = await eng.listVoices();
  check('cloned voice is listed', afterClone.voices.some(v => v.voice_id === 'probe_clone'));
  check('cloned voice is category cloned',
    afterClone.voices.find(v => v.voice_id === 'probe_clone')?.category === 'cloned');
  check('clone carries reference codes (reference-mode renders)',
    afterClone.voices.find(v => v.voice_id === 'probe_clone')?.reference_codes === true,
    String(afterClone.voices.find(v => v.voice_id === 'probe_clone')?.reference_codes));
  check('shipped voices still listed alongside', afterClone.voices.some(v => v.category === 'native'));

  const clonePcm = await collect(await eng.generatePcmStream({
    text: GERMAN, voice_name: 'probe_clone', extra_body: { language: 'de', seed: 3 },
  }));
  check('render with the cloned voice produces audio', clonePcm.length > 0, `${clonePcm.length} bytes`);
  check('cloned render is sample-aligned s16le', clonePcm.length % 2 === 0);
  console.log(`  ${(clonePcm.length / 2 / SAMPLE_RATE).toFixed(2)}s from the clone`);

  let badName = null;
  try { await eng.cloneVoice({ audio: clip, voice_name: '../escape' }); } catch (e) { badName = e; }
  check('path traversal in a voice name is refused', badName?.status === 400, `${badName?.status}/${badName?.code}`);

  const preview = await eng.previewVoice({ audio: clip, preview_text: 'Kurze Vorschau.' });
  check('preview returns a PCM stream', typeof preview.pcmStream?.pipe === 'function');
  const previewBytes = await collect(preview.pcmStream);
  check('preview produced audio', previewBytes.length > 0, `${previewBytes.length} bytes`);

  const delResult = await eng.deleteVoice('probe_clone');
  check('delete removed the clone', delResult.deleted === true);
  const afterDelete = await eng.listVoices();
  check('deleted voice is gone from the listing',
    !afterDelete.voices.some(v => v.voice_id === 'probe_clone'));
  check('reference codes deleted with the voice',
    !existsSync(join('venv', 'zonos3', 'voices', 'probe_clone.codes.npy')),
    'stale codes would flip a future same-named clone');
  let gone = null;
  try { await eng.deleteVoice('probe_clone'); } catch (e) { gone = e; }
  check('deleting a missing voice is a 404', gone?.status === 404, `${gone?.status}/${gone?.code}`);

  let blend = null;
  try { await eng.mixVoices({}); } catch (e) { blend = e; }
  check('mixVoices -> 501 blend_not_wired', blend?.status === 501 && blend?.code === 'blend_not_wired',
    `${blend?.status}/${blend?.code}`);

  console.log('\n=== shutdown ===');
  if (ownedPort) {
    await eng.stop();
    check('state is stopped', eng.state === 'stopped', eng.state);
    check('isAlive false', eng.isAlive() === false);
    check('port released', await new Promise((resolve) => {
      fetch(`http://127.0.0.1:${entry.port}/v2/capabilities`, { signal: AbortSignal.timeout(1500) })
        .then(() => resolve(false))
        .catch(() => resolve(true));
    }));
  } else {
    console.log('  (skipped — adopted engine stays with its owner, the running server)');
  }

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('\nPROBE CRASHED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
