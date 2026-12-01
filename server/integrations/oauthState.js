'use strict';

/**
 * integrations/oauthState.js — the one-time `state` of an OAuth flow.
 *
 * A random value the flow carries through the provider and back, mapped here
 * to who started it and what it was for (the user, the provider, the redirect
 * URI it pinned, a PKCE verifier). `consumeState` hands an entry back ONCE and
 * deletes it, so a state can finish one flow and no other.
 *
 * Redis when there is one (several API processes share it); otherwise, and
 * whenever Redis fails, a Map in this process (the single host runs one). The
 * connect flows (routes/integrations.js) and an organization admin's
 * Microsoft 365 approval (routes/enterprise.js, ADR 0043) both use it.
 */

const crypto = require('crypto');
const { client: redis } = require('../redis');

const STATE_TTL_S = 5 * 60; // 5 minutes
const _oauthStates = new Map();

/**
 * A new state for `userId` and `provider`, with `extra` stored beside them.
 * `ttlSeconds` for a flow that may take longer than the default five minutes.
 */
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

/** The entry a state was made with, once; null when unknown, used or expired. */
async function consumeState(state) {
  let entry;
  if (redis) {
    try {
      const raw = await redis.get(`oauth:${state}`);
      if (raw) { entry = JSON.parse(raw); await redis.del(`oauth:${state}`); }
    } catch { /* fall through to in-memory */ }
  }
  if (!entry) {
    entry = _oauthStates.get(state);
    if (entry) _oauthStates.delete(state);
  }
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) return null;
  return entry;
}

// Clean up expired states every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _oauthStates) {
    if (now > v.expiresAt) _oauthStates.delete(k);
  }
}, 10 * 60 * 1000).unref();

module.exports = { generateState, consumeState, STATE_TTL_S };
