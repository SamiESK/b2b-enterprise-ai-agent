'use strict';

/**
 * lib/companyPolicy.js — what a company's admins decide for everyone, applied
 * in the company's app (ADR 0037, addendum 2026-11-06).
 *
 * Three switches:
 *   screenContext  what is on screen goes with a request (state.screenContextEnabled)
 *   magicDot       the dot beside selected text (ipc/magicDot.js)
 *   runningApps    the open apps and browser tabs listed in the + menu
 *
 * The server keeps each as one of four choices (server/companyPolicies.js):
 * 'on-locked', 'on', 'off', 'off-locked'. What a person gets:
 *
 *   locked    the admin's choice, always; flipping the switch is refused
 *   unlocked  the admin's choice from the moment it last changed (`since`),
 *             until the person flips the switch; then theirs, until the
 *             admin changes that choice again
 *
 * A person's flips are timestamped in `settingChosenAt`, which syncs with
 * their other settings. So nothing is "applied once" by writing anyone's
 * setting: it is decided every time, from two timestamps, and it does not
 * matter which of a person's computers asked first, or whether a sign-in's
 * cloud pull lands before or after the policy. That is how everyone who had
 * screen context and MagicDot on finds them off, on every computer, and can
 * still turn them back on.
 *
 * Until the server answers, the last policy it gave is used (kept on disk,
 * `companyPolicyCache`), and before it ever answered, DEFAULTS: a lock holds
 * from the app's first moment, not from the first network round trip.
 *
 * QuickMind's own app: none of this. `isOn` reads the stored setting exactly
 * as before (screen context and MagicDot on unless turned off), running apps
 * are always listed, and nothing here writes anything.
 */

const fs = require('fs');

const KEYS = Object.freeze(['screenContext', 'magicDot', 'runningApps']);
// The stored setting each switch keeps the person's own choice in.
const SETTING = Object.freeze({
  screenContext: 'screenContextEnabled',
  magicDot: 'magicDotEnabled',
  runningApps: 'runningAppsEnabled',
});
// The server's defaults (server/companyPolicies.js DEFAULTS), for an app that
// has not heard from it yet. company-policy.test.js holds the two equal.
const DEFAULTS = Object.freeze({ screenContext: 'off', magicDot: 'off', runningApps: 'on' });
const CHOICES = Object.freeze(['on-locked', 'on', 'off', 'off-locked']);
const CACHE_KEY = 'companyPolicyCache';
const CHOSEN_KEY = 'settingChosenAt';
// How often a running app asks again: on focus at most every 2 minutes, and
// every 10 minutes regardless, so an admin's change reaches people within
// minutes without a restart.
const MIN_GAP_MS = 2 * 60 * 1000;
const POLL_MS = 10 * 60 * 1000;
// The server's clock against this computer's, from the last answer. A
// person's flip is stamped on the server's clock, so a computer whose clock is
// off still orders it correctly against an admin's change.
const MAX_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

const _ms = (t) => {
  if (t == null) return 0;
  const n = typeof t === 'number' ? t : Date.parse(t);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Pure: what a person gets for one switch.
 *   policy  { choice, since }   from the server (or DEFAULTS, never changed)
 *   person  { stored, chosenAt } their own switch and when they flipped it
 */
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

/** Pure: a server answer this module can use, or null. All three or nothing. */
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

// ── THE STORE IS READ ONCE, NOT ON EVERY QUESTION ───────────────────────────
// electron-store 8 (conf 10) reads and parses its WHOLE file on every get, and
// that file holds the chat history (chatHistory, importedConversations): a few
// MB for anyone who uses the app. A question here read it three times in a
// company's app (the kept policy, the person's switch, when they flipped it).
// MagicDot asks on every wheel event and click anywhere on the computer
// (ipc/magicDot.js), and the + menu on every list it loads. Measured: 20 ms a
// question at 5 MB, 183 ms at 20 MB. (Blamed first for the + menu freezing in
// a company's app, 2026-11-07; that was brand-preload.js. This cost is real
// on its own.)
//
// So the inputs come from one parse and are kept until the file changes (one
// stat: size, time and inode; conf's atomic write puts a new file in place) or
// anything writes through this store (its 'change' event, and this module's own
// writes). A store with no file (the tests' stand-ins) is asked as before.
const INPUT_KEYS = Object.freeze([CACHE_KEY, CHOSEN_KEY, ...Object.values(SETTING)]);
let _memo = null;        // { sig, data }: the inputs as of the file's signature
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
  try { all = _store.store; } catch { all = null; }   // the one parse
  if (!all || typeof all !== 'object') return null;
  const data = {};
  for (const k of INPUT_KEYS) if (Object.prototype.hasOwnProperty.call(all, k)) data[k] = all[k];
  _memo = { sig, data };
  return data;
}

/** Wired once in main.js, after the store and the brand exist and before any window. */
function init({ store, isEnterprise, signedIn } = {}) {
  if (_unwatch) { try { _unwatch(); } catch { /* the old store is gone */ } _unwatch = null; }
  _forget();
  _store = store || null;
  _enterprise = typeof isEnterprise === 'function' ? isEnterprise : () => false;
  _signedIn = typeof signedIn === 'function' ? signedIn : () => true;
  // Any write through this store (settings, a cloud pull, the sign-out reset).
  const ev = _store && _store.events;
  if (ev && typeof ev.on === 'function') {
    ev.on('change', _forget);
    _unwatch = () => { try { ev.removeListener('change', _forget); } catch { /* already gone */ } };
  }
  _last = snapshot();
  if (active()) {
    // The file every settings read parses: how heavy a read is on this computer.
    let size = '';
    try { if (_store && typeof _store.path === 'string') size = ` (settings file ${(fs.statSync(_store.path).size / 1e6).toFixed(1)} MB)`; } catch { /* no size to say */ }
    console.log(`[company-policy] starting with ${_describe()}${size}`);
  }
}

/** ipc/settings.js hands this its "mark the settings changed and push them". */
function setPersist(fn) { _persist = typeof fn === 'function' ? fn : null; }

/** main.js hands this api.enterprisePolicies. */
function setFetcher(fn) { _fetch = typeof fn === 'function' ? fn : null; }

/** True in a company's app: the policy applies. Never in QuickMind's own. */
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

/** One switch as this person gets it: { on, locked, choice, mine }. */
function stateOf(key) {
  if (!KEYS.includes(key)) throw new Error(`companyPolicy: no switch named ${key}`);
  if (!active()) {
    // QuickMind's own app, exactly as before this file existed.
    if (key === 'runningApps') return { on: true, locked: false, choice: null, mine: false };
    return { on: _get(SETTING[key], true) !== false, locked: false, choice: null, mine: false };
  }
  const stored = _get(SETTING[key], undefined);
  const chosen = _get(CHOSEN_KEY, {}) || {};
  return decide(key, _policy()[key], { stored: typeof stored === 'boolean' ? stored : undefined, chosenAt: chosen[key] });
}

function isOn(key) { return stateOf(key).on; }

/** What the windows draw: each switch's on/off and whether it is the admin's to change. */
function snapshot() {
  const out = { active: active() };
  for (const k of KEYS) { const s = stateOf(k); out[k] = { on: s.on, locked: s.locked }; }
  return out;
}

function _describe(snap = snapshot()) {
  return KEYS.map((k) => `${k}=${snap[k].on ? 'on' : 'off'}${snap[k].locked ? ' (locked)' : ''}`).join(', ');
}

/** Tell the listeners what changed since the last time anyone was told. */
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

/** Called with every change to what a person gets. Returns the unsubscribe. */
function onChange(fn) { _listeners.add(fn); return () => _listeners.delete(fn); }

/**
 * The person flips a switch in a company's app. Refused while it is locked
 * (the answer says so, and what it stays at). Stamped on the server's clock,
 * and never at or before the admin's last change, so the flip always counts.
 */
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
  // Settings › save pushes once itself, after everything it was sent.
  if (persist && _persist) { try { _persist(`company-policy:${key}`); } catch {} }
  _settle(`${key} switched by the person`);
  return { ok: true, locked: false, on: !!on };
}

/** A policy from the server (GET /api/enterprise/policies, or /me's `policies`). */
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

/**
 * Something other than this file changed a person's settings (a cloud pull,
 * the sign-out reset): tell the listeners if what they get changed.
 */
function recheck(reason = 'settings changed') { if (_store) { _forget(); _settle(reason); } }

/** Ask the server (api.enterprisePolicies, setFetcher); at most one at a time. */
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
      return p || null;
    } catch (e) {
      console.warn(`[company-policy] ${reason}: could not read the policy (${e && e.message}); keeping the one this app has`);
      return null;
    } finally { _inflight = null; }
  })();
  return _inflight;
}

/** Ask every 10 minutes while the app runs (a company's app only). */
function startPolling() {
  if (!active() || _timer) return;
  _timer = setInterval(() => { refresh({ reason: 'every 10 minutes' }); }, POLL_MS);
  if (_timer.unref) _timer.unref();
}

function _reset() {
  if (_unwatch) { try { _unwatch(); } catch { /* the old store is gone */ } _unwatch = null; }
  _forget();
  _store = null; _enterprise = () => false; _signedIn = () => true; _persist = null; _fetch = null; _skewMs = 0; _last = null;
  _inflight = null; _lastFetch = 0; if (_timer) clearInterval(_timer); _timer = null; _listeners.clear();
}

module.exports = {
  KEYS, SETTING, DEFAULTS, CHOICES, CACHE_KEY, CHOSEN_KEY, MIN_GAP_MS, POLL_MS,
  decide, cleanPolicy, init, setPersist, setFetcher, active, stateOf, isOn, snapshot, onChange,
  setMine, apply, recheck, refresh, startPolling, _reset,
};
