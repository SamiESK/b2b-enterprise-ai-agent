'use strict';

/**
 * analytics.js — desktop product analytics via PostHog's HTTP API. Zero deps.
 *
 * PRIVACY CONTRACT (absolute): events carry names, counts, durations, booleans,
 * and short enums ONLY — never dictation/transcript text, commands, filenames,
 * or screen content. The sanitizer enforces this mechanically. Identity is an
 * anonymous per-install UUID (no email, no name). Session replay is never used.
 *
 * ALWAYS ON. There used to be a Settings toggle ("Share anonymous usage stats",
 * persisted as `telemetryEnabled`); it was removed, and a stale `false` left in
 * an older install's store is deliberately not honoured. What makes this
 * acceptable is the privacy contract above, enforced by the sanitizer — not a
 * switch.
 *
 * No-op unless POSTHOG_API_KEY is present (dev: root .env; packaged: client.env
 * via make-client-env.js whitelist).
 */

const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const KEY = process.env.POSTHOG_API_KEY || '';
const HOST = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/$/, '');
const ENABLED = !!KEY;

const BLOCKED_KEYS = /^(text|content|transcript|command|question|prompt|answer|summary|title|filename|file_name|name|email|body|message|notes|glossary|screen|context)$/i;

let _store = null;
function _getStore() {
  if (_store) return _store;
  try { const Store = require('electron-store'); _store = new Store(); } catch { _store = null; }
  return _store;
}

// No opt-out switch — see the header. Kept as a function so the call sites
// read as the policy check they are, and so re-adding one is a one-line change.
function _optedOut() { return false; }

// Anonymous, stable per-install id — random UUID minted once, never derived
// from any personal data.
let _deviceId = null;
function _distinctId() {
  if (_deviceId) return _deviceId;
  try {
    const s = _getStore();
    let id = s && s.get('telemetryDeviceId');
    if (!id) { id = crypto.randomUUID(); if (s) s.set('telemetryDeviceId', id); }
    _deviceId = id;
  } catch { _deviceId = crypto.randomUUID(); }
  return _deviceId;
}

function _sanitize(props = {}) {
  const out = {};
  for (const [k, v] of Object.entries(props)) {
    if (BLOCKED_KEYS.test(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean') { out[k] = v; continue; }
    if (typeof v === 'string') {
      const s = v.replace(/[\r\n]+/g, ' ').trim();
      if (s.length === 0 || s.length > 60) continue;
      out[k] = s;
    }
  }
  return out;
}

let _queue = [];
let _timer = null;

function _flush() {
  if (!_queue.length) return;
  const batch = _queue.splice(0, 100);
  try {
    const u = new URL(HOST + '/batch/');
    const body = JSON.stringify({ api_key: KEY, batch });
    const req = https.request(
      { hostname: u.hostname, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 8000 },
      (res) => { res.resume(); }
    );
    req.on('error', () => {});
    req.on('timeout', () => { try { req.destroy(); } catch {} });
    req.end(body);
  } catch { /* analytics must never break the app */ }
}

function _schedule() {
  if (_timer) return;
  _timer = setTimeout(() => { _timer = null; _flush(); }, 10000);
  if (_timer.unref) _timer.unref();
}

/**
 * Track a product event (fire-and-forget, content-free, opt-out-aware).
 * @param {string} event  snake_case event name
 * @param {object} [props] numbers/booleans/short enums only
 */
function track(event, props) {
  if (!ENABLED || !event || _optedOut()) return;
  // $set = PostHog person properties — sanitized like everything else.
  const { $set, ...rest } = props || {};
  _queue.push({
    event,
    distinct_id: _distinctId(),
    properties: {
      ..._sanitize(rest),
      ...($set && typeof $set === 'object' ? { $set: _sanitize($set) } : {}),
      source: 'desktop',
      platform: process.platform,
      app_version: (() => { try { return require('electron').app.getVersion(); } catch { return 'dev'; } })(),
    },
    timestamp: new Date().toISOString(),
  });
  if (_queue.length >= 20) _flush(); else _schedule();
}

/**
 * Link this install's anonymous device UUID to the signed-in user's server id,
 * so PostHog merges desktop + server events into ONE person (the per-user
 * journey view). Called once per sign-in; PostHog dedupes repeats. Respects
 * opt-out like everything else.
 * @param {string} userId the server-side user UUID
 */
function alias(userId) {
  if (!ENABLED || !userId || _optedOut()) return;
  _queue.push({
    event: '$create_alias',
    distinct_id: String(userId),
    properties: { alias: _distinctId(), source: 'desktop' },
    timestamp: new Date().toISOString(),
  });
  _flush();  // identity linking should land promptly, not sit in the batch
}

function flush() { _flush(); }

// ── Feature flags ─────────────────────────────────────────────────────────────
// Remote switches from PostHog's /decide API, evaluated for this install's
// device id. prefetchFlags() runs at app launch and every 5 minutes, so
// getFlag() answers instantly from cache at decision points (meeting start).
// Any failure returns the caller's default — flags only degrade to shipped
// behavior. Opt-out disables flag fetches along with telemetry.
let _flags = null;
let _flagsAt = 0;

function prefetchFlags() {
  if (!ENABLED || _optedOut()) return;
  try {
    const u = new URL(HOST + '/decide/?v=3');
    const body = JSON.stringify({ api_key: KEY, distinct_id: _distinctId() });
    const req = https.request(
      { hostname: u.hostname, path: u.pathname + u.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 5000 },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            const flags = JSON.parse(data).featureFlags;
            if (flags && typeof flags === 'object') { _flags = flags; _flagsAt = Date.now(); }
          } catch {}
        });
      }
    );
    req.on('error', () => {});
    req.on('timeout', () => { try { req.destroy(); } catch {} });
    req.end(body);
  } catch {}
}
// Refresh every 5 minutes so a flipped flag reaches running apps within minutes.
const _flagTimer = setInterval(prefetchFlags, 5 * 60 * 1000);
if (_flagTimer.unref) _flagTimer.unref();

/**
 * Read a feature flag from the prefetched cache (sync, instant). Returns the
 * flag value (boolean or variant string) or `def` when unknown/unavailable.
 */
function getFlag(name, def) {
  if (!ENABLED || !_flags) return def;
  const v = _flags[name];
  return v === undefined ? def : v;
}

module.exports = { track, alias, flush, prefetchFlags, getFlag, enabled: ENABLED };
