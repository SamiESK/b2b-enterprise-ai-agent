'use strict';


const crypto = require('crypto');
const { client: redis } = require('../redis');

const STATE_TTL_S = 5 * 60;
const _oauthStates = new Map();

async function generateState(userId, provider, extra = {}, { ttlSeconds = STATE_TTL_S } = {}) {
  const ttl = Math.max(60, Math.min(60 * 60, Math.round(Number(ttlSeconds) || STATE_TTL_S)));
  const state = crypto.randomBytes(24).toString('hex');
  const data = { userId, provider, expiresAt: Date.now() + ttl * 1000, ...extra };
  if (redis) {
    try { await redis.set(`oauth:${state}`, JSON.stringify(data), 'EX', ttl); }
    catch { _oauthStates.set(state, data); }
  } else {
    _oauthStates.set(state, data);
  }
  return state;
}

async function consumeState(state) {
  let entry;
  if (redis) {
    try {
      const raw = await redis.get(`oauth:${state}`);
      if (raw) { entry = JSON.parse(raw); await redis.del(`oauth:${state}`); }
    } catch { }
  }
  if (!entry) {
    entry = _oauthStates.get(state);
    if (entry) _oauthStates.delete(state);
  }
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) return null;
  return entry;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _oauthStates) {
    if (now > v.expiresAt) _oauthStates.delete(k);
  }
}, 10 * 60 * 1000).unref();

module.exports = { generateState, consumeState, STATE_TTL_S };
