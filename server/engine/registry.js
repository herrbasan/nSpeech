/**
 * Engine registry — loads registry.json and resolves venv paths.
 *
 * Each entry maps an engine name to its venv Python, worker module, and GPU flag.
 * Paths are relative to the project root and resolved to absolute at load time.
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { config } from '../config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..', '..');

const REGISTRY_PATH = resolve(__dirname, 'registry.json');

/** Load and resolve the registry. Fails fast if the file is missing or invalid. */
function loadRegistry() {
  const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));
  const resolved = {};

  for (const [name, entry] of Object.entries(raw)) {
    // A binary engine has no venv, so its spawn spec comes from config.json
    // (per-machine paths, build outside the repo). Everything else keeps the
    // venv_python + worker_module contract.
    const launch = entry.kind === 'binary' ? (config.engines?.[name] ?? null) : null;

    resolved[name] = {
      ...entry,
      ...(launch ? {
        binary: launch.binary,
        workdir: launch.workdir,
        model: launch.model,
        voicesDir: launch.voicesDir,
        port: launch.port,
        defaultLanguage: launch.defaultLanguage,
        args: launch.args,
        reference_encoder: launch.referenceEncoder,
      } : {}),
      ...(entry.venv_python ? { venv_python: resolve(PROJECT_ROOT, entry.venv_python) } : {}),
      worker_module: entry.worker_module,
      gpu: entry.gpu ?? false,
    };
  }

  return resolved;
}

export const registry = loadRegistry();

/**
 * Get a registry entry, or null if the engine is not registered.
 * @param {string} name
 * @returns {object|null}
 */
export function getEntry(name) {
  return registry[name] ?? null;
}

/**
 * List all registered engine names.
 * @returns {string[]}
 */
export function listEngines() {
  return Object.keys(registry);
}

/**
 * Check whether an engine's launch artefact exists.
 *
 * A binary engine has no venv — its precondition is the executable itself.
 * Reporting that through the same predicate keeps `manager.getWorker()`'s
 * single 503 path intact instead of adding a second failure shape.
 * @param {string} name
 * @returns {boolean}
 */
export function venvExists(name) {
  const entry = getEntry(name);
  if (!entry) return false;
  if (entry.kind === 'binary') return Boolean(entry.binary) && existsSync(entry.binary);
  return existsSync(entry.venv_python);
}

export { PROJECT_ROOT };
