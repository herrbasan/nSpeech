/**
 * Control catalogue passthrough — GET /v1/controls?engine=<name>
 *
 * Some engines expose a curated control surface rather than raw parameters.
 * Zonos3 is the first: 25 controls in six groups, each with a label, a
 * bipolar/unipolar type, pole names, a range, a *safe* sub-range and a
 * measured identity curve. The dashboard renders sliders from this, so the UI
 * cannot drift from what the engine actually supports.
 *
 * The catalogue is served unfiltered — it is the engine's own description of
 * itself, and summarising it here would create a second source of truth.
 *
 * Engines without a control surface answer 501 controls_not_supported rather
 * than an empty list, because "this engine has no controls" and "this engine
 * has controls but none are usable" are different facts to a caller.
 */
import { manager } from '../engine/manager.js';
import { logger } from '../logger.js';

const log = logger.child('controls');

export function registerControlsRoutes(app) {
  app.get('/v1/controls', async (request, reply) => {
    const model = request.query.engine || request.query.model;

    let engine;
    try {
      const resolved = await manager.getEngine(model);
      engine = resolved.engine;
    } catch (err) {
      return sendError(reply, err);
    }

    if (typeof engine.controls !== 'function') {
      return reply.code(501).send({
        error: {
          message: `engine ${model ?? 'current'} has no control catalogue`,
          type: 'invalid_request_error',
          code: 'controls_not_supported',
        },
      });
    }

    try {
      const catalogue = await engine.controls();
      log.info('control catalogue served', {
        engine: catalogue.engine,
        controls: catalogue.controls?.length ?? 0,
        accents: catalogue.accents?.length ?? 0,
      });
      return reply.send(catalogue);
    } catch (err) {
      return sendError(reply, err);
    }
  });
}

function sendError(reply, err) {
  if (err.toJSON) {
    return reply.code(err.status || 503).send(err.toJSON());
  }
  return reply.code(503).send({
    error: { message: err.message, type: 'engine_error', code: 'unknown' },
  });
}
