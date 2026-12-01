'use strict';

/**
 * generatedFiles — the files QuickMind made, kept a day for Save and Send
 * (2026-11-08).
 *
 * A made file goes to the app inside the answer; Save to Drive, an email
 * with the file and Save to OneDrive come later, and used to rebuild it from
 * its spec. The spec has no pictures: the photos the person attached, the
 * very thing that makes a file big, were missing from what was saved or sent.
 * So the file as it was made is kept here, found again by its spec (an email
 * proposed in the same reply as the file carries the spec, made before the
 * file was), for a day.
 *
 * Only its owner reads it back. A day after it was made it is deleted
 * (jobs.js), and so is every one of a person's when they clear their chats
 * (routes/conversations.js) or delete their account (ON DELETE CASCADE).
 * Without a kept copy (older than a day, made before this, or too big to
 * keep) the file is rebuilt from its spec, as before.
 */

const crypto = require('crypto');

/** How long a made file is kept. */
const KEEP_HOURS = 24;
/** The largest file kept (Outlook's own attachment limit; nothing QuickMind
 *  makes comes near it). */
const KEEP_MAX_BYTES = 150 * 1024 * 1024;

const _db = () => require('./db').pool;
const _log = () => { try { return require('./logger'); } catch { return console; } };

/** The spec, written the same way whatever order its keys came in. */
function _stable(v) {
  if (Array.isArray(v)) return `[${v.map(_stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${_stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

/** What a file is found by: its spec. */
function specKey(spec) {
  return crypto.createHash('sha256').update(_stable(spec)).digest('hex');
}

/** Keep a made file. Never throws: without it, Save and Send rebuild the file. */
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

/** The file this person made from `spec` in the last day, newest first, or null. */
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

/**
 * The file to save or send for `spec`: the one this person made, photos and
 * all, else the spec rebuilt (as before this module). { filename, mime,
 * buffer, kept } — kept says which.
 */
async function fileFor(userId, spec, { db, generate } = {}) {
  const found = await find(userId, spec, db ? { db } : {});
  if (found) return { ...found, kept: true };
  const g = await (generate || require('./fileGenerator').generateFile)(spec, []);
  return { filename: g.filename, mime: g.mime, buffer: g.buffer, kept: false };
}

/** Delete what is older than a day. Returns how many. */
async function prune({ db = _db() } = {}) {
  const { rowCount } = await db.query(`DELETE FROM generated_files WHERE created_at < NOW() - make_interval(hours => $1)`, [KEEP_HOURS]);
  return rowCount || 0;
}

/** Delete every file this person made (their chats were cleared). */
async function forget(userId, { db = _db() } = {}) {
  if (!userId) return 0;
  const { rowCount } = await db.query('DELETE FROM generated_files WHERE user_id = $1', [userId]);
  return rowCount || 0;
}

module.exports = { KEEP_HOURS, KEEP_MAX_BYTES, specKey, keep, find, fileFor, prune, forget };
