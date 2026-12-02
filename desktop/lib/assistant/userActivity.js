'use strict';


const QUIET_MS = 1500;

function createUserActivity({ now = Date.now, ownTailMs = 400 } = {}) {
  let last = 0;
  let ownDepth = 0;
  let ownUntil = 0;

  return {
    input() {
      const t = now();
      if (ownDepth > 0 || t < ownUntil) return;
      last = t;
    },
    async own(fn) {
      ownDepth++;
      try { return await fn(); } finally {
        ownDepth--;
        ownUntil = Math.max(ownUntil, now() + ownTailMs);
      }
    },
    quietFor() {
      return last ? now() - last : Infinity;
    },
    busySince(since, quietMs = QUIET_MS) {
      return last > since && now() - last < quietMs;
    },
  };
}

module.exports = { createUserActivity, QUIET_MS };
