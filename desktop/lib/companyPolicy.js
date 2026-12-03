'use strict';


const fs = require('fs');

const KEYS = Object.freeze(['screenContext', 'magicDot', 'runningApps']);
const SETTING = Object.freeze({
  screenContext: 'screenContextEnabled',
  magicDot: 'magicDotEnabled',
  runningApps: 'runningAppsEnabled',
});
const DEFAULTS = Object.freeze({ screenContext: 'off', magicDot: 'off', runningApps: 'on' });
const CHOICES = Object.freeze(['on-locked', 'on', 'off', 'off-locked']);
const CACHE_KEY = 'companyPolicyCache';
const CHOSEN_KEY = 'settingChosenAt';
const MIN_GAP_MS = 2 * 60 * 1000;
const POLL_MS = 10 * 60 * 1000;
const MAX_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

const _ms = (t) => {
  if (t == null) return 0;
  const n = typeof t === 'number' ? t : Date.parse(t);
  return Number.isFinite(n) ? n : 0;
};

function decide(key, policy, person = {}) {
  const choice = CHOICES.includes(policy && policy.choice) ? policy.choice : DEFAULTS[key];
  const adminOn = choice === 'on' || choice === 'on-locked';
  const locked = choice === 'on-locked' || choice === 'off-locked';
  if (locked) return { on: adminOn, locked: true, choice, mine: false };
  const since = _ms(policy && policy.since);
  const chosenAt = Number(person.chosenAt) || 0;
  if (chosenAt > since && typeof person.stored === 'boolean') return { on: person.stored, locked: false, choice, mine: true };
  return { on: adminOn, locked: false, choice, mine: false };
}

function cleanPolicy(p) {
  if (!p || typeof p !== 'object') return null;
  const out = {};
  for (const k of KEYS) {
    const s = p[k];
    if (!s || !CHOICES.includes(s.choice)) return null;
    out[k] = { choice: s.choice, since: s.since && _ms(s.since) ? new Date(_ms(s.since)).toISOString() : null };
  }
  return out;
}

let _store = null;
let _enterprise = () => false;
let _persist = null;
let _fetch = null;
let _signedIn = () => true;
let _skewMs = 0;
let _last = null;
let _inflight = null;
let _lastFetch = 0;
let _timer = null;
const _listeners = new Set();

const INPUT_KEYS = Object.freeze([CACHE_KEY, CHOSEN_KEY, ...Object.values(SETTING)]);
let _memo = null;
let _unwatch = null;
function _forget() { _memo = null; }
function _fileSig() {
  const p = _store && typeof _store.path === 'string' ? _store.path : null;
  if (!p) return null;
  try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return 'no file'; }
}
function _inputs() {
  const sig = _fileSig();
  if (sig === null) return null;
  if (_memo && _memo.sig === sig) return _memo.data;
  let all = null;
  try { all = _store.store; } catch { all = null; }
  if (!all || typeof all !== 'object') return null;
  const data = {};
  for (const k of INPUT_KEYS) if (Object.prototype.hasOwnProperty.call(all, k)) data[k] = all[k];
  _memo = { sig, data };
  return data;
}

function init({ store, isEnterprise, signedIn } = {}) {
  if (_unwatch) { try { _unwatch(); } catch { } _unwatch = null; }
  _forget();
  _store = store || null;
  _enterprise = typeof isEnterprise === 'function' ? isEnterprise : () => false;
  _signedIn = typeof signedIn === 'function' ? signedIn : () => true;
  const ev = _store && _store.events;
  if (ev && typeof ev.on === 'function') {
    ev.on('change', _forget);
    _unwatch = () => { try { ev.removeListener('change', _forget); } catch { } };
  }
  _last = snapshot();
  if (active()) {
    let size = '';
    try { if (_store && typeof _store.path === 'string') size = ` (settings file ${(fs.statSync(_store.path).size / 1e6).toFixed(1)} MB)`; } catch { }
    console.log(`[company-policy] starting with ${_describe()}${size}`);
  }
}

function setPersist(fn) { _persist = typeof fn === 'function' ? fn : null; }

function setFetcher(fn) { _fetch = typeof fn === 'function' ? fn : null; }

function active() {
  try { return !!(_store && _enterprise()); } catch { return false; }
}

function _get(key, fallback) {
  if (!_store) return fallback;
  if (INPUT_KEYS.includes(key)) {
    const data = _inputs();
    if (data) return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback;
  }
  try { return _store.get(key, fallback); } catch { return fallback; }
}

function _policy() {
  const cached = cleanPolicy(_get(CACHE_KEY, null));
  if (cached) return cached;
  return Object.fromEntries(KEYS.map((k) => [k, { choice: DEFAULTS[k], since: null }]));
}

function stateOf(key) {
  if (!KEYS.includes(key)) throw new Error(`companyPolicy: no switch named ${key}`);
  if (!active()) {
    if (key === 'runningApps') return { on: true, locked: false, choice: null, mine: false };
    return { on: _get(SETTING[key], true) !== false, locked: false, choice: null, mine: false };
  }
  const stored = _get(SETTING[key], undefined);
  const chosen = _get(CHOSEN_KEY, {}) || {};
  return decide(key, _policy()[key], { stored: typeof stored === 'boolean' ? stored : undefined, chosenAt: chosen[key] });
}

function isOn(key) { return stateOf(key).on; }

function snapshot() {
  const out = { active: active() };
  for (const k of KEYS) { const s = stateOf(k); out[k] = { on: s.on, locked: s.locked }; }
  return out;
}

function _describe(snap = snapshot()) {
  return KEYS.map((k) => `${k}=${snap[k].on ? 'on' : 'off'}${snap[k].locked ? ' (locked)' : ''}`).join(', ');
}

function _settle(reason) {
  const now = snapshot();
  const before = _last || now;
  _last = now;
  const changed = KEYS.filter((k) => before[k].on !== now[k].on || before[k].locked !== now[k].locked);
  if (!changed.length) return changed;
  console.log(`[company-policy] ${reason}: ${changed.map((k) => `${k} → ${now[k].on ? 'on' : 'off'}${now[k].locked ? ' (locked)' : ''}`).join(', ')}`);
  for (const fn of _listeners) {
    try { fn({ changed, policy: now, reason }); } catch (e) { console.warn('[company-policy] a listener failed:', e.message); }
  }
  return changed;
}

function onChange(fn) { _listeners.add(fn); return () => _listeners.delete(fn); }

function setMine(key, on, { persist = true } = {}) {
  if (!KEYS.includes(key)) throw new Error(`companyPolicy: no switch named ${key}`);
  if (!active()) return { ok: false, locked: false, on: isOn(key), reason: 'not_a_company_app' };
  const before = stateOf(key);
  if (before.locked) {
    console.log(`[company-policy] ${key}: the switch is locked by an admin; it stays ${before.on ? 'on' : 'off'}`);
    return { ok: false, locked: true, on: before.on };
  }
  const since = _ms(_policy()[key].since);
  const at = Math.max(Date.now() + _skewMs, since + 1);
  try {
    _store.set(SETTING[key], !!on);
    _forget();
    _store.set(CHOSEN_KEY, { ...(_get(CHOSEN_KEY, {}) || {}), [key]: at });
  } catch (e) { console.warn(`[company-policy] ${key}: could not keep the choice:`, e.message); }
  _forget();
  if (persist && _persist) { try { _persist(`company-policy:${key}`); } catch {} }
  _settle(`${key} switched by the person`);
  return { ok: true, locked: false, on: !!on };
}

function apply(policies, { reason = 'server' } = {}) {
  if (!active()) return false;
  const clean = cleanPolicy(policies);
  if (!clean) { console.warn(`[company-policy] ${reason}: the server's answer is not a policy; keeping the one this app has`); return false; }
  const serverNow = _ms(policies.now);
  if (serverNow) {
    const skew = serverNow - Date.now();
    _skewMs = Math.abs(skew) <= MAX_SKEW_MS ? skew : 0;
  }
  try { _store.set(CACHE_KEY, { ...clean, at: Date.now() }); } catch (e) { console.warn('[company-policy] could not keep the policy:', e.message); }
  _forget();
  _settle(reason);
  return true;
}

function recheck(reason = 'settings changed') { if (_store) { _forget(); _settle(reason); } }

async function refresh({ fetchPolicies = _fetch, force = false, reason = 'refresh' } = {}) {
  if (!active() || typeof fetchPolicies !== 'function') return null;
  try { if (!_signedIn()) return null; } catch { return null; }
  if (_inflight) return _inflight;
  if (!force && Date.now() - _lastFetch < MIN_GAP_MS) return null;
  _lastFetch = Date.now();
  _inflight = (async () => {
    try {
      const r = await fetchPolicies();
      const p = r && r.policies;
      if (p) apply(p, { reason });
      if (r && r.features) { try { require('./serverFeatures').apply(r.features, { reason }); } catch (e) { console.warn('[company-features] could not apply:', e.message); } }
      return p || null;
    } catch (e) {
      console.warn(`[company-policy] ${reason}: could not read the policy (${e && e.message}); keeping the one this app has`);
      return null;
    } finally { _inflight = null; }
  })();
  return _inflight;
}

function startPolling() {
  if (!active() || _timer) return;
  _timer = setInterval(() => { refresh({ reason: 'every 10 minutes' }); }, POLL_MS);
  if (_timer.unref) _timer.unref();
}

function _reset() {
  if (_unwatch) { try { _unwatch(); } catch { } _unwatch = null; }
  _forget();
  _store = null; _enterprise = () => false; _signedIn = () => true; _persist = null; _fetch = null; _skewMs = 0; _last = null;
  _inflight = null; _lastFetch = 0; if (_timer) clearInterval(_timer); _timer = null; _listeners.clear();
}

module.exports = {
  KEYS, SETTING, DEFAULTS, CHOICES, CACHE_KEY, CHOSEN_KEY, MIN_GAP_MS, POLL_MS,
  decide, cleanPolicy, init, setPersist, setFetcher, active, stateOf, isOn, snapshot, onChange,
  setMine, apply, recheck, refresh, startPolling, _reset,
};
