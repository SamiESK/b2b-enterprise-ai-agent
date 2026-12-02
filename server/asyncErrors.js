'use strict';


const Layer = require('express/lib/router/layer');

if (!Layer.prototype.handle_request.__asyncSafe) {
  const original = Layer.prototype.handle_request;
  const patched = function handle_request(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return original.call(this, req, res, next);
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
