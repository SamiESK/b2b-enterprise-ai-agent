'use strict';

/**
 * asyncErrors.js — make Express 4 see a rejected async route handler.
 *
 * Express 4 calls a handler and forgets it. If the handler is `async` and
 * throws before its own try/catch — every route here that runs `V.str(...)`
 * validation at the top does exactly that on a bad body — the rejection is an
 * unhandled promise rejection, not a request error. Measured against this
 * repo's express + validate.js: on Node 22 with no rejection listener the
 * PROCESS EXITS (code 1); with one (Sentry's), the request hangs until the
 * client gives up. A 50 001-character note body was enough to do either to
 * the production API, and the client showed "Auto Saved" over it.
 *
 * This is the express-async-errors technique without the dependency: wrap
 * Layer#handle_request so a returned promise's rejection is routed to next(err),
 * where the global error handler turns a ValidationError into a 400 like it
 * always should have. Express 5 does this natively; until the upgrade, this.
 *
 * Require it once, before any router is built (server/index.js top).
 */

const Layer = require('express/lib/router/layer');

if (!Layer.prototype.handle_request.__asyncSafe) {
  const original = Layer.prototype.handle_request;
  const patched = function handle_request(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return original.call(this, req, res, next); // error handlers untouched
    let ret;
    try {
      ret = fn(req, res, next);
    } catch (err) {
      return next(err);
    }
    if (ret && typeof ret.then === 'function') ret.then(undefined, next);
    return ret;
  };
  patched.__asyncSafe = true;
  Layer.prototype.handle_request = patched;
}

module.exports = { installed: true };
