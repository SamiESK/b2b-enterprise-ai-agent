'use strict';

/**
 * rateLimit.js — tiny fixed-window rate limiter.
 *
 * Redis-backed when available (shared across replicas), with an in-process Map
 * fallback so a single instance still enforces the limit when Redis is absent.
 * Fixed-window (bucket = floor(now / windowSeconds)); a burst straddling a bucket
 * edge can briefly allow up to ~2× — acceptable for a backstop, not a hard cost
 * gate. FAIL-OPEN: any limiter error returns allowed, because the real cost gates
 * (quota + plan) fail CLOSED separately, so the limiter must not itself lock out
 * a legitimate user on a Redis hiccup.
 */

const logger = require('./logger');

// userId|bucket → count, for the no-Redis path. Pruned opportunistically.
const _local = new Map();

function _localHit(mapKey, windowSeconds) {
  const now = Date.now();
  // Opportunistic prune so the Map can't grow unbounded across many users.
  if (_local.size > 5000) {
    for (const [k, v] of _local) if (v.exp <= now) _local.delete(k);
  }
  const e = _local.get(mapKey);
  if (!e || e.exp <= now) {
    _local.set(mapKey, { count: 1, exp: now + windowSeconds * 1000 });
    return 1;
  }
  e.count += 1;
  return e.count;
}

/**
 * Record one hit and report whether it's within the limit.
 * @param {string} namespace  logical bucket name, e.g. 'dgmint'
 * @param {string} id         per-subject key, e.g. a userId
 * @param {{max:number, windowSeconds:number}} opts
 * @returns {Promise<{ok:boolean, count:number, limit:number}>}
 */
async function hit(namespace, id, { max, windowSeconds }) {
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `${namespace}:${id}:${bucket}`;
  try {
    const { client } = require('./redis');
    if (client) {
      const count = await client.incr(key);
      // Set TTL only on first hit; 2× window so a straddling bucket still expires.
      if (count === 1) await client.expire(key, windowSeconds * 2);
      return { ok: count <= max, count, limit: max };
    }
  } catch (e) {
    // Fail open — the limiter is a backstop, not the primary cost gate.
    logger.warn('ratelimit', `redis limiter error (${namespace}) — failing open: ${e.message}`);
    return { ok: true, count: 0, limit: max };
  }
  const count = _localHit(key, windowSeconds);
  return { ok: count <= max, count, limit: max };
}

module.exports = { hit };
