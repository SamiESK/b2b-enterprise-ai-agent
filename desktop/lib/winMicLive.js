'use strict';


const FRESH_MS = 7000;
const INTERVAL_MS = 2000;
const RESTART_MS = [2000, 5000, 15000, 60000];

let _watch = null;
let _last = null;
let _failures = 0;
let _restartTimer = null;
let _gaveUp = false;
let _loggedFirst = false;

function _deps() {
  return module.exports._deps || { spawnWatch: require('./uiaHelper').spawnWatch, now: Date.now, setTimeout, log: (m) => console.log(m) };
}

function ensure() {
  if (process.platform !== 'win32' && !module.exports._deps) return;
  if (_watch || _restartTimer || _gaveUp) return;
  const d = _deps();
  _watch = d.spawnWatch('mic-watch', [String(INTERVAL_MS)], {
    onLine(parsed) {
      if (!parsed || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.apps)) {
        _last = { apps: parsed.apps.map(String), at: d.now() };
        _failures = 0;
        if (!_loggedFirst) { _loggedFirst = true; d.log(`[mic-live] audio engine answering: ${parsed.apps.length ? parsed.apps.join(' | ') : 'no program on the mic'}`); }
      } else if (parsed.error) {
        d.log(`[mic-live] audio engine read failed: ${parsed.error}`);
      }
    },
    onExit({ code, stopped }) {
      _watch = null;
      if (stopped) return;
      _failures += 1;
      if (_failures > RESTART_MS.length) { _gaveUp = true; d.log('[mic-live] the helper keeps exiting: using the registry list only'); return; }
      const wait = RESTART_MS[_failures - 1];
      d.log(`[mic-live] helper exited (${code}); starting it again in ${wait / 1000} s`);
      _restartTimer = d.setTimeout(() => { _restartTimer = null; ensure(); }, wait);
      if (_restartTimer && _restartTimer.unref) _restartTimer.unref();
    },
  });
  if (!_watch) _gaveUp = true;
}

function current() {
  ensure();
  const d = _deps();
  if (!_last || d.now() - _last.at > FRESH_MS) return null;
  return _last.apps.slice();
}

function stop() {
  if (_watch) { try { _watch.stop(); } catch {} _watch = null; }
}

function _reset() {
  stop();
  _watch = null; _last = null; _failures = 0; _restartTimer = null; _gaveUp = false; _loggedFirst = false;
}

module.exports = { ensure, current, stop, _reset, FRESH_MS };
