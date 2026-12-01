'use strict';

/**
 * settingsPane.js — open a macOS System Settings privacy pane.
 *
 * ── WHY THIS IS NOT `shell.openExternal` ────────────────────────────────────
 * It used to be. A packaged build then died the moment a user clicked "give
 * permissions" on a fresh install:
 *
 *     [FATAL:check.cc(361)] Check failed: false.   ← Chromium NOTREACHED()
 *     Thread 1 com.apple.launchservices.open-queue:
 *              xpc_connection_send_message_with_reply_sync
 *
 * `shell.openExternal` routes a URL through Chromium's own URL/scheme handling
 * before handing it to LaunchServices. `x-apple.systempreferences:` is an
 * Apple-private scheme (note the dot — legal per RFC 3986, but unusual), and
 * that combination reached a path Chromium asserts is unreachable. NOTREACHED
 * is a hard trap: no exception, no catch, the process is gone.
 *
 * `/usr/bin/open` is the same thing without Chromium in the middle — it is
 * LaunchServices' own front door, it is what every macOS shell script uses for
 * this, and it cannot take the app down: it is a separate process, so a
 * failure is an exit code, not a trap.
 *
 * DETACHED + UNREF so a slow LaunchServices call can never hold our exit, and
 * so the child's lifetime is not tied to ours.
 */

const { execFile, execFileSync } = require('child_process');

const PREFIX = 'x-apple.systempreferences:com.apple.preference.security?';

// ── CLOSING IT AGAIN, WHEN IT IS OURS (2026-10-23) ───────────────────────────
// Once the toggle is on, the user wants to be back in QuickMind, not left in
// front of System Settings. Two rules decide whether it may be closed:
//
//  · ONLY IF QUICKMIND LAUNCHED IT. If Settings was already open when we asked
//    for a pane, it is the user's, mid-something; it stays. We note when we
//    launched it, and close only a Settings process that started after that.
//  · NEVER BY APPLESCRIPT. `quit app "System Settings"` is an Apple event to
//    System Settings, and macOS asks the user to allow it: a new consent prompt
//    in the middle of the one we were finishing. A plain SIGTERM to a process
//    of the same user needs no consent; Settings has nothing unsaved (a privacy
//    toggle applies the moment it flips), and on the Screen & audio pane it
//    dismisses macOS's "Quit & Reopen" sheet the way Later does, which is what
//    setup asks the user to choose anyway.
//
// System Settings since macOS 13; System Preferences before it.
const SETTINGS_PROCESSES = ['System Settings', 'System Preferences'];
let _launchedAt = 0;   // when we opened a pane while Settings was not running; 0 = not ours
// A setup step takes minutes. Past this, a Settings window is not assumed to
// be the one we launched (the user may have closed ours and opened their own).
const OURS_FOR_MS = 15 * 60 * 1000;
const _oursStill = () => !!_launchedAt && Date.now() - _launchedAt < OURS_FOR_MS;

function _settingsPids() {
  const pids = [];
  for (const name of SETTINGS_PROCESSES) {
    try {
      const out = execFileSync('/usr/bin/pgrep', ['-x', name], { encoding: 'utf8', timeout: 2000 });
      for (const line of out.split('\n')) { const n = parseInt(line, 10); if (n > 0) pids.push(n); }
    } catch { /* pgrep exits 1 when nothing matches */ }
  }
  return pids;
}

/** Seconds from ps's `etime` ([[dd-]hh:]mm:ss), or null when it can't be read. */
function parseEtime(t) {
  const m = String(t || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+m[3]) * 60 + (+m[4]);
}

/** Did a process that has run `ageSeconds` start after we launched Settings? A
 *  few seconds of slack: LaunchServices starts it a moment after we ask. */
function startedSince(launchedAt, ageSeconds, now = Date.now()) {
  if (!launchedAt || ageSeconds == null) return false;
  return now - ageSeconds * 1000 >= launchedAt - 3000;
}

function _ageSeconds(pid) {
  try { return parseEtime(execFileSync('/bin/ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 })); }
  catch { return null; }
}

/**
 * Close System Settings if QuickMind launched it (see above), once a
 * permission it was opened for has landed. True when it closed one.
 */
function closeSettingsIfOurs() {
  if (process.platform !== 'darwin') return false;
  const launchedAt = _oursStill() ? _launchedAt : 0;
  _launchedAt = 0;
  if (!launchedAt) return false;
  let closed = false;
  for (const pid of _settingsPids()) {
    if (!startedSince(launchedAt, _ageSeconds(pid))) continue;
    try { process.kill(pid, 'SIGTERM'); closed = true; } catch (e) { console.warn(`[perm] closing System Settings failed: ${e && e.message}`); }
  }
  if (closed) console.log('[perm] permission on: closed the System Settings QuickMind opened');
  return closed;
}

/**
 * Open one Privacy & Security pane by its anchor (e.g. `Privacy_Accessibility`,
 * `Privacy_ScreenCapture`, `Privacy_AllFiles`, `Privacy_Automation`).
 *
 * @param {string} anchor  the pane anchor, or a full URL if it already has a scheme
 * @returns {boolean} false when it could not even be attempted (non-darwin / bad input)
 */
function openPrivacyPane(anchor) {
  if (process.platform !== 'darwin') return false;
  const a = String(anchor || '').trim();
  if (!a) return false;
  // Anchors are a fixed vocabulary from our own call sites, never user input —
  // but this is spawning a process, so refuse anything that is not one.
  const url = /^[a-z][a-z0-9.+-]*:/i.test(a) ? a : (/^[A-Za-z_]+$/.test(a) ? PREFIX + a : '');
  if (!url) { console.warn(`[perm] refusing to open a non-anchor pane: "${a}"`); return false; }
  // Not running now: this open launches it, so closing it later is ours to do.
  // Running: it is the user's, or ours from a moment ago (_launchedAt kept).
  if (!_oursStill()) _launchedAt = _settingsPids().length === 0 ? Date.now() : 0;
  try {
    const child = execFile('/usr/bin/open', [url], { timeout: 10_000 }, (err) => {
      // An error here is informative, never fatal: the coach bar still shows
      // and the user can reach the pane by hand.
      if (err) console.warn(`[perm] open("${url}") failed: ${err.message}`);
    });
    child.unref();
    return true;
  } catch (e) {
    console.warn(`[perm] open("${url}") threw: ${e && e.message}`);
    return false;
  }
}

module.exports = { openPrivacyPane, closeSettingsIfOurs, parseEtime, startedSince };
