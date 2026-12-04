'use strict';


const crypto = require('crypto');
const { client: redis } = require('./redis');
const { authUrl, authAnonKey, authServiceKey, apiKeyHeader } = require('./authConfig');

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const _store = new Map();

function _key(companyId, email, scope = 'entcode') { return `${scope}:${companyId}:${String(email).toLowerCase()}`; }
function _hash(code) { return crypto.createHash('sha256').update(String(code)).digest('hex'); }

function newCode(randomInt = crypto.randomInt) {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

async function _put(key, entry) {
  if (redis) {
    try { await redis.set(key, JSON.stringify(entry), 'EX', Math.ceil(CODE_TTL_MS / 1000)); return; } catch {}
  }
  if (_store.size > 20000) {
    const now = Date.now();
    for (const [k, v] of _store) if (v.expiresAt <= now) _store.delete(k);
  }
  _store.set(key, entry);
}

async function _get(key) {
  if (redis) {
    try { const raw = await redis.get(key); if (raw) return JSON.parse(raw); } catch {}
  }
  return _store.get(key) || null;
}

async function _del(key) {
  _store.delete(key);
  if (redis) { try { await redis.del(key); } catch {} }
}

async function issueCode(companyId, email, { scope } = {}) {
  const code = newCode();
  await _put(_key(companyId, email, scope), { hash: _hash(code), expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 });
  return code;
}

async function checkCode(companyId, email, typed, { scope } = {}) {
  const key = _key(companyId, email, scope);
  const entry = await _get(key);
  if (!entry) return { ok: false, reason: 'no_code' };
  if (Date.now() > entry.expiresAt) { await _del(key); return { ok: false, reason: 'expired' }; }
  entry.attempts = (entry.attempts || 0) + 1;
  if (entry.attempts > MAX_ATTEMPTS) { await _del(key); return { ok: false, reason: 'too_many_attempts' }; }
  const a = Buffer.from(_hash(String(typed == null ? '' : typed).trim()), 'hex');
  const b = Buffer.from(entry.hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const left = Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000));
    if (redis) { try { await redis.set(key, JSON.stringify(entry), 'EX', left); } catch { _store.set(key, entry); } }
    else _store.set(key, entry);
    return { ok: false, reason: 'wrong_code' };
  }
  await _del(key);
  return { ok: true };
}


function _authBase() {
  const base = authUrl(), key = authServiceKey();
  if (!base || !key) {
    const e = new Error('Sign-in is not available right now.');
    e.status = 503; e.code = 'auth_admin_unavailable';
    throw e;
  }
  return { base: base.replace(/\/+$/, ''), key };
}

function adminReady() {
  return !!(authUrl() && authServiceKey());
}

async function _json(r) { return r.json().catch(() => ({})); }

async function ensureAuthUser(email, fetchImpl = fetch) {
  const { base, key } = _authBase();
  const r = await fetchImpl(`${base}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    body: JSON.stringify({ email, email_confirm: true }),
  });
  if (r.status === 200 || r.status === 201) return { created: true };
  const d = await _json(r);
  const msg = String(d.msg || d.message || d.error_description || d.error || '');
  if (r.status === 422 || r.status === 409 || /already/i.test(msg)) return { created: false };
  const e = new Error(`auth server refused the account (${r.status})`);
  e.status = 502; e.code = 'auth_admin_failed';
  throw e;
}

async function sessionForEmail(email, fetchImpl = fetch) {
  const { base, key } = _authBase();
  const g = await fetchImpl(`${base}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    body: JSON.stringify({ type: 'magiclink', email }),
  });
  const gd = await _json(g);
  const hashed = gd.hashed_token || (gd.properties && gd.properties.hashed_token);
  if (g.status !== 200 || !hashed) {
    const e = new Error(`auth server would not mint a sign-in (${g.status})`);
    e.status = 502; e.code = 'auth_admin_failed';
    throw e;
  }
  const v = await fetchImpl(`${base}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...apiKeyHeader(authAnonKey()) },
    body: JSON.stringify({ type: 'magiclink', token_hash: hashed }),
  });
  const vd = await _json(v);
  if (v.status !== 200 || !vd.access_token || !vd.refresh_token) {
    const e = new Error(`auth server would not start the session (${v.status})`);
    e.status = 502; e.code = 'auth_admin_failed';
    throw e;
  }
  return vd;
}

module.exports = { newCode, issueCode, checkCode, ensureAuthUser, sessionForEmail, adminReady, CODE_TTL_MS, MAX_ATTEMPTS };
