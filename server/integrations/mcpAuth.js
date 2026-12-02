'use strict';


const crypto = require('crypto');
const { client: redis } = require('../redis');

const STATE_TTL_S = 10 * 60;
const _states = new Map();

function generateMcpState(userId, serverId, redirectUri, extra = null) {
  const state = crypto.randomBytes(24).toString('hex');
  const entry = { ...(extra || {}), userId, serverId, redirectUri, codeVerifier: null, expiresAt: Date.now() + STATE_TTL_S * 1000 };
  _states.set(state, entry);
  if (redis) {
    redis.set(`mcp_oauth:${state}`, JSON.stringify(entry), 'EX', STATE_TTL_S).catch(() => {});
  }
  return state;
}

async function attachCodeVerifier(state, codeVerifier) {
  const entry = _states.get(state);
  if (entry) entry.codeVerifier = codeVerifier;
  if (redis) {
    try {
      const raw = await redis.get(`mcp_oauth:${state}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        parsed.codeVerifier = codeVerifier;
        const ttl = Math.max(1, Math.ceil((parsed.expiresAt - Date.now()) / 1000));
        await redis.set(`mcp_oauth:${state}`, JSON.stringify(parsed), 'EX', ttl);
      }
    } catch { }
  }
}

async function consumeMcpState(state) {
  let entry = _states.get(state);
  if (entry) _states.delete(state);
  if (!entry && redis) {
    try {
      const raw = await redis.get(`mcp_oauth:${state}`);
      if (raw) { entry = JSON.parse(raw); await redis.del(`mcp_oauth:${state}`); }
    } catch { }
  }
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) return null;
  return entry;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _states) if (now > v.expiresAt) _states.delete(k);
}, 10 * 60 * 1000).unref();

module.exports = { generateMcpState, attachCodeVerifier, consumeMcpState };
