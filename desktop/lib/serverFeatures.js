'use strict';

const KNOWN = Object.freeze(['voice', 'dailyBrief']);
const CACHE_KEY = 'companyFeaturesCache';

let _store = null;
let _last = [];
const _listeners = new Set();

function clean(features) {
  if (!features || typeof features !== 'object' || Array.isArray(features)) return null;
  const out = {};
  for (const k of KNOWN) {
    const f = features[k];
    out[k] = !(f && typeof f === 'object' && f.on === false);
  }
  return out;
}

function _cached() {
  if (!_store) return null;
  try { return clean(Object.fromEntries(KNOWN.map((k) => [k, { on: (_store.get(CACHE_KEY, {}) || {})[k] !== false }]))); } catch { return null; }
}

function offList() {
  const c = _cached();
  return c ? KNOWN.filter((k) => c[k] === false) : [];
}

function isOn(name) { return !offList().includes(name); }

function init({ store } = {}) {
  _store = store || null;
  _last = offList();
  if (_last.length) console.log(`[company-features] off by the provider: ${_last.join(', ')}`);
  return _last;
}

function onChange(fn) { _listeners.add(fn); return () => _listeners.delete(fn); }

function apply(features, { reason = 'server' } = {}) {
  if (!_store) return false;
  const c = clean(features);
  if (!c) return false;
  try { _store.set(CACHE_KEY, { ...c, at: Date.now() }); } catch (e) { console.warn('[company-features] could not keep the switches:', e.message); return false; }
  const now = offList();
  const changed = KNOWN.filter((k) => _last.includes(k) !== now.includes(k));
  _last = now;
  if (!changed.length) return false;
  console.log(`[company-features] ${reason}: ${changed.map((k) => `${k} ${now.includes(k) ? 'off' : 'on'}`).join(', ')}`);
  for (const fn of _listeners) {
    try { fn({ changed, off: now.slice(), reason }); } catch (e) { console.warn('[company-features] a listener failed:', e.message); }
  }
  return true;
}

function refused(name, { reason = 'the server refused a request' } = {}) {
  if (!KNOWN.includes(name)) return false;
  const c = _cached() || {};
  return apply(Object.fromEntries(KNOWN.map((k) => [k, { on: k !== name && c[k] !== false }])), { reason });
}

function _reset() { _store = null; _last = []; _listeners.clear(); }

module.exports = { KNOWN, CACHE_KEY, clean, offList, isOn, init, onChange, apply, refused, _reset };
