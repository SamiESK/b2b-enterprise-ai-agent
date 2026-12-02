'use strict';


const KEY = 'authRemember';
const KEEP = 'authKeepUntil';
const KEEP_MS = 2 * 60 * 1000;
const SESSION_KEYS = ['authToken', 'authIdToken', 'authRefreshToken', 'authUser'];

let _store = null;
let _forgotten = false;

function init(store) { _store = store; }
const _s = (store) => store || _store;

function setRemember(remember, store) {
  const s = _s(store);
  if (!s) return;
  if (remember === false) s.set(KEY, false);
  else s.delete(KEY);
}

function sessionOnly(store) {
  const s = _s(store);
  return !!s && s.get(KEY) === false;
}

function clear(store) {
  const s = _s(store);
  if (!s) return;
  s.delete(KEY);
  s.delete(KEEP);
}

function keepForRestart(store, now = Date.now()) {
  const s = _s(store);
  if (s && sessionOnly(s)) s.set(KEEP, now + KEEP_MS);
}

function cancelRestart(store) {
  const s = _s(store);
  if (s) s.delete(KEEP);
}

const _restarting = (s, now) => Number(s.get(KEEP) || 0) > now;

function _forget(s) {
  for (const k of SESSION_KEYS) s.delete(k);
  _forgotten = true;
}

function onQuit(store, now = Date.now()) {
  const s = _s(store);
  if (!s || !sessionOnly(s) || _restarting(s, now)) return false;
  _forget(s);
  return true;
}

function atLaunch(store, now = Date.now()) {
  const s = _s(store);
  if (!s) return false;
  const restarting = _restarting(s, now);
  s.delete(KEEP);
  if (!sessionOnly(s) || restarting) return false;
  const had = !!s.get('authUser');
  _forget(s);
  _forgotten = false;
  return had;
}

function forgotten() { return _forgotten; }

module.exports = { init, setRemember, sessionOnly, clear, keepForRestart, cancelRestart, onQuit, atLaunch, forgotten, KEY, KEEP, KEEP_MS, SESSION_KEYS };
