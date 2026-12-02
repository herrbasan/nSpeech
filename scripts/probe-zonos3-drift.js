#!/usr/bin/env node
/**
 * Zonos3 within-request drift probe (docs/handover_2026-11-16_zonos3.md §5).
 *
 * The studio renders one LINE per request and joins them client-side with a
 * 0.35 s gap (studio/src/state/lines.ts DEFAULT_GAP). nSpeech sends ~1200-char
 * chunks. If the model degrades WITHIN a single long request, the studio masks
 * it (every line resets) while nSpeech exposes it.
 *
 * This probe renders the same text with the same voice and seed both ways,
 * directly against the engine's /v2/generate (raw float32 44.1 kHz, no nSpeech
 * transcode in the path), then reports per-second spectral metrics via
 * scripts/analyze-spectrum.js:
 *
 *   A_*  one continuous request (nSpeech's current shape)
 *   B_*  one request per sentence, joined with 0.35 s silence (the studio's shape)
 *
 * Voices: Melon_EN (the user's clone) in English and the shipped Wolfgang
 * embedding in German — if both drift the same way, the clone's reference
 * material is not the differentiator.
 *
 * Usage: node scripts/probe-zonos3-drift.js [--keep]   (artifacts in logs/zonos3-eval/drift/)
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'logs', 'zonos3-eval', 'drift');
const ANALYZER = join(ROOT, 'scripts', 'analyze-spectrum.js');

const cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const PORT = cfg.engines.zonos3.port;
const BASE = `http://127.0.0.1:${PORT}`;
const SEED = 1234;
const GAP_S = 0.35; // the studio's DEFAULT_GAP
const RATE = 44100;

// Sibilant-rich sentences: /s/ /ʃ/ energy lives at 4–10 kHz, exactly the band
// "muffled" hides in. Varied lengths, natural prose.
const EN_SENTENCES = [
  'The swift brown fox crosses the silent, misty forest just before sunrise.',
  'She sells seashells by the seashore, collecting shells for her sister’s small shop.',
  'Sixty-seven sensors scattered across the ceiling measured the sound in the spacious hall.',
  'Most scientists agree that simple explanations usually survive several skeptical reviews.',
  'The city’s oldest cinema still shows silent films every second Sunday evening.',
  'He whispered a secret so soft that only the closest listener could sense it.',
  'Crossing the icy bridge slowly, the horses stepped carefully past the broken fence.',
  'A single candle lit the study, casting slow shadows across the ceiling and the shelves.',
  'The engine hissed softly as the train slid to a stop beside the station’s edge.',
  'Students discussed the essay’s central thesis until the sun set behind the campus roofs.',
];
const DE_SENTENCES = [
  'Der schnelle braune Fuchs überquert die stillen, nebligen Waldwege kurz vor Sonnenaufgang.',
  'Sie verkauft Muscheln am Strand und sammelt Schnecken für den kleinen Laden ihrer Schwester.',
  'Siebenundsechzig Sensoren an der Decke maßen den Schall in der riesigen Halle.',
  'Die meisten Wissenschaftler sagen, dass einfache Erklärungen skeptische Prüfungen überstehen.',
  'Das älteste Kino der Stadt zeigt noch jeden Sonntagabend Stummfilme aus den zwanziger Jahren.',
  'Er flüsterte ein Geheimnis, so leise, dass nur der nächste Zuhörer es erahnen konnte.',
  'Langsam überquerte die Herde die eisige Brücke am Rande des Dorfes.',
  'Eine einzelne Kerze beleuchtete das Studierzimmer und warf ruhige Schatten über die Bücherregale.',
];

async function generate(body) {
  const resp = await fetch(`${BASE}/v2/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(240_000),
  });
  if (!resp.ok) throw new Error(`/v2/generate ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  return Buffer.from(await resp.arrayBuffer()); // raw float32 44.1 kHz mono
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const health = await (await fetch(`${BASE}/v2/health`)).json();
  if (health.status !== 'ok') throw new Error(`engine not healthy: ${JSON.stringify(health)}`);
  console.log(`engine ok on :${PORT}, seed ${SEED}, gap ${GAP_S}s`);

  const melonB64 = readFileSync(join(ROOT, 'venv', 'zonos3', 'voices', 'Melon_EN.wav')).toString('base64');
  const { speakers } = await (await fetch(`${BASE}/v2/speakers`)).json();
  const wolfgang = speakers.find(s => /wolfgang/i.test(s.label));
  if (!wolfgang) throw new Error('Wolfgang speaker not found');

  const jobs = [
    { tag: 'A-en-cont', voice: { speaker_mode: 'embedding', speaker_audio_base64: melonB64 }, language: 'en_us', sentences: EN_SENTENCES },
    { tag: 'A-de-cont', voice: { speaker_mode: 'embedding', speaker_embedding_id: wolfgang.id }, language: 'de', sentences: DE_SENTENCES },
  ];

  // Continuous renders first (they are the slow ones).
  for (const j of jobs.filter(j => j.tag.endsWith('cont'))) {
    const text = j.sentences.join(' ');
    const t0 = Date.now();
    const pcm = await generate({ text, language: j.language, stream: true, seed: SEED, ...j.voice });
    writeFileSync(join(OUT_DIR, `${j.tag}.f32`), pcm);
    console.log(`${j.tag}: ${text.length} chars -> ${(pcm.length / 4 / RATE).toFixed(1)}s audio in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }

  // Line-per-request renders: each sentence is its own request (the studio shape),
  // sequential to keep the GPU honest, joined with GAP_S of silence.
  for (const j of jobs) {
    const parts = [];
    for (const [i, line] of j.sentences.entries()) {
      const t0 = Date.now();
      const pcm = await generate({ text: line, language: j.language, stream: true, seed: SEED, ...j.voice });
      parts.push(pcm);
      console.log(`${j.tag.replace('A-', 'B-')} line ${i + 1}/${j.sentences.length}: ${line.length} chars, ${(pcm.length / 4 / RATE).toFixed(1)}s, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    const gap = Buffer.alloc(4 * Math.round(GAP_S * RATE), 0); // f32 zeros
    const joined = Buffer.concat(parts.flatMap((p, i) => (i ? [gap, p] : [p])));
    writeFileSync(join(OUT_DIR, `${j.tag.replace('A-', 'B-')}-lines.f32`), joined);
    console.log(`${j.tag.replace('A-', 'B-')}-lines written: ${(joined.length / 4 / RATE).toFixed(1)}s`);
  }

  // Analysis tables.
  for (const f of ['A-en-cont', 'B-en-cont-lines', 'A-de-cont', 'B-de-cont-lines']) {
    console.log(`\n=== ${f} ===`);
    const r = spawnSync(process.execPath, [ANALYZER, join(OUT_DIR, `${f}.f32`), '--raw-f32', '--rate', String(RATE), '--bin', '2'],
      { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(`analyzer failed on ${f}: ${r.stderr.slice(0, 400)}`);
    console.log(r.stdout.trimEnd());
  }
}

main().catch(e => { console.error(e); process.exit(1); });
