'use strict';


const crypto = require('crypto');

const KEEP_HOURS = 24;
const KEEP_MAX_BYTES = 150 * 1024 * 1024;
const BRAND_MISSED_NOTE = 'The company brand could not be loaded just now, so this copy has the plain look. Try again to get it with the brand.';

const _db = () => require('./db').pool;
const _log = () => { try { return require('./logger'); } catch { return console; } };

function _stable(v) {
  if (Array.isArray(v)) return `[${v.map(_stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${_stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

function specKey(spec) {
  return crypto.createHash('sha256').update(_stable(spec)).digest('hex');
}

async function keep(userId, spec, { filename, mime, buffer } = {}, { db = _db() } = {}) {
  if (!userId || !spec || typeof spec !== 'object' || !Buffer.isBuffer(buffer) || !buffer.length) return false;
  if (buffer.length > KEEP_MAX_BYTES) return false;
  try {
    await db.query(
      `INSERT INTO generated_files (user_id, spec_key, filename, mime, size, bytes) VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, specKey(spec), String(filename || 'file').slice(0, 255), String(mime || 'application/octet-stream').slice(0, 255), buffer.length, buffer]);
    return true;
  } catch (e) {
    _log().warn('files', `Couldn't keep a made file: ${e.message}`);
    return false;
  }
}

async function find(userId, spec, { db = _db() } = {}) {
  if (!userId || !spec || typeof spec !== 'object') return null;
  try {
    const { rows } = await db.query(
      `SELECT filename, mime, bytes FROM generated_files
        WHERE user_id = $1 AND spec_key = $2 AND created_at > NOW() - make_interval(hours => $3)
        ORDER BY created_at DESC LIMIT 1`,
      [userId, specKey(spec), KEEP_HOURS]);
    const r = rows[0];
    return r ? { filename: r.filename, mime: r.mime, buffer: Buffer.from(r.bytes) } : null;
  } catch (e) {
    _log().warn('files', `Couldn't read a kept file: ${e.message}`);
    return null;
  }
}

async function brandFor(companyId, { load } = {}) {
  if (!companyId) return { brandKit: null, brandMissed: false };
  try {
    return { brandKit: await (load || require('./companyBrandKit').forFiles)(companyId), brandMissed: false };
  } catch (e) {
    _log().warn('files', `Brand kit not loaded for a rebuilt file: ${e.message}`);
    return { brandKit: null, brandMissed: true };
  }
}

async function fileFor(userId, spec, { db, generate, companyId = null, loadBrand } = {}) {
  const found = await find(userId, spec, db ? { db } : {});
  if (found) return { ...found, kept: true, brandMissed: false };
  const { skill: _from, ...plain } = spec;
  const tpl = spec.template && _from ? await require('./companySkills').templateOfSpec(userId, spec, db ? { db } : {}).catch(() => null) : null;
  const FT = require('./fileTemplates');
  const fromTpl = tpl ? await FT.generate(plain, tpl, []).catch((e) => {
    if (!e || e.code !== 'template_refused') throw e;
    _log().warn('files', `the template did not pass the safety check (${e.reason}): made without it`);
    return null;
  }) : null;
  if (fromTpl) return { filename: fromTpl.filename, mime: fromTpl.mime, buffer: fromTpl.buffer, kept: false, brandMissed: false };
  const { brandKit, brandMissed } = await brandFor(companyId, { load: loadBrand });
  const g = await (generate || require('./fileGenerator').generateFile)(spec.template ? FT.plainSpec(plain) : plain, [], { companyId, brandKit });
  return { filename: g.filename, mime: g.mime, buffer: g.buffer, kept: false, brandMissed };
}

const _UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function keepPicture(userId, { name, mime, buffer } = {}, { db = _db() } = {}) {
  if (!userId || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > KEEP_MAX_BYTES) return null;
  const filename = String(name || 'picture.png').slice(0, 255);
  const type = String(mime || 'image/png').slice(0, 255);
  const key = `picture:${crypto.createHash('sha256').update(buffer).digest('hex')}`;
  try {
    const { rows } = await db.query(
      `INSERT INTO generated_files (user_id, spec_key, filename, mime, size, bytes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [userId, key, filename, type, buffer.length, buffer]);
    return rows[0] ? { id: rows[0].id, name: filename, mime: type, size: buffer.length } : null;
  } catch (e) {
    _log().warn('files', `Couldn't keep a picture: ${e.message}`);
    return null;
  }
}

async function fetchOwn(userId, id, { db = _db() } = {}) {
  if (!userId || typeof id !== 'string' || !_UUID.test(id)) return null;
  const { rows } = await db.query(
    `SELECT id, filename, mime, bytes FROM generated_files
      WHERE id = $1 AND user_id = $2 AND created_at > NOW() - make_interval(hours => $3)`,
    [id, userId, KEEP_HOURS]);
  const r = rows[0];
  return r ? { id: r.id, filename: r.filename, mime: r.mime, buffer: Buffer.from(r.bytes) } : null;
}

async function prune({ db = _db() } = {}) {
  const { rowCount } = await db.query(`DELETE FROM generated_files WHERE created_at < NOW() - make_interval(hours => $1)`, [KEEP_HOURS]);
  return rowCount || 0;
}

async function forget(userId, { db = _db() } = {}) {
  if (!userId) return 0;
  const { rowCount } = await db.query('DELETE FROM generated_files WHERE user_id = $1', [userId]);
  return rowCount || 0;
}

module.exports = { BRAND_MISSED_NOTE, KEEP_HOURS, KEEP_MAX_BYTES, specKey, keep, find, brandFor, fileFor, prune, forget, keepPicture, fetchOwn };
