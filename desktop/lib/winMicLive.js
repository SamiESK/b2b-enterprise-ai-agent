'use strict';

/**
 * winMicLive.js — which programs are recording from a microphone RIGHT NOW,
 * on Windows, from the audio engine itself (2026-11-16).
 *
 * winMic.js read the registry's privacy ConsentStore (an app is on the mic
 * when its LastUsedTimeStop is 0). On a tester's Windows 11 PC that store had
 * stopped being written on 2026-10-14: QuickMind's own entry dated its last
 * mic use a month before a dictation that morning, Chrome's was a month old
 * during a live Meet call, and the one entry at 0 was a Medal version long
 * since replaced, left there by a crash. So every call looked like "no
 * meeting app on the mic": no meeting prompt, and a recording's "is the call
 * still going?" check said no and stopped it seconds in.
 *
 * Here the helper (QuickMindUIA.exe `mic-watch`) lists, every 2 s, each
 * program with an Active capture session on any microphone, written with its
 * parents ("child>parent>grandparent": a browser's audio service, Teams'
 * WebView2) so the meeting app can be found anywhere in the chain. One
 * long-running process, not one per poll.
 *
 * current() is synchronous (the detectors are): the last reading while it is
 * fresh, else null, and the caller falls back to the registry.
 */

const FRESH_MS = 7000;        // older than ~3 ticks: the watcher is not answering
const INTERVAL_MS = 2000;
const RESTART_MS = [2000, 5000, 15000, 60000];

let _watch = null;
let _last = null;             // { apps: string[], at: number }
let _failures = 0;
let _restartTimer = null;
let _gaveUp = false;
let _loggedFirst = false;

function _deps() {
  return module.exports._deps || { spawnWatch: require('./uiaHelper').spawnWatch, now: Date.now, setTimeout, log: (m) => console.log(m) };
}

/** Start the watcher if it is not running (Windows only; a no-op elsewhere). */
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
  if (!_watch) _gaveUp = true;   // no helper (dev without the exe): registry only
}

/** The programs on the mic now, from the audio engine, or null when it has no fresh answer. */
function current() {
  ensure();
  const d = _deps();
  if (!_last || d.now() - _last.at > FRESH_MS) return null;
  return _last.apps.slice();
}

function stop() {
  if (_watch) { try { _watch.stop(); } catch {} _watch = null; }
}

/** Tests only. */
function _reset() {
  stop();
  _watch = null; _last = null; _failures = 0; _restartTimer = null; _gaveUp = false; _loggedFirst = false;
}

module.exports = { ensure, current, stop, _reset, FRESH_MS };
