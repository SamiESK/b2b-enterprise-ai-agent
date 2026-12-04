'use strict';

const crypto = require('crypto');
const { client: redis } = require('./redis');

const PREFIX = 'qmap_';
const TTL_S = 60 * 60;
const KEY = 'adminpage:sess:';
const _store = new Map();

const _hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function isPageToken(token) {
  return typeof token === 'string' && token.startsWith(PREFIX);
}

async function create({ companyId, sub, userId, email }) {
  const token = PREFIX + crypto.randomBytes(32).toString('base64url');
  const entry = { companyId, sub, userId, email, expiresAt: Date.now() + TTL_S * 1000 };
  const k = KEY + _hash(token);
  if (redis) {
    try { await redis.set(k, JSON.stringify(entry), 'EX', TTL_S); return { token, expiresIn: TTL_S }; } catch {}
  }
  if (_store.size > 5000) {
    const now = Date.now();
    for (const [key, v] of _store) if (v.expiresAt <= now) _store.delete(key);
  }
  _store.set(k, entry);
  return { token, expiresIn: TTL_S };
}

async function lookup(token) {
  if (!isPageToken(token)) return null;
  const k = KEY + _hash(token);
  let entry = null;
  if (redis) {
    try { const raw = await redis.get(k); if (raw) entry = JSON.parse(raw); } catch {}
  }
  if (!entry) entry = _store.get(k) || null;
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { await revoke(token); return null; }
  return entry;
}

async function revoke(token) {
  if (!isPageToken(token)) return false;
  const k = KEY + _hash(token);
  const had = _store.delete(k);
  if (redis) { try { return (await redis.del(k)) > 0 || had; } catch {} }
  return had;
}

module.exports = { create, lookup, revoke, isPageToken, PREFIX, TTL_S };
