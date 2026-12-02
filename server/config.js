/**
 * Config loader — merges config.json (service config) with .env (secrets).
 * Missing required values fail fast at startup.
 *
 * nLogger-compatible: this module logs nothing itself; the caller logs load results.
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

/** Parse a .env file into a plain object. Zero dependency. */
function parseEnv(path) {
  const text = (() => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  })();
  if (text === null) return {};

  const env = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

/** Read and parse config.json. Fails fast if missing or invalid. */
function loadConfigJson(path) {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text);
}

// ── Load sources ────────────────────────────────────────────────────────────

// Process env wins over .env file wins over config.json.
const envFile = parseEnv(resolve(PROJECT_ROOT, '.env'));
const configJson = loadConfigJson(resolve(PROJECT_ROOT, 'config.json'));

// Apply .env values to process.env so they propagate to spawned children
// (engine workers). Without this, NSPEECH_STT_URL and similar .env-only
// settings never reach the Python workers. process.env takes precedence
// (already-set values are NOT overwritten).
for (const [key, value] of Object.entries(envFile)) {
  if (process.env[key] === undefined || process.env[key] === '') {
    process.env[key] = value;
  }
}

/** Pick the first defined value from the given sources. */
function pick(key, ...sources) {
  for (const src of sources) {
    if (src && src[key] !== undefined && src[key] !== '') return src[key];
  }
  return undefined;
}

// ── Resolved config ─────────────────────────────────────────────────────────

export const config = {
  projectRoot: PROJECT_ROOT,

  host: pick('NSPEECH_HOST', process.env, envFile) ?? configJson.host ?? '127.0.0.1',
  port: parseInt(pick('NSPEECH_PORT', process.env, envFile) ?? configJson.port ?? 8000, 10),

  defaultEngine: configJson.default_engine ?? 'kokoro',

  // NOTE: nvoiceUrl was removed 2026-08-14 — transcription/alignment now run
  // on the local stt worker. Direct nVoice access (realtime STT, archival)
  // is caller-side; nSpeech no longer proxies it.
  voiceDir: configJson.voice_dir ?? 'venv/{engine}/voices',
  modelDir: configJson.model_dir ?? 'venv/{engine}/models',

  // Binary engines — native processes instead of Python workers. Their launch
  // spec lives here rather than in registry.json because the paths are
  // per-machine and the build normally sits outside this repository
  // (registry.json is committed and path-relative). The registry entry only
  // declares `kind: "binary"` plus behaviour flags.
  engines: Object.fromEntries(
    Object.entries(configJson.engines ?? {}).map(([name, e]) => [name, {
      binary: e.binary,
      workdir: e.workdir ? resolve(PROJECT_ROOT, e.workdir) : PROJECT_ROOT,
      model: e.model,
      voicesDir: e.voices_dir,
      port: e.port,
      defaultLanguage: e.default_language ?? null,
      args: e.args ?? [],
      // Optional {cli, zac_encoder, ssl_teacher}: reference-codes encoder for
      // clones (see Zonos3Process._encodeReferenceCodes). Absent = embedding mode.
      referenceEncoder: e.reference_encoder ?? null,
    }])
  ),

  logLevel: (pick('NSPEECH_LOG_LEVEL', process.env, envFile) ?? configJson.log_level ?? 'INFO').toUpperCase(),
  logDir: pick('NSPEECH_LOG_DIR', process.env, envFile) ?? 'logs',

  // Secrets from .env only (never committed in config.json)
  openaiApiKey: envFile.OPENAI_API_KEY ?? process.env.OPENAI_API_KEY ?? null,
  elevenlabsApiKey: envFile.ELEVENLABS_API_KEY ?? process.env.ELEVENLABS_API_KEY ?? null,
  geminiApiKey: envFile.GEMINI_API_KEY ?? process.env.GEMINI_API_KEY ?? null,
  minimaxApiKey: envFile.MINIMAX_API_KEY ?? process.env.MINIMAX_API_KEY ?? null,
  xaiApiKey: envFile.XAI_API_KEY ?? process.env.XAI_API_KEY ?? null,
  gatewayApiKey: envFile.GATEWAY_API_KEY ?? process.env.GATEWAY_API_KEY ?? null,

  // LLM Gateway — used for markdown→speech text cleaning (extra_body.markdown='llm')
  gatewayUrl: pick('NSPEECH_GATEWAY_URL', process.env, envFile) ?? configJson.gateway_url ?? 'http://192.168.0.100:3400',
  gatewayModel: pick('NSPEECH_GATEWAY_MODEL', process.env, envFile) ?? configJson.gateway_model ?? 'badkid-llama-chat',

  // Static dirs
  webDir: resolve(PROJECT_ROOT, 'web'),
  libDir: resolve(PROJECT_ROOT, 'lib'),

  // nVideo / FFmpeg — for PCM→MP3 transcoding in the relay layer.
  // The ffmpeg binary ships with the nVideo submodule.
  ffmpegPath: resolve(PROJECT_ROOT, 'lib', 'nvideo', 'deps', 'win', 'bin', 'ffmpeg.exe'),

  // Transcode settings
  transcode: {
    normalizationPeak: (configJson.transcode && configJson.transcode.normalization_peak) ?? 0.95,
  },

  // Completed stitch renders (issue #4). Buffered output is persisted so a
  // client that dies mid-response does not burn the cloud quota spent on it,
  // and a repeated identical request is served from disk.
  renderCache: {
    dir: resolve(PROJECT_ROOT,
      pick('NSPEECH_RENDER_CACHE_DIR', process.env, envFile)
      ?? configJson.render_cache?.dir
      ?? '.cache/renders'),
    ttlMs: 1000 * 60 * 60 * 24 * (
      parseFloat(pick('NSPEECH_RENDER_CACHE_TTL_DAYS', process.env, envFile)
        ?? configJson.render_cache?.ttl_days
        ?? 7)
    ),
    maxBytes: parseInt(
      pick('NSPEECH_RENDER_CACHE_MAX_BYTES', process.env, envFile)
      ?? configJson.render_cache?.max_bytes
      ?? String(2 * 1024 * 1024 * 1024), 10),
  },

  // Dialogue mode (POST /v1/speech/dialogue) — one stitched audio file per
  // multi-speaker MD-Blocks document. Each turn is a separate render, so each
  // turn is its own cache entry: an edited turn re-renders alone and a failed
  // job resumes from the turns already paid for.
  dialogue: {
    gapMs: parseFloat(
      pick('NSPEECH_DIALOGUE_GAP_MS', process.env, envFile)
      ?? configJson.dialogue?.gap_ms
      ?? 400),
    cache: {
      dir: resolve(PROJECT_ROOT,
        pick('NSPEECH_DIALOGUE_CACHE_DIR', process.env, envFile)
        ?? configJson.dialogue?.cache?.dir
        ?? '.cache/dialogue'),
      ttlMs: 1000 * 60 * 60 * 24 * (
        parseFloat(pick('NSPEECH_DIALOGUE_CACHE_TTL_DAYS', process.env, envFile)
          ?? configJson.dialogue?.cache?.ttl_days
          ?? 7)
      ),
      maxBytes: parseInt(
        pick('NSPEECH_DIALOGUE_CACHE_MAX_BYTES', process.env, envFile)
        ?? configJson.dialogue?.cache?.max_bytes
        ?? String(2 * 1024 * 1024 * 1024), 10),
    },
  },
};

// A gap that is not a number would silently become NaN silence.
if (!Number.isFinite(config.dialogue.gapMs) || config.dialogue.gapMs < 0) {
  throw new Error(`dialogue.gap_ms must be a non-negative number, got: ${configJson.dialogue?.gap_ms}`);
}

// ── Validate required paths ─────────────────────────────────────────────────

import { existsSync } from 'node:fs';

if (!existsSync(config.webDir)) {
  throw new Error(`web directory not found: ${config.webDir}`);
}
