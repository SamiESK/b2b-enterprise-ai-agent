'use strict';

/**
 * "Remember me" on the sign-in screen (onboarding.js SignIn).
 *
 * The box drew and toggled and did nothing: every session was kept on this
 * computer whatever it said. Now:
 *
 *   ticked (the default; and every sign-up)  the session is kept, as before.
 *   unticked                                  it lasts until QuickMind is quit.
 *
 * Quitting forgets it (will-quit, main.js), and so does the next launch if no
 * quit ran (a crash, a forced quit). A restart QuickMind makes itself is not
 * the user quitting: an update, "Quit & Reopen" after a permission is granted.
 * Those call keepForRestart() first, and the session comes back with the app.
 */

const KEY = 'authRemember';         // false: this run only. Absent: kept.
const KEEP = 'authKeepUntil';       // a restart we started, good until this time
const KEEP_MS = 2 * 60 * 1000;      // long enough to quit, install and reopen
const SESSION_KEYS = ['authToken', 'authIdToken', 'authRefreshToken', 'authUser'];

let _store = null;
let _forgotten = false;

/** main.js hands over its store once, so the restart paths need not carry it. */
function init(store) { _store = store; }
const _s = (store) => store || _store;

/** A fresh sign-in records its choice. true (or anything but false) keeps it. */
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

/** Signed out: nothing is left to remember or forget. */
function clear(store) {
  const s = _s(store);
  if (!s) return;
  s.delete(KEY);
  s.delete(KEEP);
}

/** Before a restart QuickMind starts itself, so the session survives it. */
function keepForRestart(store, now = Date.now()) {
  const s = _s(store);
  if (s && sessionOnly(s)) s.set(KEEP, now + KEEP_MS);
}

/** The restart did not happen after all (an update that declined to install). */
function cancelRestart(store) {
  const s = _s(store);
  if (s) s.delete(KEEP);
}

const _restarting = (s, now) => Number(s.get(KEEP) || 0) > now;

function _forget(s) {
  for (const k of SESSION_KEYS) s.delete(k);
  // KEY stays false: a token written after this (a refresh landing during
  // shutdown) is still this run's, and the next launch forgets it too.
  _forgotten = true;
}

/** On quit: a this-run-only session is forgotten, unless we are restarting. */
function onQuit(store, now = Date.now()) {
  const s = _s(store);
  if (!s || !sessionOnly(s) || _restarting(s, now)) return false;
  _forget(s);
  return true;
}

/** At launch, before anything reads the session. Returns whether one was forgotten. */
function atLaunch(store, now = Date.now()) {
  const s = _s(store);
  if (!s) return false;
  const restarting = _restarting(s, now);
  s.delete(KEEP);
  if (!sessionOnly(s) || restarting) return false;
  const had = !!s.get('authUser');
  _forget(s);
  _forgotten = false;   // this run starts signed out; a sign-in now is a new one
  return had;
}

/** Forgotten on the way out: the token-refresh hook must not write it back. */
function forgotten() { return _forgotten; }

module.exports = { init, setRemember, sessionOnly, clear, keepForRestart, cancelRestart, onQuit, atLaunch, forgotten, KEY, KEEP, KEEP_MS, SESSION_KEYS };
