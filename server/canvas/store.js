'use strict';

const DEFAULT_MAX_CHARS = 100000;
const DEFAULT_MAX_VERSIONS = 50;
const BY = Object.freeze(['person', 'agent', 'file', 'restore']);

const _db = () => require('../db').pool;

function _envInt(name, def, min, max) {
  const n = parseInt(process.env[name], 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function limits() {
  return {
    maxChars: _envInt('CANVAS_MAX_CHARS', DEFAULT_MAX_CHARS, 1000, 1000000),
    maxVersions: _envInt('CANVAS_MAX_VERSIONS', DEFAULT_MAX_VERSIONS, 2, 1000),
  };
}

function fail(status, code, message, extra) {
  return Object.assign(new Error(message), { status, code, ...(extra || {}) });
}

const _row = (r) => r && ({
  version: r.version,
  by: r.made_by,
  note: r.note || '',
  at: r.created_at ? new Date(r.created_at).toISOString() : null,
  chars: r.chars != null ? Number(r.chars) : (typeof r.content === 'string' ? r.content.length : 0),
  ...(typeof r.content === 'string' ? { content: r.content } : {}),
});

async function latest(userId, conversationId, { db = _db() } = {}) {
  const { rows } = await db.query(
    `SELECT version, content, made_by, note, created_at FROM canvas_versions
      WHERE user_id = $1 AND conversation_id = $2 ORDER BY version DESC LIMIT 1`,
    [userId, conversationId]);
  return _row(rows[0]) || null;
}

async function versions(userId, conversationId, { db = _db() } = {}) {
  const { rows } = await db.query(
    `SELECT version, made_by, note, created_at, length(content) AS chars FROM canvas_versions
      WHERE user_id = $1 AND conversation_id = $2 ORDER BY version DESC`,
    [userId, conversationId]);
  return rows.map(_row);
}

async function version(userId, conversationId, v, { db = _db() } = {}) {
  const { rows } = await db.query(
    `SELECT version, content, made_by, note, created_at FROM canvas_versions
      WHERE user_id = $1 AND conversation_id = $2 AND version = $3`,
    [userId, conversationId, v]);
  return _row(rows[0]) || null;
}

async function save({ userId, companyId = null, conversationId, content, by, note = '', baseVersion }, { db = _db() } = {}) {
  if (!BY.includes(by)) throw new Error(`unknown author: ${by}`);
  const text = String(content == null ? '' : content);
  const lim = limits();
  if (!text.trim()) throw fail(400, 'canvas_empty', 'The document is empty. Write something before saving.');
  if (text.length > lim.maxChars) {
    throw fail(413, 'canvas_too_large', `The document has ${text.length} characters, over the limit of ${lim.maxChars}. Nothing was saved.`, { limit: lim.maxChars });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO conversations (id, user_id, title, source, message_count, updated_at)
       VALUES ($1, $2, 'Canvas', 'quickmind', 0, NOW()) ON CONFLICT (id) DO NOTHING`,
      [conversationId, userId]);
    const own = await client.query('SELECT user_id FROM conversations WHERE id = $1 FOR UPDATE', [conversationId]);
    if (!own.rows.length || String(own.rows[0].user_id) !== String(userId)) {
      throw fail(404, 'canvas_not_found', 'No such chat.');
    }
    const top = await client.query(
      'SELECT COALESCE(MAX(version), 0) AS v FROM canvas_versions WHERE conversation_id = $1', [conversationId]);
    const current = Number(top.rows[0].v) || 0;
    if (baseVersion != null && Number(baseVersion) !== current) {
      throw fail(409, 'canvas_changed', 'The document changed since you opened it. Your view was refreshed; make the change again.', { latest: current });
    }
    const next = current + 1;
    const ins = await client.query(
      `INSERT INTO canvas_versions (conversation_id, user_id, company_id, version, content, made_by, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING version, content, made_by, note, created_at`,
      [conversationId, userId, companyId, next, text, by, String(note || '').slice(0, 300) || null]);
    const gone = await client.query(
      'DELETE FROM canvas_versions WHERE conversation_id = $1 AND version <= $2',
      [conversationId, next - lim.maxVersions]);
    await client.query('COMMIT');
    return { ..._row(ins.rows[0]), dropped: gone.rowCount || 0, maxVersions: lim.maxVersions };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    throw e;
  } finally {
    client.release();
  }
}

async function remove(userId, conversationId, { db = _db() } = {}) {
  const { rowCount } = await db.query(
    'DELETE FROM canvas_versions WHERE user_id = $1 AND conversation_id = $2', [userId, conversationId]);
  return rowCount || 0;
}

function droppedNote(saved) {
  if (!saved || !saved.dropped) return '';
  return `Only the last ${saved.maxVersions} versions are kept, so the oldest ${saved.dropped === 1 ? 'version was' : `${saved.dropped} versions were`} removed.`;
}

module.exports = { DEFAULT_MAX_CHARS, DEFAULT_MAX_VERSIONS, BY, limits, fail, latest, versions, version, save, remove, droppedNote };
