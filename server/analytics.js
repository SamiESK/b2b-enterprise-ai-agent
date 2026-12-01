'use strict';

/**
 * analytics.js — product analytics via PostHog's HTTP API. Zero dependencies.
 *
 * PRIVACY CONTRACT (absolute): events carry names, counts, durations, booleans,
 * and short enums ONLY. Never transcript text, dictation content, commands,
 * filenames, screen context, or any user-written string. The sanitizer below
 * enforces this mechanically — content-shaped keys are dropped, strings are
 * capped and newline-stripped — so a careless call site can't leak content.
 *
 * No-op unless POSTHOG_API_KEY is set (POSTHOG_HOST defaults to US cloud).
 * Events are batched (flush every 10s / 20 events) and never block or throw
 * into request paths.
 */

const https = require('https');
const { URL } = require('url');

const KEY = process.env.POSTHOG_API_KEY || '';
const HOST = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/$/, '');
const ENABLED = !!KEY;

// Keys whose VALUES are user content — always dropped, whatever the value.
const BLOCKED_KEYS = /^(text|content|transcript|command|question|prompt|answer|summary|title|filename|file_name|name|email|body|message|notes|glossary|screen|context)$/i;

function _sanitize(props = {}) {
  const out = {};
  for (const [k, v] of Object.entries(props)) {
    if (BLOCKED_KEYS.test(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean') { out[k] = v; continue; }
    if (typeof v === 'string') {
      const s = v.replace(/[\r\n]+/g, ' ').trim();
      if (s.length === 0 || s.length > 60) continue;   // long strings are content-shaped — drop
      out[k] = s;
    }
    // objects/arrays are dropped — events stay flat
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
    req.on('error', () => {});      // analytics must never take the app down
    req.on('timeout', () => { try { req.destroy(); } catch {} });
    req.end(body);
  } catch { /* never throw */ }
}

function _schedule() {
  if (_timer) return;
  _timer = setTimeout(() => { _timer = null; _flush(); }, 10000);
  if (_timer.unref) _timer.unref();  // don't hold the process open
}

/**
 * Track a product event. Fire-and-forget, content-free by construction.
 * @param {string} distinctId user id (already a pseudonymous UUID) or 'server'
 * @param {string} event      snake_case event name
 * @param {object} [props]    numbers/booleans/short enums only (sanitized)
 */
function track(distinctId, event, props) {
  if (!ENABLED || !event) return;
  // $set = PostHog person properties (plan tier, platform, …). Sanitized with
  // the same rules as event props so it can't carry content either.
  const { $set, ...rest } = props || {};
  _queue.push({
    event,
    distinct_id: String(distinctId || 'server'),
    properties: {
      ..._sanitize(rest),
      ...($set && typeof $set === 'object' ? { $set: _sanitize($set) } : {}),
      source: 'server',
    },
    timestamp: new Date().toISOString(),
  });
  if (_queue.length >= 20) _flush(); else _schedule();
}

process.on('beforeExit', _flush);

// ── Feature flags ─────────────────────────────────────────────────────────────
// Remote switches evaluated via PostHog's /decide API with the same project
// key. Cached 60s per distinct_id; ANY failure (no key, timeout, network)
// returns the caller's default — flags can only ever degrade to shipped
// behavior, never break a request.
const _flagCache = new Map(); // distinctId → { at, flags }
const _FLAG_TTL_MS = 60_000;

function _fetchFlags(distinctId) {
  return new Promise((resolve) => {
    try {
      const u = new URL(HOST + '/decide/?v=3');
      const body = JSON.stringify({ api_key: KEY, distinct_id: String(distinctId) });
      const req = https.request(
        { hostname: u.hostname, path: u.pathname + u.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 3000 },
        (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => {
            try { resolve(JSON.parse(data).featureFlags || {}); } catch { resolve(null); }
          });
        }
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => { try { req.destroy(); } catch {} resolve(null); });
      req.end(body);
    } catch { resolve(null); }
  });
}

/**
 * Evaluate a feature flag for a user. Returns the flag's value (boolean or
 * variant string) or `def` when the flag doesn't exist / can't be fetched.
 * @param {string} name flag key in PostHog
 * @param {*} def default when unavailable
 * @param {string} distinctId user id ('server' for global)
 */
async function getFlag(name, def, distinctId = 'server') {
  if (!ENABLED) return def;
  const now = Date.now();
  let entry = _flagCache.get(distinctId);
  if (!entry || now - entry.at > _FLAG_TTL_MS) {
    const flags = await _fetchFlags(distinctId);
    if (flags) {
      entry = { at: now, flags };
      if (_flagCache.size > 5000) _flagCache.clear();
      _flagCache.set(distinctId, entry);
    } else if (!entry) {
      return def; // no cache and fetch failed
    } // else: keep serving the stale cache
  }
  const v = entry.flags[name];
  return v === undefined ? def : v;
}

module.exports = { track, getFlag, enabled: ENABLED };
