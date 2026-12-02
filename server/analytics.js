'use strict';


const https = require('https');
const { URL } = require('url');

const KEY = process.env.POSTHOG_API_KEY || '';
const HOST = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/$/, '');
const ENABLED = !!KEY;

const BLOCKED_KEYS = /^(text|content|transcript|command|question|prompt|answer|summary|title|filename|file_name|name|email|body|message|notes|glossary|screen|context)$/i;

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
  } catch { }
}

function _schedule() {
  if (_timer) return;
  _timer = setTimeout(() => { _timer = null; _flush(); }, 10000);
  if (_timer.unref) _timer.unref();
}

function track(distinctId, event, props) {
  if (!ENABLED || !event) return;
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

const _flagCache = new Map();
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
      return def;
    }
  }
  const v = entry.flags[name];
  return v === undefined ? def : v;
}

module.exports = { track, getFlag, enabled: ENABLED };
