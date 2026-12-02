// Check all nSpeech engines/providers for upstream updates (2026-12-02).
// Run: node _scratch/check-engine-updates.cjs
// Read-only: PyPI, HuggingFace, GitHub (unauth), free cloud model-listing endpoints.
// Keys are read from .env and never printed.
const fs = require('fs');
const path = require('path');

const env = (name) => {
  try {
    const txt = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    const m = txt.match(new RegExp('^' + name + '=(.*)$', 'm'));
    return m ? m[1].trim() : null;
  } catch { return null; }
};

const PYPI = ['kokoro-onnx', 'f5-tts', 'chatterbox-tts', 'faster-whisper', 'onnxruntime'];

const HF_PINNED = [
  'hexgrad/Kokoro-82M', 'SWivid/F5-TTS', 'aihpi/F5-TTS-German',
  'resemble-ai/chatterbox', 'microsoft/VibeVoice-1.5B',
  'supertone-oss-archive/supertonic-3', 'Systran/faster-whisper-large-v3',
];

const HF_SEARCH = [
  ['hexgrad', 'kokoro'], ['SWivid', 'F5-TTS'], ['resemble-ai', 'chatterbox'],
  ['microsoft', 'vibevoice'], ['Zyphra', 'zonos'], ['supertone', 'supertonic'],
];

const GH = [
  ['SWivid', 'F5-TTS'], ['resemble-ai', 'chatterbox'], ['microsoft', 'VibeVoice'],
  ['vibevoice-community', 'VibeVoice'], ['Zyphra', 'ZONOS3-Mini'],
  ['supertone-oss-archive', 'supertonic'], ['thewh1teagle', 'kokoro-onnx'],
];

const fmt = (d) => (d || '?').slice(0, 10);
const log = (...a) => { console.log(...a); };
async function j(url, headers) {
  const r = await fetch(url, { headers: { 'User-Agent': 'nspeech-update-check', ...(headers || {}) } });
  if (!r.ok) return { _err: r.status };
  return r.json();
}

(async () => {
  console.log('=== PyPI latest versions ===');
  for (const p of PYPI) {
    const m = await j(`https://pypi.org/pypi/${p}/json`);
    log(m._err ? `${p} -> HTTP ${m._err}` : `${fmt(m.urls?.[0]?.upload_time)}  ${p} ${m.info.version}`);
  }

  console.log('\n=== HF pinned repos (lastModified) ===');
  for (const id of HF_PINNED) {
    const m = await j(`https://huggingface.co/api/models/${id}`);
    log(m._err ? `${id} -> HTTP ${m._err}` : `${fmt(m.lastModified)}  dl=${String(m.downloads).padStart(7)}  ${m.id}${m.gated ? ' [gated]' : ''}`);
  }

  console.log('\n=== HF sibling searches (newest first, top 8) ===');
  for (const [author, q] of HF_SEARCH) {
    const list = await j(`https://huggingface.co/api/models?author=${author}&search=${q}&sort=lastModified&direction=-1&limit=8`);
    if (list._err) { log(`--- ${author}/${q} -> HTTP ${list._err}`); continue; }
    log(`--- author=${author} search="${q}" ---`);
    for (const m of list) log(`${fmt(m.lastModified)}  dl=${String(m.downloads).padStart(7)}  ${m.id}`);
  }

  console.log('\n=== GitHub repos (last push / latest release / archived) ===');
  for (const [o, r] of GH) {
    const meta = await j(`https://api.github.com/repos/${o}/${r}`);
    if (meta._err) { log(`${o}/${r} -> HTTP ${meta._err}`); continue; }
    const rel = await j(`https://api.github.com/repos/${o}/${r}/releases/latest`);
    const relStr = rel._err ? (rel._err === 404 ? 'no releases' : `HTTP ${rel._err}`) : `${rel.tag_name} (${fmt(rel.published_at)})`;
    log(`${fmt(meta.pushed_at)}  rel=${relStr}${meta.archived ? '  [ARCHIVED]' : ''}  ${o}/${r}`);
  }

  console.log('\n=== ElevenLabs /v1/models ===');
  const elKey = env('ELEVENLABS_API_KEY');
  if (!elKey) log('no key');
  else {
    const models = await j('https://api.elevenlabs.io/v1/models', { 'xi-api-key': elKey });
    if (models._err) log(`HTTP ${models._err}`);
    else for (const m of models) log(`${m.model_id}  ${m.name}${m.requires_trial ? ' [trial]' : ''}${m.deprecated ? ' [DEPRECATED]' : ''}`);
  }

  console.log('\n=== Gemini /v1beta/models (tts + audio) ===');
  const gmKey = env('GEMINI_API_KEY');
  if (!gmKey) log('no key');
  else {
    const models = await j(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${gmKey}`);
    if (models._err) log(`HTTP ${models._err}`);
    else for (const m of models.models || []) {
      const id = m.name.replace('models/', '');
      if (/tts|audio|speech/i.test(id)) log(`${id}  ${m.displayName}`);
    }
  }

  console.log('\n=== Mistral direct /v1/models (tts/voxtral) ===');
  const miKey = env('MISTRAL_API_KEY');
  if (!miKey) log('no key');
  else {
    const models = await j('https://api.mistral.ai/v1/models', { Authorization: `Bearer ${miKey}` });
    if (models._err) log(`HTTP ${models._err}`);
    else for (const m of models.data || []) {
      if (/tts|voxtral|audio/i.test(m.id)) log(`${m.id}  cap=${JSON.stringify(m.capabilities || {})}`);
    }
  }

  console.log('\n=== OpenRouter public models (voxtral / mistral tts) ===');
  const or = await j('https://openrouter.ai/api/v1/models');
  if (or._err) log(`HTTP ${or._err}`);
  else {
    const orKey = env('OPENROUTER_API_KEY');
    const headers = orKey ? { Authorization: `Bearer ${orKey}` } : undefined;
    for (const m of or.data || []) {
      if (/voxtral|tts/i.test(m.id) && /mistral/i.test(m.id)) log(`${m.id}  created=${new Date(m.created * 1000).toISOString().slice(0, 10)}`);
    }
    // also check the voxtral model's endpoints for cloning support via public metadata
    const v = await j('https://openrouter.ai/api/v1/models/mistralai/voxtral-mini-tts-3-0/endpoints', headers);
    if (!v._err) for (const e of v.data?.endpoints || []) log(`endpoint: provider=${e.provider_name} cloning=${e.supports_voice_cloning} status=${e.status ?? e.tag ?? '?'}`);
  }
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
