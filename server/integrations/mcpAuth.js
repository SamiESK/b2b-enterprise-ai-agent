'use strict';

/**
 * integrations/mcpAuth.js — CSRF-bound OAuth state for the MCP client flow.
 *
 * Mirrors routes/integrations.js's generateState/consumeState exactly (same
 * Redis-with-in-memory-fallback shape, same TTL discipline) rather than
 * reusing that module's private functions directly — MCP's flow carries an
 * extra mutable slot (the PKCE code_verifier, written by the SDK's
 * OAuthClientProvider callback *after* the state token already exists) that
 * the fixed-provider flow doesn't need, so it gets its own small store
 * instead of forcing a shape change onto tested code.
 *
 * Binds (userId, serverId) to a single-use, short-lived token. The same
 * ownership check used for the fixed-provider app-bound flow
 * (`resolveUserId(req) === stateEntry.userId` before any token exchange,
 * see docs/oauth-verification.md) must be applied by the caller — this
 * module only stores and returns the entry, it never trusts it.
 */

const crypto = require('crypto');
const { client: redis } = require('../redis');

const STATE_TTL_S = 10 * 60; // 10 minutes — a user may need time to authorize in a browser
const _states = new Map();

/**
 * @param {object} [extra]  more of what the finishing route must check, e.g.
 *   { kind: 'company', companyId, slot: 'shared'|'member' } for an
 *   organization's server (companyMcp.js, ADR 0040). A person's own server
 *   leaves it out; each completion route refuses the other's states.
 */
function generateMcpState(userId, serverId, redirectUri, extra = null) {
  const state = crypto.randomBytes(24).toString('hex');
  const entry = { ...(extra || {}), userId, serverId, redirectUri, codeVerifier: null, expiresAt: Date.now() + STATE_TTL_S * 1000 };
  _states.set(state, entry);
  if (redis) {
    // Best-effort mirror to Redis for multi-replica support. The in-memory
    // Map stays the source of truth for THIS entry's mutable codeVerifier
    // slot (set moments later, same request lifecycle, same replica) —
    // Redis exists so a DIFFERENT replica can still validate/consume it.
    redis.set(`mcp_oauth:${state}`, JSON.stringify(entry), 'EX', STATE_TTL_S).catch(() => {});
  }
  return state;
}

/** Called by the OAuthClientProvider's saveCodeVerifier() during startAuthorization(). */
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
    } catch { /* in-memory copy still has it on this replica */ }
  }
}

async function consumeMcpState(state) {
  let entry = _states.get(state);
  if (entry) _states.delete(state);
  if (!entry && redis) {
    try {
      const raw = await redis.get(`mcp_oauth:${state}`);
      if (raw) { entry = JSON.parse(raw); await redis.del(`mcp_oauth:${state}`); }
    } catch { /* fall through */ }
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
