'use strict';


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

function _optedOut() { return false; }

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
  } catch { }
}

function _schedule() {
  if (_timer) return;
  _timer = setTimeout(() => { _timer = null; _flush(); }, 10000);
  if (_timer.unref) _timer.unref();
}

function track(event, props) {
  if (!ENABLED || !event || _optedOut()) return;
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

function alias(userId) {
  if (!ENABLED || !userId || _optedOut()) return;
  _queue.push({
    event: '$create_alias',
    distinct_id: String(userId),
    properties: { alias: _distinctId(), source: 'desktop' },
    timestamp: new Date().toISOString(),
  });
  _flush();
}

function flush() { _flush(); }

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
const _flagTimer = setInterval(prefetchFlags, 5 * 60 * 1000);
if (_flagTimer.unref) _flagTimer.unref();

function getFlag(name, def) {
  if (!ENABLED || !_flags) return def;
  const v = _flags[name];
  return v === undefined ? def : v;
}

module.exports = { track, alias, flush, prefetchFlags, getFlag, enabled: ENABLED };
