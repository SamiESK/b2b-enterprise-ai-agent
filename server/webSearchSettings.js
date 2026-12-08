'use strict';

const { pool } = require('./db');
const logger = require('./logger');
const W = require('./webSources');

const TTL_MS = 30 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(id)) throw Object.assign(new Error(W.MESSAGES.not_found), { status: 404, code: 'not_found' });
  return id.toLowerCase();
}

async function read(companyId, { db = pool } = {}) {
  const id = _id(companyId);
  const { rows } = await db.query('SELECT web_search FROM company_ai_settings WHERE company_id = $1', [id]);
  return W.normalize(rows[0] ? rows[0].web_search : null);
}

const _cache = new Map();

function bust(companyId) {
  if (companyId) _cache.delete(String(companyId).toLowerCase()); else _cache.clear();
}

async function current(companyId, { db = pool, now = Date.now() } = {}) {
  if (!companyId) return W.empty();
  const id = _id(companyId);
  const c = _cache.get(id);
  if (c && now - c.at < TTL_MS) return c.v;
  try {
    const v = await read(id, { db });
    if (_cache.size > 10_000) _cache.clear();
    _cache.set(id, { at: now, v });
    return v;
  } catch (e) {
    logger.warn('web-search', `company ${id}: settings read failed, ${c ? 'using the last known settings' : 'searching without the blocked and preferred sites and location'}: ${e && e.message}`);
    return c ? c.v : W.empty();
  }
}

async function set(companyId, body, { db = pool } = {}) {
  const id = _id(companyId);
  const before = await read(id, { db });
  const after = W.cleanSettings(body, before);
  await db.query(
    `INSERT INTO company_ai_settings (company_id, web_search, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (company_id) DO UPDATE SET web_search = EXCLUDED.web_search, updated_at = NOW()`,
    [id, JSON.stringify(after)]
  );
  bust(id);
  return { webSearch: after, changed: JSON.stringify(before) !== JSON.stringify(after) };
}

function summary(s) {
  const n = (k) => `${s[k].length} ${k} site${s[k].length === 1 ? '' : 's'}`;
  const where = s.location ? `${s.location.city ? `${s.location.city}, ` : ''}${s.location.country}` : 'no location';
  return `${n('blocked')}, ${n('preferred')}, ${where}`;
}

module.exports = { TTL_MS, read, current, set, bust, summary };
