'use strict';


const logger = require('./logger');

const _local = new Map();

function _localHit(mapKey, windowSeconds) {
  const now = Date.now();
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

async function hit(namespace, id, { max, windowSeconds }) {
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `${namespace}:${id}:${bucket}`;
  try {
    const { client } = require('./redis');
    if (client) {
      const count = await client.incr(key);
      if (count === 1) await client.expire(key, windowSeconds * 2);
      return { ok: count <= max, count, limit: max };
    }
  } catch (e) {
    logger.warn('ratelimit', `redis limiter error (${namespace}) — failing open: ${e.message}`);
    return { ok: true, count: 0, limit: max };
  }
  const count = _localHit(key, windowSeconds);
  return { ok: count <= max, count, limit: max };
}

module.exports = { hit };
