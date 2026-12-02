/**
 * Probe: the voice routes register without collisions.
 *
 * The real risk is a duplicate path, which only surfaces when Fastify boots —
 * and booting means a restart. Registration is nothing but `app.get/post/delete`
 * calls, so a recording stub catches a collision without a server, and without
 * depending on Fastify's node_modules layout (it lives under server/).
 *
 *   node scripts/probe-voice-routes.js
 */
const { registerVoiceRoutes } = await import('../server/api/voices.js');

const registered = [];
const app = {
  get: (path, ...rest) => registered.push({ method: 'GET', path, handlers: rest }),
  post: (path, ...rest) => registered.push({ method: 'POST', path, handlers: rest }),
  delete: (path, ...rest) => registered.push({ method: 'DELETE', path, handlers: rest }),
};

registerVoiceRoutes(app);

let failed = 0;
const fail = (msg) => { failed += 1; console.log(`FAIL  ${msg}`); };

const expected = [
  ['GET', '/v1/voices'],
  ['POST', '/v1/voices/clone'],
  ['POST', '/v1/voices/preview'],
  ['POST', '/v1/voices/mix'],
  ['POST', '/v1/voices/preset'],
  ['POST', '/v1/voices/design'],
  ['GET', '/v1/voices/library'],
  ['GET', '/v1/voices/consent-phrases'],
  ['DELETE', '/v1/voices/:voiceId'],
];

for (const [method, path] of expected) {
  const hit = registered.find(r => r.method === method && r.path === path);
  if (hit) console.log(`PASS  ${method} ${path}`);
  else fail(`${method} ${path} is not registered`);
}

for (const r of registered) {
  const ok = r.handlers.some(h => typeof h === 'function');
  if (!ok) fail(`${r.method} ${r.path} has no handler function`);
}

// Duplicates: the same method + path twice is what Fastify refuses at boot.
const seen = new Set();
for (const r of registered) {
  const key = `${r.method} ${r.path}`;
  if (seen.has(key)) fail(`duplicate route ${key}`);
  seen.add(key);
}
if (!failed) console.log('PASS  no duplicate method+path pairs');

// `/library` is static and `/:voiceId` parameterised — on different methods, so
// the assertion is simply that both exist.
const staticLib = registered.some(r => r.method === 'GET' && r.path === '/v1/voices/library');
const paramDelete = registered.some(r => r.method === 'DELETE' && r.path === '/v1/voices/:voiceId');
if (staticLib && paramDelete) console.log('PASS  GET /library coexists with DELETE /:voiceId');
else fail('library route and delete route do not both exist');

console.log(`\n${registered.length} routes registered`);
console.log(`${failed === 0 ? 'ALL PASS' : 'FAILURES'}  ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
