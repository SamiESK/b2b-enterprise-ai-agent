'use strict';


const os = require('os');
const T = require('./licenseToken');
const logger = require('./logger');

const CHECK_EVERY_MS = 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;

let _token = null;
let _payload = null;
let _lastSeen = 0;
let _lastError = null;
let _timer = null;
let _deps = { publicKeys: null, fetch: null, db: null, now: () => Date.now() };

function mode() { return !!(process.env.QM_ONPREM_LICENSE_KEY || '').trim(); }
function keyHash() { return T.hashKey(process.env.QM_ONPREM_LICENSE_KEY || ''); }
function _db() { return _deps.db || require('./db').pool; }

function current() {
  if (!mode()) return null;
  return T.judge(_payload, { keyHash: keyHash(), now: _deps.now(), lastSeen: _lastSeen });
}

function seatsFor(companySeats) {
  const v = current();
  if (!v) return companySeats;
  if (!v.ok) return 0;
  const own = Number(companySeats);
  return Number.isInteger(own) && own > 0 ? Math.min(own, v.seats) : v.seats;
}

function _accept(token) {
  const p = T.verify(token, _deps.publicKeys || T.PUBLIC_KEYS);
  if (!p || p.keyHash !== keyHash()) return false;
  if (_payload && p.issuedAt < _payload.issuedAt) return false;
  _token = token; _payload = p;
  return true;
}

async function _load() {
  try {
    const { rows } = await _db().query('SELECT token, last_seen_ms FROM onprem_license_state WHERE id = 1');
    if (rows[0]) {
      _lastSeen = Math.max(_lastSeen, Number(rows[0].last_seen_ms) || 0);
      if (rows[0].token) _accept(rows[0].token);
    }
  } catch (e) { logger.warn('license', `could not read the saved license: ${e.message}`); }
}

async function _save() {
  try {
    await _db().query(
      `INSERT INTO onprem_license_state (id, token, last_seen_ms) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET token = EXCLUDED.token, last_seen_ms = GREATEST(onprem_license_state.last_seen_ms, EXCLUDED.last_seen_ms), updated_at = NOW()`,
      [_token, _lastSeen]
    );
  } catch (e) { logger.warn('license', `could not save the license: ${e.message}`); }
}

async function _members() {
  try {
    const { rows } = await _db().query('SELECT COUNT(*)::int AS n FROM company_members');
    return rows[0].n;
  } catch { return null; }
}

async function checkIn() {
  const now = _deps.now();
  _lastSeen = Math.max(_lastSeen, now);
  const base = (process.env.QM_LICENSE_SERVER || 'https://api.tryquickmind.com').replace(/\/+$/, '');
  const f = _deps.fetch || globalThis.fetch;
  try {
    const res = await f(`${base}/api/license/checkin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        licenseKey: process.env.QM_ONPREM_LICENSE_KEY,
        members: await _members(),
        version: process.env.BUILD_COMMIT || null,
        address: os.hostname(),
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.token) throw new Error(body.error || `HTTP ${res.status}`);
    if (!_accept(body.token)) throw new Error('the token QuickMind sent does not verify for this server, or is older than the one it has');
    _lastError = null;
    await _save();
    const v = current();
    logger.info('license', `checked in: ${_payload.status}, ${_payload.seats} seats, good until ${new Date(_payload.validUntil).toISOString()}${v.ok ? '' : ` (refusing: ${v.reason})`}`);
    return true;
  } catch (e) {
    _lastError = e.message;
    await _save();
    const v = current();
    logger.warn('license', `check-in failed (${e.message}); ${v.ok ? `serving on the last token until ${new Date(_payload.validUntil).toISOString()}` : `refusing: ${v.reason}`}`);
    return false;
  }
}

async function start() {
  if (!mode()) return;
  if (!(_deps.publicKeys || T.PUBLIC_KEYS).length) logger.error('license', 'no license public key is built in: this server will refuse every request');
  await _load();
  const loop = async () => {
    const ok = await checkIn();
    _timer = setTimeout(loop, ok ? CHECK_EVERY_MS : RETRY_MS);
    if (_timer.unref) _timer.unref();
  };
  await loop();
}

function stop() { if (_timer) clearTimeout(_timer); _timer = null; }

function status() {
  if (!mode()) return null;
  const v = current();
  return {
    ok: v.ok, reason: v.reason,
    status: _payload ? _payload.status : null,
    seats: _payload ? _payload.seats : null,
    validUntil: _payload ? new Date(_payload.validUntil).toISOString() : null,
    lastError: _lastError,
  };
}

function _setDeps(d) { _deps = { ..._deps, ...d }; }
function _reset() { _token = null; _payload = null; _lastSeen = 0; _lastError = null; stop(); }

module.exports = { mode, current, seatsFor, checkIn, start, stop, status, _setDeps, _reset };
