'use strict';

/**
 * licenseAuthority.js — QuickMind's side of a self-hosted server's license
 * (ADR 0047). Runs on QuickMind's own servers, never on a customer's.
 *
 * Staff make an on-prem license in the License Manager (a name, a seat count);
 * its key is shown once and goes into the customer server's settings
 * (QM_ONPREM_LICENSE_KEY). That server checks in here every hour
 * (POST /api/license/checkin) with its key, its member count and its
 * version, and gets back a token signed with LICENSE_SIGNING_KEY: the
 * license's status and seats, valid for the 7-day grace. Pausing the license
 * here is the kill switch: the next check-in returns a signed "paused", and
 * a server that stops checking in stops serving when its last token runs out.
 */

const { pool } = require('./db');
const L = require('./enterpriseLicense');
const T = require('./licenseToken');

function fail(status, code, message) {
  const e = new Error(message);
  e.status = status; e.code = code;
  return e;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanName(raw) {
  const n = typeof raw === 'string' ? raw.trim() : '';
  if (!n || n.length > 120) throw fail(400, 'bad_name', 'Give the server a name of up to 120 characters.');
  return n;
}
function cleanSeats(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw fail(400, 'bad_seats', 'Seats must be a whole number from 1 to 100,000.');
  return n;
}

function view(r) {
  return {
    id: r.id, name: r.name, status: r.status, seats: r.seats,
    keyHint: r.key_hint, createdAt: r.created_at,
    lastCheckinAt: r.last_checkin_at, lastVersion: r.last_version,
    lastMembers: r.last_members, lastAddress: r.last_address,
  };
}

const COLS = 'id, name, status, seats, key_hint, created_at, last_checkin_at, last_version, last_members, last_address';

async function list(db = pool) {
  const { rows } = await db.query(`SELECT ${COLS} FROM onprem_licenses ORDER BY created_at DESC`);
  return rows.map(view);
}

/** A new license and its key (shown once). */
async function create({ name, seats }, db = pool) {
  const key = L.generateLicenseKey();
  const { rows } = await db.query(
    `INSERT INTO onprem_licenses (name, seats, key_hash, key_hint) VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
    [cleanName(name), cleanSeats(seats), L.hashLicenseKey(key), L.licenseKeyHint(key)]
  );
  return { license: view(rows[0]), licenseKey: key };
}

async function update(id, patch = {}, db = pool) {
  if (!UUID_RE.test(String(id))) throw fail(404, 'not_found', 'No such license.');
  const sets = [], vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (patch.name !== undefined) add('name', cleanName(patch.name));
  if (patch.seats !== undefined) add('seats', cleanSeats(patch.seats));
  if (patch.status !== undefined) {
    if (!['active', 'paused'].includes(patch.status)) throw fail(400, 'bad_status', 'Status is active or paused.');
    add('status', patch.status);
  }
  if (!sets.length) throw fail(400, 'nothing', 'Nothing to change.');
  vals.push(id);
  const { rows } = await db.query(`UPDATE onprem_licenses SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING ${COLS}`, vals);
  if (!rows.length) throw fail(404, 'not_found', 'No such license.');
  return view(rows[0]);
}

/** A new key for a license; the old one stops checking in at once. */
async function rotateKey(id, db = pool) {
  if (!UUID_RE.test(String(id))) throw fail(404, 'not_found', 'No such license.');
  const key = L.generateLicenseKey();
  const { rows } = await db.query(
    `UPDATE onprem_licenses SET key_hash = $1, key_hint = $2 WHERE id = $3 RETURNING ${COLS}`,
    [L.hashLicenseKey(key), L.licenseKeyHint(key), id]
  );
  if (!rows.length) throw fail(404, 'not_found', 'No such license.');
  return { license: view(rows[0]), licenseKey: key };
}

async function remove(id, db = pool) {
  if (!UUID_RE.test(String(id))) throw fail(404, 'not_found', 'No such license.');
  const { rowCount } = await db.query('DELETE FROM onprem_licenses WHERE id = $1', [id]);
  if (!rowCount) throw fail(404, 'not_found', 'No such license.');
}

function signingKey() {
  const raw = process.env.LICENSE_SIGNING_KEY || '';
  if (!raw) return null;
  // Stored with \n escaped in a one-line secret, or base64 of the PEM.
  const pem = raw.includes('BEGIN') ? raw.replace(/\\n/g, '\n') : Buffer.from(raw, 'base64').toString('utf8');
  return pem.includes('BEGIN') ? pem : null;
}

/**
 * A check-in: the server's key and what it reports. Returns the signed token,
 * or throws 401 for a key nobody issued. A paused license still gets a token
 * (saying paused), so the server stops at once rather than at the grace's end.
 */
async function checkIn({ licenseKey, members, version, address }, { now = Date.now(), db = pool } = {}) {
  const key = signingKey();
  if (!key) throw fail(503, 'not_configured', 'Licenses cannot be issued here.');
  const hash = L.hashLicenseKey(licenseKey);
  if (!hash) throw fail(401, 'bad_key', 'Unknown license key.');
  const m = Number.isInteger(Number(members)) ? Number(members) : null;
  const v = typeof version === 'string' ? version.slice(0, 64) : null;
  const a = typeof address === 'string' ? address.slice(0, 64) : null;
  const { rows } = await db.query(
    `UPDATE onprem_licenses SET last_checkin_at = NOW(), last_members = $2, last_version = $3, last_address = $4
      WHERE key_hash = $1 RETURNING id, name, status, seats`,
    [hash, m, v, a]
  );
  if (!rows.length) throw fail(401, 'bad_key', 'Unknown license key.');
  const r = rows[0];
  const payload = {
    v: 1, lic: r.id, name: r.name, keyHash: hash,
    status: r.status, seats: r.seats,
    issuedAt: now, validUntil: now + T.GRACE_MS,
  };
  return { token: T.sign(payload, key), payload };
}

module.exports = { list, create, update, rotateKey, remove, checkIn, signingKey };
