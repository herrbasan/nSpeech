/**
 * Offline probe: Gemini adapter request shape and error mapping.
 *
 * Pins everything that changed when 3.8 was added, with `fetch` stubbed so it
 * costs nothing:
 *   - registry: both 3.8 models registered, flash is the default, 3.1 aliases
 *     still resolve to 3.1 (a stored value must not silently become 3.8)
 *   - prompt: 3.8 sends the transcript verbatim + speech_metadata.style;
 *     3.1 keeps the legacy "director's notes + Say:" prompt and no annotations
 *   - response_format: mime_type audio/l16 only where the model accepts it
 *   - streaming gate: 3.8 streams (it used to be 3.1-only)
 *   - 404 code: voice vs model, decided from the provider's message
 *   - WAV payload in a unary response fails loudly instead of corrupting the pipe
 *
 *   node scripts/probe-gemini-adapter.js
 */
import { strict as assert } from 'node:assert';

const calls = [];
let nextResponse = null;

globalThis.fetch = async (url, opts) => {
  calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : undefined });
  return nextResponse();
};

const { resolveCloud, listCloudEngines } = await import('../server/cloud/registry.js');
const { engineNameFor } = await import('../server/engine/manager.js');
const { GeminiAdapter, buildInput } = await import('../server/cloud/gemini.js');
const { maxCharsFor, shouldChunk } = await import('../server/chunking.js');
const { assertVoiceValid } = await import('../server/voice-validation.js');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

function eq(actual, expected, what) {
  assert.deepEqual(actual, expected, `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function jsonResponse(obj, status = 200) {
  return {
    ok: status < 400,
    status,
    headers: { get: () => 'application/json' },
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  };
}

function audioResponse(parts) {
  return jsonResponse({
    steps: [{ type: 'model_output', content: parts }],
  });
}

async function collect(stream) {
  const out = [];
  for await (const part of stream) out.push(part);
  return Buffer.concat(out);
}

process.env.GEMINI_API_KEY = 'probe-key';

// ---- registry -------------------------------------------------------------

await check('registry: 3.8 Flash is the default, Flash-Lite and 3.1 are selectable', () => {
  const entry = listCloudEngines().find(e => e.name === 'gemini');
  const ids = entry.models.map(m => m.id);
  eq(ids, ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-3.1-flash-tts-preview'], 'model ids');
  eq(entry.defaultModel, 'gemini-3.8-flash-tts', 'default model');
  eq(entry.models.filter(m => m.default).length, 1, 'exactly one default');
});

await check('registry: stored 3.1 values still resolve to 3.1, not the new default', () => {
  eq(resolveCloud('gemini_3_1_flash_tts').model, 'gemini-3.1-flash-tts-preview', 'legacy alias');
  eq(resolveCloud('gemini_3_1_flash_tts_preview').model, 'gemini-3.1-flash-tts-preview', 'legacy alias 2');
  eq(resolveCloud('gemini_3_8_flash_lite_tts').model, 'gemini-3.8-flash-lite-tts', 'new alias');
  eq(resolveCloud('gemini').model, 'gemini-3.8-flash-tts', 'bare prefix → default');
  eq(engineNameFor('gemini-3.8-flash-tts'), 'gemini', 'engineNameFor');
});

// ---- prompt shape ---------------------------------------------------------

await check('3.8: transcript is sent verbatim, style rides in speech_metadata', () => {
  const caps = { speechMetadata: true, transcriptOnly: true, l16Unary: true, streaming: true };
  const input = buildInput('Hello there.', caps, { instructions: 'sound tired', emotion: 'whisper' });
  eq(input[0].content[0].text, 'Hello there.', 'text is verbatim');
  eq(input[0].content[0].annotations, [{ type: 'speech_metadata', style: 'sound tired, whispering' }], 'style');
});

await check('3.8: no style means no annotations at all', () => {
  const caps = { speechMetadata: true, transcriptOnly: true, l16Unary: true, streaming: true };
  const input = buildInput('Hi.', caps, {});
  eq(input[0].content[0].annotations, undefined, 'annotations');
});

await check('3.1: keeps the legacy director-notes prompt, no annotations', () => {
  const caps = { speechMetadata: false, transcriptOnly: false, l16Unary: false, streaming: true };
  const input = buildInput('Hello there.', caps, { instructions: 'sound tired', emotion: 'whisper' });
  eq(input[0].content[0].text, 'sound tired\n\nDeliver with this quality: [whispers]\n\nSay: Hello there.', 'legacy prompt');
  eq(input[0].content[0].annotations, undefined, 'no annotations');
});

// ---- request body ---------------------------------------------------------

await check('3.8 streaming: transcript + annotations, no l16 field, stream:true', async () => {
  calls.length = 0;
  nextResponse = () => {
    let pushed = false;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => ({
          read: async () => {
            if (pushed) return { done: true, value: undefined };
            pushed = true;
            const delta = Buffer.from([1, 2, 3, 4]).toString('base64');
            const block = `event: step.delta\ndata: ${JSON.stringify({ event_type: 'step.delta', delta: { mime_type: 'audio/l16; rate=24000; channels=1', data: delta } })}\n\n` +
              `event: step.stop\ndata: ${JSON.stringify({ event_type: 'step.stop' })}\n\n`;
            return { done: false, value: Buffer.from(block) };
          },
        }),
      },
    };
  };

  const adapter = new GeminiAdapter();
  const pcm = await collect(await adapter.generatePcmStream({
    text: 'Hello there.', voice_name: 'Kore', instruct_text: 'sound tired',
  }));

  eq(pcm, Buffer.from([1, 2, 3, 4]), 'PCM passthrough');
  const body = calls[0].body;
  eq(body.model, 'gemini-3.8-flash-tts', 'model');
  eq(body.stream, true, 'stream flag');
  eq(body.input[0].content[0].text, 'Hello there.', 'verbatim transcript (no "Say:")');
  eq(body.input[0].content[0].annotations[0].style, 'sound tired', 'style');
  eq(body.response_format, { type: 'audio' }, 'no l16 on the streaming path');
});

await check('3.8 batch: requests audio/l16 so the reply is headerless PCM', async () => {
  calls.length = 0;
  nextResponse = () => audioResponse([
    { mime_type: 'audio/l16; rate=24000; channels=1', data: Buffer.from([9, 9]).toString('base64') },
  ]);

  const adapter = new GeminiAdapter();
  const pcm = await collect(await adapter.generatePcmStream({ text: 'Hi.', voice_name: 'Kore', extra_body: { batch: true } }));

  eq(pcm, Buffer.from([9, 9]), 'PCM');
  eq(calls[0].body.response_format, { type: 'audio', mime_type: 'audio/l16' }, 'l16 requested');
  eq(calls[0].body.stream, undefined, 'no stream flag in batch');
});

await check('3.1 batch: no l16 field (the model rejects it), still streams', async () => {
  calls.length = 0;
  nextResponse = () => audioResponse([
    { mime_type: 'audio/l16; rate=24000; channels=1', data: Buffer.from([7]).toString('base64') },
  ]);

  const adapter = new GeminiAdapter();
  await collect(await adapter.generatePcmStream({
    text: 'Hi.', voice_name: 'Kore', model: 'gemini-3.1-flash-tts-preview', extra_body: { batch: true },
  }));

  eq(calls[0].body.response_format, { type: 'audio' }, 'no l16 for 3.1');
  eq(calls[0].body.input[0].content[0].text, 'Say: Hi.', 'legacy prompt on 3.1');
});

await check('3.8 no longer falls back to the batch path just because it is not 3.1', async () => {
  calls.length = 0;
  nextResponse = () => ({
    ok: true, status: 200, headers: { get: () => 'text/event-stream' },
    body: { getReader: () => { let d = false; return { read: async () => d ? { done: true } : (d = true, { done: false, value: Buffer.from('event: step.stop\ndata: {}\n\n') }) }; } },
  });
  const adapter = new GeminiAdapter();
  await collect(await adapter.generatePcmStream({ text: 'Hi.', voice_name: 'Kore', model: 'gemini-3.8-flash-lite-tts' }));
  eq(calls[0].body.stream, true, 'flash-lite streams');
});

await check('A WAV payload is rejected instead of leaking a RIFF header into the pipe', async () => {
  calls.length = 0;
  nextResponse = () => audioResponse([
    { mime_type: 'audio/wav', data: Buffer.from('RIFF....WAVE', 'latin1').toString('base64') },
  ]);
  const adapter = new GeminiAdapter();
  let err = null;
  try {
    await collect(await adapter.generatePcmStream({ text: 'Hi.', voice_name: 'Kore', extra_body: { batch: true } }));
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected a throw');
  assert.match(err.message, /not headerless PCM/);
  assert.match(err.message, /audio\/wav/);
});

// ---- error mapping --------------------------------------------------------

await check('404 naming a voice → voice_not_found; 404 naming a model → model_not_found', async () => {
  const cases = [
    ['The voice was not found or the caller does not have permission to access it.', 'voice_not_found'],
    ['Model not found', 'model_not_found'],
  ];
  for (const [message, expected] of cases) {
    nextResponse = () => ({
      ok: false, status: 404, headers: { get: () => 'application/json' },
      json: async () => ({ error: { message } }),
      text: async () => JSON.stringify({ error: { message } }),
    });
    const adapter = new GeminiAdapter();
    let err = null;
    try {
      await collect(await adapter.generatePcmStream({ text: 'Hi.', voice_name: 'Kore', extra_body: { batch: true } }));
    } catch (e) {
      err = e;
    }
    eq(err?.status, 404, `${expected} status`);
    eq(err?.code, expected, `code for "${message}"`);
  }
});

// ---- chunking gate --------------------------------------------------------

await check('chunk gate still reads 4800 for every Gemini model', () => {
  const { adapter, model } = resolveCloud('gemini');
  eq(maxCharsFor(adapter, model), 4800, 'maxCharsFor');
  eq(shouldChunk('a'.repeat(4801), adapter, model), true, '4801 chunked');
});

// ---- voice validation -----------------------------------------------------

await check('voice validation: custom ids pass, library ids match case-insensitively, junk is 404', async () => {
  // Opaque ids bypass membership — they are created out of band.
  for (const id of ['voice_abc123', 'voicekey_xyz-1']) {
    await assertVoiceValid({ engineName: 'gemini', voiceName: id });
  }

  // Extended Voice Library ids are lowercase for capitalised catalogue names.
  await assertVoiceValid({ engineName: 'gemini', voiceName: 'achernar' });
  await assertVoiceValid({ engineName: 'gemini', voiceName: 'Achernar' });

  let err = null;
  try {
    await assertVoiceValid({ engineName: 'gemini', voiceName: 'not_a_voice' });
  } catch (e) {
    err = e;
  }
  eq(err?.status, 404, 'junk status');
  eq(err?.code, 'voice_not_found', 'junk code');
});

// ---- custom voices --------------------------------------------------------

const wavBytes = Buffer.concat([
  Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '),
  Buffer.alloc(24),
]);
const mp3Bytes = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);

await check('adapter declares replication and consent', () => {
  const adapter = new GeminiAdapter();
  eq(adapter.supports_cloning, true, 'supports_cloning');
  eq(adapter.requires_consent_audio, true, 'requires_consent_audio');
});

await check('cloneVoice refuses without a consent recording, naming the sentences', async () => {
  const adapter = new GeminiAdapter();
  let err = null;
  try {
    await adapter.cloneVoice({ audio: wavBytes, voice_name: 'x' });
  } catch (e) {
    err = e;
  }
  eq(err?.status, 400, 'status');
  eq(err?.code, 'consent_audio_required', 'code');
  assert.match(err.message, /verbatim/);
  assert.match(err.message, /no transcript field/);
  assert.match(err.message, /de-DE/);
  assert.match(err.message, /Ich bin der Eigent/);
});

await check('consentPhrases serves the verbatim statements with a default', () => {
  const { default: dflt, phrases } = new GeminiAdapter().consentPhrases;
  eq(dflt, 'de-DE', 'default locale');
  assert.match(phrases['de-DE'], /^Ich bin der Eigentümer dieser Stimme/);
  assert.match(phrases['en-US'], /^I am the owner of this voice/);
  eq(Object.keys(phrases).length, 10, 'locale count');
});

await check('cloneVoice refuses a non-audio clip', async () => {
  const adapter = new GeminiAdapter();
  let err = null;
  try {
    await adapter.cloneVoice({
      audio: Buffer.from('not audio at all'),
      consent_audio: wavBytes,
      voice_name: 'x',
    });
  } catch (e) {
    err = e;
  }
  eq(err?.status, 400, 'status');
  assert.match(err.message, /WAV or MP3/);
});

await check('cloneVoice posts a replicated voice with both clips and detected mime types', async () => {
  calls.length = 0;
  nextResponse = () => jsonResponse({ id: 'voice_abc', type: 'replicated', display_name: 'David' });

  const adapter = new GeminiAdapter();
  const result = await adapter.cloneVoice({
    audio: wavBytes, consent_audio: mp3Bytes, voice_name: 'David', store: true,
  });

  const body = calls[0].body;
  eq(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/voices', 'url');
  eq(body.store, true, 'store');
  eq(body.voice.type, 'replicated', 'type');
  eq(body.voice.display_name, 'David', 'display_name');
  eq(body.voice.replicated.source_audio.mime_type, 'audio/wav', 'source mime');
  eq(body.voice.replicated.consent_audio.mime_type, 'audio/mpeg', 'consent mime');
  eq(result.voice_id, 'voice_abc', 'voice_id');
  eq(result.voice_type, 'gemini_replicated', 'voice_type');
});

await check('cloneVoice honours store=false (7-day voicekey)', async () => {
  calls.length = 0;
  nextResponse = () => jsonResponse({ id: 'voicekey_xyz', type: 'replicated', display_name: 'Ephemeral' });
  const adapter = new GeminiAdapter();
  const result = await adapter.cloneVoice({
    audio: wavBytes, consent_audio: wavBytes, voice_name: 'Ephemeral', store: 'false',
  });
  eq(calls[0].body.store, false, 'store coerced from the multipart string');
  eq(result.store, false, 'reported store');
});

await check('designVoice sends prompted.input (not `prompt`), base_voice only when given', async () => {
  calls.length = 0;
  nextResponse = () => jsonResponse({
    id: 'voice_design1', type: 'prompted', display_name: 'Astronomer',
    sample_audio: { mime_type: 'audio/wav', data: Buffer.from('RIFFxxxxWAVE').toString('base64') },
  });

  const adapter = new GeminiAdapter();
  const result = await adapter.designVoice({ prompt: 'a warm astronomer', name: 'Astronomer', language_code: 'en-GB', gender: 'male' });

  const voice = calls[0].body.voice;
  eq(voice.type, 'prompted', 'type');
  eq(voice.prompted, { input: 'a warm astronomer' }, 'prompted payload');
  eq(voice.gender, 'male', 'gender');
  eq(voice.language_code, 'en-GB', 'language_code');
  assert.match(result.sample_audio, /^data:audio\/wav;base64,/, 'sample returned as a playable data URI');

  calls.length = 0;
  nextResponse = () => jsonResponse({ id: 'voice_design2', type: 'prompted', display_name: 'Brighter Kore' });
  await new GeminiAdapter().designVoice({ prompt: 'brighter', name: 'Brighter Kore', base_voice: 'Kore' });
  eq(calls[0].body.voice.prompted.base_voice, 'Kore', 'base_voice forwarded (remixing)');
});

await check('designVoice refuses an empty prompt', async () => {
  let err = null;
  try {
    await new GeminiAdapter().designVoice({ prompt: '   ' });
  } catch (e) {
    err = e;
  }
  eq(err?.status, 400, 'status');
  assert.match(err.message, /prompt/i);
});

await check('deleteVoice: voice_* deletes, voicekey_* and prebuilt names are refused by name', async () => {
  calls.length = 0;
  nextResponse = () => jsonResponse({});
  await new GeminiAdapter().deleteVoice('voice_abc');
  eq(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/voices/voice_abc', 'delete url');

  for (const [id, pattern] of [['voicekey_xyz', /cannot be deleted/], ['Kore', /prebuilt voice/]]) {
    let err = null;
    try {
      await new GeminiAdapter().deleteVoice(id);
    } catch (e) {
      err = e;
    }
    eq(err?.status, 400, `${id} status`);
    assert.match(err.message, pattern, `${id} message`);
  }
});

await check('previewVoice is 501 preview_not_supported; mixVoices points at design', async () => {
  let previewErr = null;
  try {
    await new GeminiAdapter().previewVoice({ audio: wavBytes });
  } catch (e) {
    previewErr = e;
  }
  eq(previewErr?.status, 501, 'preview status');
  eq(previewErr?.code, 'preview_not_supported', 'preview code');

  let mixErr = null;
  try {
    await new GeminiAdapter().mixVoices({});
  } catch (e) {
    mixErr = e;
  }
  eq(mixErr?.status, 400, 'mix status');
  assert.match(mixErr.message, /base_voice/);
});

await check('listVoices merges custom voices ahead of the studio set', async () => {
  nextResponse = () => jsonResponse({
    voices: [
      { id: 'voice_custom1', type: 'prompted', display_name: 'Custom One', language_code: 'de-DE', expire_time: '2027-01-01T00:00:00Z' },
      { id: 'achernar', type: 'prebuilt', display_name: 'Achernar' },
    ],
  });

  const { voices } = await new GeminiAdapter().listVoices();
  eq(voices[0].voice_id, 'voice_custom1', 'custom first');
  eq(voices[0].voice_type, 'gemini_prompted', 'custom voice_type');
  eq(voices[0].expires_at, '2027-01-01T00:00:00Z', 'expiry surfaced');
  eq(voices.filter(v => v.voice_type === 'gemini_system').length, 30, 'studio set intact');
  eq(voices.some(v => v.voice_id === 'achernar'), false, 'prebuilt library rows are not merged');
});

await check('listVoices survives an unreachable custom listing', async () => {
  nextResponse = () => ({
    ok: false, status: 503, headers: { get: () => 'application/json' },
    json: async () => ({}), text: async () => '{"error":{"message":"backend down"}}',
  });
  const { voices } = await new GeminiAdapter().listVoices();
  eq(voices.length, 30, 'studio voices still served');
});

await check('listLibrary maps filters onto the provider query params', async () => {
  calls.length = 0;
  nextResponse = () => jsonResponse({
    voices: [{
      id: 'de_deep_1', type: 'prebuilt', display_name: 'Deep DE', language_code: 'de-DE',
      region_code: 'DE', accent: 'Standard German', gender: 'male', persona: 'Narrator',
      description: 'Deep narrator', pitch: 'low', context: 'Content & Media',
    }],
    next_page_token: 'tok2',
  });

  const out = await new GeminiAdapter().listLibrary({ language: 'de-DE', gender: 'male', page_size: 50 });
  const url = new URL(calls[0].url);
  eq(url.searchParams.get('type'), 'prebuilt', 'type');
  eq(url.searchParams.get('language_code'), 'de-DE', 'language_code');
  eq(url.searchParams.get('gender'), 'male', 'gender');
  eq(url.searchParams.get('page_size'), '50', 'page_size');
  eq(out.next_page_token, 'tok2', 'pagination token');
  eq(out.voices[0].voice_type, 'gemini_library', 'library voice_type');
  eq(out.voices[0].accent, 'Standard German', 'accent carried through');
});

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}  ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
