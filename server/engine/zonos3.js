/**
 * Zonos3Process — ZONOS3-Mini as a native C++/ggml process, not a Python worker.
 *
 * `WorkerProcess` already owns everything process-shaped: spawn bookkeeping,
 * crash detection, log forwarding into logs/main-0.log, the stall-guarded
 * `relay()`, the in-flight counter and the process-tree kill. This subclass
 * overrides only what the protocol makes different:
 *
 *   - **No port file.** The binary takes `--port`, so there is nothing to
 *     discover; readiness is `GET /v2/health`, which only answers once the
 *     backbone and decoder are loaded.
 *   - **PCM is float32 44.1 kHz.** nSpeech's contract is s16le 24 kHz mono and
 *     it is hardcoded in chunking.js, dialogue-audio.js and stt.js, so the
 *     stream is requantised and resampled through ffmpeg rather than being
 *     handed to callers as-is.
 *   - **`language` is not optional in practice.** It defaults to `en_us` and
 *     selects the text normaliser, so an unset field expands "40" with the
 *     English grammar and a German voice says "forty". Every request therefore
 *     carries an explicit language: the caller's, else the configured
 *     per-engine default, else a 400 that names the field.
 *
 * Cloning, presets and the steering-control surface are deliberately not wired
 * yet — they return typed 501s rather than pretending.
 */
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync,
} from 'node:fs';
import { resolve, join, dirname } from 'node:path';

import { WorkerProcess, WorkerError } from './worker.js';
import { logger } from '../logger.js';
import { emit } from '../events.js';
import { config } from '../config.js';

const log = logger.child('zonos3');

const HEALTH_POLL_MS = 500;
const DEFAULT_HEALTH_PATH = '/v2/health';

/**
 * Parse an ordinary C-order integer .npy — zac-encoder-cli's output — into a
 * plain [frames][codebooks] array for `speaker_reference_codes`.
 * Supports the little-endian integer dtypes the CLI writes (i2/u2/i4/u4),
 * npy format versions 1 and 2.
 */
function readCodesNpy(path) {
  const b = readFileSync(path);
  if (b[0] !== 0x93 || b.toString('latin1', 1, 6) !== 'NUMPY') {
    throw new Error(`${path}: not an npy file`);
  }
  const major = b.readUInt8(6);
  const off = major === 1 ? 10 : 12;
  const hlen = major === 1 ? b.readUInt16LE(8) : b.readUInt32LE(8);
  const header = b.toString('latin1', off, off + hlen);
  const shapeM = header.match(/'shape':\s*(\([^)]*\)|\[[^\]]*\])/)?.[1];
  const dtypeM = header.match(/'descr':\s*'([^']+)'/)?.[1];
  if (!shapeM || !dtypeM) throw new Error(`${path}: unrecognised npy header`);
  const shape = JSON.parse(shapeM.replace('(', '[').replace(')', ']'));
  if (shape.length !== 2) throw new Error(`${path}: expected a 2-D [frames, codebooks] array`);
  const read = dtypeM === '<i2' || dtypeM === '|i2' ? (p) => b.readInt16LE(p)
    : dtypeM === '<u2' ? (p) => b.readUInt16LE(p)
    : dtypeM === '<i4' ? (p) => b.readInt32LE(p)
    : dtypeM === '<u4' ? (p) => b.readUInt32LE(p)
    : null;
  if (!read) throw new Error(`${path}: npy dtype ${dtypeM} unsupported`);
  const elSize = dtypeM.endsWith('2') ? 2 : 4;
  const [frames, cb] = shape;
  const start = off + hlen;
  if (b.length < start + frames * cb * elSize) throw new Error(`${path}: truncated npy data`);
  const rows = new Array(frames);
  for (let f = 0; f < frames; f++) {
    const row = new Array(cb);
    for (let c = 0; c < cb; c++) row[c] = read(start + (f * cb + c) * elSize);
    rows[f] = row;
  }
  return rows;
}

/** Upstream stream format, verified against the running binary. */
const UPSTREAM_FORMAT = { encoding: 'f32le', sampleRate: 44100, channels: 1 };

/** nSpeech's engine contract, hardcoded across the codebase. */
const CONTRACT_FORMAT = { sampleRate: 24000, channels: 1 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Drain a readable into one Buffer. */
async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Pick a container extension from magic bytes. The engine probes by content, so
 * this only has to be honest about what was stored — naming an MP3 ".wav" would
 * mislead every later reader of the voice directory.
 */
function sniffAudioExt(buf) {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF') return '.wav';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'fLaC') return '.flac';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') return '.ogg';
  if (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') return '.mp3';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return '.mp3';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return '.m4a';
  return '.wav';
}

export class Zonos3Process extends WorkerProcess {
  async start() {
    if (this.state !== 'idle') {
      throw new Error(`engine ${this.engineName} already started (state=${this.state})`);
    }

    const entry = this.entry;
    if (!entry.binary) {
      throw new WorkerError(503, 'binary_not_configured',
        `No binary configured for engine ${this.engineName} — add it to config.json under engines.<name>.binary`);
    }
    if (!existsSync(entry.binary)) {
      throw new WorkerError(503, 'binary_missing', `Engine binary not found: ${entry.binary}`);
    }
    if (!entry.port) {
      throw new WorkerError(503, 'port_not_configured',
        `Engine ${this.engineName} needs a fixed port — config.json engines.<name>.port`);
    }

    this.state = 'spawning';
    this.port = entry.port;
    this.baseUrl = `http://127.0.0.1:${this.port}`;

    const args = [entry.model, '--port', String(this.port)];
    if (entry.gpu) args.push('--gpu');
    if (entry.voicesDir) args.push('--tts-default-voices-dir', entry.voicesDir);
    if (Array.isArray(entry.args)) args.push(...entry.args);

    log.info(`spawning engine: ${this.engineName}`, {
      engine: this.engineName,
      binary: entry.binary,
      port: this.port,
      gpu: Boolean(entry.gpu),
    });

    this.proc = spawn(entry.binary, args, {
      cwd: entry.workdir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    // Same log fan-in as a worker: the binary's own stdout/stderr land in the
    // unified log, tagged with the engine, so one stream stays greppable.
    this._attachLogForwarding();

    this.proc.on('exit', (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      if (this.state !== 'stopped') {
        this.state = 'dead';
        log.error(`engine exited unexpectedly: ${this.engineName}`, {
          engine: this.engineName, code, signal,
          stderr: this._stderrBuffer.slice(-2000),
        });
        emit('error', `Engine crashed: ${this.engineName} (exit code ${code})`,
          { engine: this.engineName, code, signal });
      }
    });

    this.proc.on('error', (err) => {
      this.state = 'dead';
      log.error(`engine spawn error: ${this.engineName}`, {
        engine: this.engineName, error: err.message,
      });
    });

    try {
      await this._waitForHealth();
    } catch (err) {
      this.state = 'unhealthy';
      throw new Error(`health check failed for ${this.engineName}: ${err.message}`);
    }

    this.state = 'ready';
    log.info(`engine ready: ${this.engineName} at ${this.baseUrl}`, {
      engine: this.engineName, port: this.port,
    });
    emit('worker', `Engine ready: ${this.engineName} (port ${this.port})`,
      { engine: this.engineName, port: this.port });

    return this.baseUrl;
  }

  /**
   * Readiness probe. `GET /v2/health` is the engine's own liveness route; it
   * only answers once the backbone and decoder are loaded, so it doubles as a
   * readiness check (unlike the Python workers, where /health blocks on load).
   */
  async _waitForHealth() {
    const timeoutMs = this.entry.health_check_timeout_ms ?? 120_000;
    const path = this.entry.health_path ?? DEFAULT_HEALTH_PATH;
    const started = Date.now();

    while (Date.now() - started < timeoutMs) {
      if (this.state === 'dead') throw new Error('engine died during health check');
      try {
        const resp = await fetch(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(3000) });
        if (resp.ok) {
          await resp.json();
          log.info(`engine health: ${this.engineName} ready after ${Date.now() - started}ms`, {
            engine: this.engineName,
          });
          return;
        }
        log.warn(`health probe ${path} returned ${resp.status} for ${this.engineName}`);
      } catch (err) {
        // Not listening yet — keep polling.
        log.warn(`health poll failed for ${this.engineName}: ${err.message}`);
      }
      await sleep(HEALTH_POLL_MS);
    }

    throw new Error(`timed out after ${timeoutMs}ms waiting for ${path}`);
  }

  /**
   * Render to raw s16le 24 kHz mono PCM.
   *
   * The engine streams float32 44.1 kHz, so ffmpeg is interposed. It is the
   * same tool and the same config path the transcode relay already uses, and
   * the stream stays progressive end to end — first audio survives the pipe.
   */
  async generatePcmStream({ text, voice_name, speed, instruct_text, extra_body, signal }) {
    if (!text || typeof text !== 'string') {
      throw new WorkerError(400, 'text_required', 'text is required');
    }

    const eb = extra_body || {};
    const language = eb.language ?? this.entry.defaultLanguage;
    if (!language) {
      throw new WorkerError(400, 'language_required',
        'zonos3 needs an explicit language: its text normaliser defaults to English, which makes a ' +
        'German voice read "40" as "forty". Send extra_body.language (e.g. "de"), or set ' +
        'config.json engines.zonos3.default_language.');
    }

    // The engine has no speed or free-text instruction. Saying so beats a
    // silent no-op: the project has shipped that bug twice (speed on v4,
    // instructions on Voxtral).
    if (speed !== undefined && speed !== null && Number(speed) !== 1) {
      log.warn('speed unsupported by zonos3 — ignored', { engine: this.engineName, speed });
    }
    if (instruct_text) {
      log.warn('instructions unsupported by zonos3 — use extra_body.controls instead', {
        engine: this.engineName,
      });
    }

    const body = {
      text,
      language,
      stream: true,
      // The engine's default silence prefill (3 codec frames = 0.2 s) leaks a
      // quiet HF noise burst into the first ~0.25 s of output — measured
      // 2026-11-16: band ratio -2.3 dB, flatness 0.83, rms -38.7 (noise, not
      // speech), present under prefix AND whole decode, gone at 1 or 0 frames
      // (scripts/probe-zonos3-transient.js). With sentence chunking that burst
      // landed at every sentence start. 0 removes it; the engine keeps working
      // (it generates its own micro pre-roll when a sentence wants one).
      // extra_body.silence_prefill_frames still overrides.
      silence_prefill_frames: eb.silence_prefill_frames ?? 0,
    };

    // A stored clone is a reference clip. Preferred shape: REFERENCE mode —
    // the clip's own codec tokens prepended to the prompt, the conditioning
    // this model was pretrained with. It holds brightness and level flat over
    // long renders where the finetuned single-row embedding drifts (measured
    // 2026-11-16: wideband references flat in both axes; a telephone-grade
    // reference drifts in both modes — the clip is the bottleneck, see
    // docs/providers/zonos3.md). Embedding mode stays available: controls need
    // it (raw-space controls move the embedding), and
    // extra_body.speaker_mode = "embedding" opts out per request.
    const clone = voice_name && voice_name !== 'default' ? this._clonePath(voice_name) : null;
    if (clone) {
      const codesPath = clone.replace(/\.[^.]+$/, '.codes.npy');
      if (eb.speaker_mode !== 'embedding' && !eb.controls && existsSync(codesPath)) {
        body.speaker_mode = 'reference';
        body.speaker_reference_codes = readCodesNpy(codesPath);
      } else {
        body.speaker_audio_base64 = readFileSync(clone).toString('base64');
        body.speaker_mode = 'embedding';
      }
    } else if (voice_name && voice_name !== 'default') {
      body.speaker_embedding_id = voice_name;
    }
    if (eb.seed !== undefined && eb.seed !== null) body.seed = eb.seed;
    if (eb.controls && typeof eb.controls === 'object') body.controls = eb.controls;
    // Raw-space controls (identity, texture, accents, room) exist only in
    // embedding mode; hidden-space ones work in both. When anything is steered,
    // follow the engine's own default for controlled requests
    // (`ui.request_defaults.speaker_mode = "embedding"`) — otherwise a
    // gender/age/texture/accent slider would be silently inert. Unsteered
    // requests keep the engine's own default so their sound is unchanged.
    if (!body.speaker_mode && body.controls) body.speaker_mode = 'embedding';
    if (eb.max_tokens !== undefined && eb.max_tokens !== null) body.max_tokens = eb.max_tokens;
    if (eb.control_spans) body.control_spans = eb.control_spans;

    const resp = await this.relay('POST', '/v2/generate', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (resp._stallTimer) clearTimeout(resp._stallTimer);

    if (resp.status >= 400) {
      const detail = await resp.text();
      // The engine's wording for a raw-space control names the *mode*, but with
      // no voice there is no embedding to move — "Engine default" is not a
      // speaker. Say what the caller can actually act on.
      const hasSpeaker = Boolean(body.speaker_embedding_id || body.speaker_audio_base64);
      if (!hasSpeaker && /speaker embedding|speaker_mode=embedding/i.test(detail)) {
        throw new WorkerError(400, 'voice_required_for_controls',
          'This control moves the speaker embedding, so it needs a concrete voice — ' +
          '"Engine default" has none. Pick a voice or a clone; hidden-space controls ' +
          `(emotions.*, mood.*, delivery.*) work without one. Engine said: ${detail}`);
      }
      throw new WorkerError(resp.status, 'engine_error',
        `zonos3 rejected the request: ${detail}`);
    }

    return this._toContractPcm(Readable.fromWeb(resp.body), signal);
  }

  /**
   * f32le 44.1 kHz mono -> s16le 24 kHz mono through the bundled ffmpeg.
   *
   * The child is killed when the consumer disconnects or the client aborts;
   * otherwise a cancelled request would leave a decoding process behind for
   * every disconnect.
   */
  _toContractPcm(source, signal) {
    const ff = spawn(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-f', UPSTREAM_FORMAT.encoding,
      '-ar', String(UPSTREAM_FORMAT.sampleRate),
      '-ac', String(UPSTREAM_FORMAT.channels),
      '-i', 'pipe:0',
      '-f', 's16le', '-acodec', 'pcm_s16le',
      '-ac', String(CONTRACT_FORMAT.channels),
      '-ar', String(CONTRACT_FORMAT.sampleRate),
      'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    const kill = () => {
      try { ff.kill('SIGKILL'); } catch { /* already gone */ }
    };

    source.on('error', (err) => {
      log.error('upstream PCM stream failed', { engine: this.engineName, error: err.message });
      kill();
    });
    // EPIPE is expected when ffmpeg exits first (client gone, or the upstream
    // stream ended early). It is not a request failure.
    ff.stdin.on('error', () => {});
    source.pipe(ff.stdin);

    ff.stderr.on('data', (d) => {
      const msg = d.toString().trim();
      if (msg) log.warn(`ffmpeg: ${msg}`, { engine: this.engineName });
    });
    ff.on('error', (err) => {
      log.error('ffmpeg spawn failed', { engine: this.engineName, error: err.message });
    });

    if (signal) signal.addEventListener('abort', kill, { once: true });
    ff.on('close', () => {
      if (signal) signal.removeEventListener('abort', kill);
      if (!source.destroyed) source.destroy();
    });

    return Readable.from(ff.stdout);
  }

  /**
   * The engine reports its own catalogue (`/v2/speakers`), including shipped
   * voices and anything a previous session cached. Never spawn-adjacent: this
   * is only called on a resident engine.
   */
  async listVoices() {
    const resp = await this.relay('GET', '/v2/speakers');
    if (resp._stallTimer) clearTimeout(resp._stallTimer);
    if (!resp.ok) {
      throw new WorkerError(resp.status, 'engine_error', await resp.text());
    }

    const data = await resp.json();
    const voices = (data.speakers || []).map((s) => {
      const category = s.scope === 'default' ? 'native' : 'cloned';
      return {
        voice_id: s.id,
        name: s.label || s.original_name || s.id,
        category,
        voice_type: category,
        engine: this.engineName,
        // /v2/speakers does not report a language — the shipped ids encode it
        // (Liesel_de_F_1) but clones do not, so this stays null rather than
        // being guessed from a filename.
        language: null,
        speaker_modes: s.speaker_modes,
        has_preview: s.has_preview,
        is_default: Boolean(s.is_default),
        transcript: s.transcript,
      };
    });

    return { voices: [...voices, ...this._listClones()] };
  }

  // ── Voice store ──────────────────────────────────────────────────────────
  // nSpeech owns the reference clips, the way the Voxtral adapter does, and
  // sends one inline per request. That keeps cloning stateless: no engine
  // session to keep alive, nothing to lose when the process restarts, and no
  // dependency on the 5.5 GB encoder pair that `speaker_mode: "reference"`
  // needs — this checkpoint's *default* mode. Embedding mode conditions from a
  // 192-d speaker vector produced by spk-encoder.gguf (43 MB), which is what
  // the engine ships and what the shipped default voices themselves use.
  //
  // `prompt_text` is deliberately unused: this engine clones from audio alone.
  // A transcript is not merely optional here, it does not exist.

  get voiceDir() {
    return resolve(this.projectRoot ?? process.cwd(),
      this.entry.voice_dir || `venv/${this.engineName}/voices`);
  }

  /**
   * Sentence-scale chunking (registry `chunk_strategy: "sentence"`). The model
   * drifts WITHIN a single request — a clone loses ~3 dB of 4–9 kHz energy
   * over the first ~17 s, a shipped voice ramps ×2.5 in level — and every
   * fresh request resets it (scripts/probe-zonos3-drift.js, 2026-11-16). The
   * engine's own studio renders line-per-request for the same reason. With
   * this strategy chunking.js never splits a sentence: one longer than the
   * soft maxChars budget stands as its own chunk.
   */
  get sentenceChunking() { return this.entry.chunk_strategy === 'sentence'; }

  /**
   * Per-chunk seam smoothing (registry `chunk_seams: "smooth"`). The drift
   * resets at every request, so a chunk boundary is a loud-dull → quiet-bright
   * contrast; chunking.js trims the noisy pre-roll and flattens the within-
   * chunk level ramp (server/chunk-seams.js) so the ends meet the starts.
   */
  get smoothChunkSeams() { return this.entry.chunk_seams === 'smooth'; }

  _clonePath(name) {
    // A stored clip keeps its container extension; the engine probes by content.
    for (const ext of ['.wav', '.mp3', '.flac', '.ogg', '.m4a']) {
      const candidate = join(this.voiceDir, `${name}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  _listClones() {
    if (!existsSync(this.voiceDir)) return [];
    return readdirSync(this.voiceDir)
      .filter((f) => /\.(wav|mp3|flac|ogg|m4a)$/i.test(f))
      .map((f) => {
        const stem = f.replace(/\.[^.]+$/, '');
        return {
          voice_id: stem,
          name: stem,
          category: 'cloned',
          voice_type: 'cloned',
          engine: this.engineName,
          language: null,
          // Reference codes beside the clip flip it to reference-mode renders.
          reference_codes: existsSync(join(this.voiceDir, `${stem}.codes.npy`)),
        };
      });
  }

  async cloneVoice({ audio, voice_name }) {
    if (!audio || !audio.length) {
      throw new WorkerError(400, 'audio_required', 'clone requires reference audio');
    }

    const name = String(voice_name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      throw new WorkerError(400, 'invalid_voice_name',
        'voice name must be 1-64 chars of letters, digits, dot, underscore or hyphen, and not start with a dot');
    }

    mkdirSync(this.voiceDir, { recursive: true });
    const ext = sniffAudioExt(audio);
    const file = join(this.voiceDir, `${name}${ext}`);

    // Validate by rendering before storing: this is the exact path a later
    // request takes, so a clip the engine cannot condition on fails here, at
    // the moment the caller is present, instead of on some later render.
    const started = Date.now();
    const rendered = await collectStream(
      await this._renderWithClip(audio, 'Hallo.', this.entry.defaultLanguage ?? 'de'));
    if (!rendered.length) {
      throw new WorkerError(502, 'clone_failed', 'the engine produced no audio from this reference clip');
    }

    writeFileSync(file, audio);
    log.info('voice cloned', { engine: this.engineName, name, file, bytes: audio.length });

    // Encode reference codes so this clone renders in reference mode (the
    // pretrained-native conditioning — see the clone branch in
    // generatePcmStream). Failure is loud but not fatal: the voice still
    // works in embedding mode.
    try {
      await this._encodeReferenceCodes(file);
    } catch (err) {
      log.error('reference-codes encoding failed — voice stays on embedding mode', {
        engine: this.engineName, error: String(err.message ?? err).slice(0, 300),
      });
    }

    return {
      voice_id: name,
      name,
      voice_type: 'cloned',
      engine: this.engineName,
      clone_time_ms: Date.now() - started,
      reference_codes: existsSync(join(this.voiceDir, `${name}.codes.npy`)),
      note: 'cloned from audio alone — no transcript supplied or required',
    };
  }

  /**
   * Run zac-encoder-cli over a stored clip, writing `<stem>.codes.npy` beside
   * it. Configured via engines.zonos3.reference_encoder {cli, zac_encoder,
   * ssl_teacher} in config.json; paths resolve against the engine workdir
   * unless absolute. Without the block, clones stay on embedding mode.
   *
   * Async on purpose: the CLI loads 5.5 GB of encoder weights (seconds).
   * spawnSync would freeze the server's whole event loop for that span —
   * every request, timer and health poll stalls behind one clone.
   */
  _encodeReferenceCodes(clipPath) {
    return new Promise((res, rej) => {
      const enc = this.entry.reference_encoder;
      if (!enc?.cli || !enc?.zac_encoder || !enc?.ssl_teacher) return res();
      const wd = this.entry.workdir
        ? resolve(this.projectRoot ?? process.cwd(), this.entry.workdir)
        : dirname(this.entry.binary);
      const abs = (p) => /^[A-Za-z]:[\\/]|^\\\\/.test(p) ? p : resolve(wd, p);
      const codesPath = clipPath.replace(/\.[^.]+$/, '.codes.npy');
      let err = '';
      const child = spawn(abs(enc.cli), [
        abs(enc.zac_encoder), abs(enc.ssl_teacher),
        '--audio', clipPath, codesPath, '--gpu',
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        child.kill();
        rej(new Error('zac-encoder-cli timed out after 300s'));
      }, 300_000);
      child.stderr.on('data', (d) => { err += d.toString(); err = err.slice(-500); });
      child.stdout.on('data', () => {}); // drain; the CLI is quiet on success
      child.on('error', (e) => { clearTimeout(timer); rej(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return rej(new Error(`zac-encoder-cli exited ${code}: ${err}`));
        if (!existsSync(codesPath)) return rej(new Error('zac-encoder-cli wrote no codes file'));
        log.info('reference codes encoded', { engine: this.engineName, codes: codesPath });
        res();
      });
    });
  }

  async previewVoice({ audio, preview_text }) {
    if (!audio || !audio.length) {
      throw new WorkerError(400, 'audio_required', 'preview requires reference audio');
    }
    const text = (preview_text || 'Hallo. Dies ist eine Vorschau der Stimme.').trim();
    const pcmStream = await this._renderWithClip(audio, text, this.entry.defaultLanguage ?? 'de');
    return { pcmStream, extraHeaders: {} };
  }

  async deleteVoice(voiceId) {
    const file = this._clonePath(String(voiceId ?? '').trim());
    if (!file) {
      throw new WorkerError(404, 'voice_not_found', `no cloned voice named ${JSON.stringify(voiceId)}`);
    }
    unlinkSync(file);
    // The reference codes are part of the voice; they must not survive it
    // (a stale codes file would flip a future same-named clone's mode).
    const codesPath = file.replace(/\.[^.]+$/, '.codes.npy');
    if (existsSync(codesPath)) unlinkSync(codesPath);
    log.info('voice deleted', { engine: this.engineName, name: voiceId, file });
    return { deleted: true, voice_id: voiceId };
  }

  /**
   * The engine's own control catalogue (`GET /v2/controls` → `ui`).
   *
   * This is the layer the engine intends users to drive: 25 controls in six
   * groups, each with a label, a bipolar/unipolar type, pole names, a range, a
   * *safe* sub-range, a collapse threshold and a measured identity curve. The
   * 65 directions underneath are what those controls compile to — exposing them
   * raw, as the first version of the dashboard did, is asking a user to write
   * the engine's internal dose map by hand.
   */
  async controls() {
    const resp = await this.relay('GET', '/v2/controls');
    if (resp._stallTimer) clearTimeout(resp._stallTimer);
    if (!resp.ok) {
      throw new WorkerError(resp.status, 'engine_error', await resp.text());
    }
    const spec = await resp.json();
    return { engine: this.engineName, ...spec.ui };
  }

  async mixVoices() {
    throw new WorkerError(501, 'blend_not_wired',
      'zonos3 blends two speaker embeddings with speaker_blend_embedding_id_a/_b + speaker_blend_t ' +
      'on /v2/generate; the nSpeech blend route is not wired for this engine yet.');
  }

  /** Render once with an inline reference clip, returning s16le 24 kHz PCM. */
  async _renderWithClip(audio, text, language) {
    const base = {
      text,
      language,
      stream: true,
      speaker_audio_base64: audio.toString('base64'),
      speaker_mode: 'embedding',
      // See generatePcmStream: the default prefill's noise burst must not sit
      // at the start of clone previews either.
      silence_prefill_frames: 0,
    };
    const resp = await this.relay('POST', '/v2/generate', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(base),
    });
    if (resp._stallTimer) clearTimeout(resp._stallTimer);
    if (resp.status >= 400) {
      throw new WorkerError(resp.status, 'clone_failed', await resp.text());
    }
    return this._toContractPcm(Readable.fromWeb(resp.body));
  }
}
