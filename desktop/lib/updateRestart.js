'use strict';
// ── INSTALL A DOWNLOADED UPDATE WHEN NOBODY WILL NOTICE ─────────────────────
// Updates download silently (ipc/updater.js) and install on quit. But
// QuickMind almost never quits: the window's close button minimises it, it
// starts at login and lives in the tray. So a downloaded update could wait for
// days. Once one is on disk, ipc/updater.js asks restartBlocker() every minute
// and restarts silently (`/S --force-run`) the first time the answer is null.
//
// The answer is null only when ALL of these hold:
//   · no meeting is starting, recording, stopping or having its notes written
//   · someone is signed in (never during onboarding: no window to come back to)
//   · no dictation is running (pill, strip or main-window mic)
//   · no command is running: the pill's turn, or ANY AI request in flight
//     (every streamAICommand / streamQuickDot / chatViaAPI call is counted,
//     see track* below and main.js)
//   · no other app holds the mic for a call (Zoom, Teams, Meet)
//   · QuickMind's main window is not in front
//   · the user has not touched keyboard or mouse for IDLE_RESTART_S, or the
//     screen is locked
// Someone in the middle of using it is never restarted. A meeting that runs
// two hours is waited for; the update installs a few minutes after it ends
// and the user walks away.
//
// And at the NEXT START, before any of that: an update that was downloaded
// last session is installed right away (installOnLaunch below). That is the
// Slack / Discord / Chrome behaviour: restarting the computer, or just
// reopening QuickMind, always lands on the new version. Install-on-quit alone
// did not cover it: Windows ends the app at shutdown rather than quitting it,
// so the installer never ran and the next start asked again.
//
// After the restart the app comes back the way it was: a marker in userData
// says whether the main window was showing, and main.js starts quietly (like
// a login launch) when it was not.
//
// Pure decision + a tiny in-flight registry, so the policy is tested directly
// (__tests__/update-restart.test.js).

const fs = require('fs');
const path = require('path');

const IDLE_RESTART_S = 10 * 60;          // no input for this long = away
const ASKED_IDLE_S = 60;                 // a pressed Restart still waits for a quiet minute
const CHECK_EVERY_MS = 60 * 1000;
const STALE_BUSY_MS = 15 * 60 * 1000;    // an AI request "in flight" longer than this was abandoned
const MARKER_FILE = 'idle-restart.json';
const MARKER_FRESH_MS = 10 * 60 * 1000;  // a marker older than this is not ours

// ── In-flight AI requests ───────────────────────────────────────────────────
const _busy = new Map();
let _seq = 0;

/** Mark something as running; call the returned function when it ends. */
function beginBusy(what, now = Date.now()) {
  const id = ++_seq;
  _busy.set(id, { what: String(what || 'work'), at: now });
  return () => { _busy.delete(id); };
}

/** What is running now. An entry older than STALE_BUSY_MS is dropped: a stream
 *  its consumer abandoned without finishing must not block updates forever. */
function busyNow(now = Date.now()) {
  for (const [id, b] of _busy) if (now - b.at > STALE_BUSY_MS) _busy.delete(id);
  return [..._busy.values()].map((b) => b.what);
}

/** An async generator (streamAICommand), counted from first pull to its end,
 *  break, or throw. */
function trackGenerator(what, fn) {
  return async function* tracked(...args) {
    const end = beginBusy(what);
    try { yield* fn.apply(this, args); } finally { end(); }
  };
}

/** A promise-returning function (chatViaAPI), counted until it settles. */
function trackAsync(what, fn) {
  return async function tracked(...args) {
    const end = beginBusy(what);
    try { return await fn.apply(this, args); } finally { end(); }
  };
}

// ── The decision ────────────────────────────────────────────────────────────
/**
 * Why the app may NOT restart right now, or null when it may.
 * @param {{meetingBusy?: boolean, dictating?: boolean, commandTurn?: boolean,
 *          aiInFlight?: string[], mainInFront?: boolean, idleSec?: number,
 *          locked?: boolean, asked?: boolean, signedOut?: boolean, callActive?: boolean}} s
 *   asked — the user pressed Restart and it had to wait for running work:
 *           then a quiet minute. 'now' = the press itself, nothing running: go.
 */
function restartBlocker(s = {}) {
  // Not signed in (onboarding, or no main window): the restarted app would
  // come back with nothing to show. Never.
  if (s.signedOut) return 'QuickMind is not signed in yet';
  if (s.meetingBusy) return 'a meeting is recording or its notes are being written';
  if (s.dictating) return 'dictation is running';
  if (s.commandTurn) return 'a command is running';
  if (Array.isArray(s.aiInFlight) && s.aiInFlight.length) return `${s.aiInFlight[0]} is running`;
  // Another app holds the mic for a call (Zoom, Teams, a Meet tab): the user
  // is on a call even if not touching the keyboard, and not recording it.
  if (s.callActive) return 'a call is in progress';
  // The user pressed Restart: being in front is the point. It waits for the
  // work above, and then for one quiet minute, so a Restart pressed during a
  // two-hour meeting does not fire while they are reading its notes.
  // `asked: 'now'` is the click itself, with nothing running: go. The click
  // is input, so the quiet minute below would refuse every Restart press.
  if (s.asked === 'now') return null;
  if (s.asked) {
    const idle = Number(s.idleSec);
    return s.locked || (Number.isFinite(idle) && idle >= ASKED_IDLE_S) ? null : 'the user is active';
  }
  if (s.locked) return null;   // a locked screen is nobody watching
  if (s.mainInFront) return 'QuickMind is in front';
  const idle = Number(s.idleSec);
  if (!Number.isFinite(idle) || idle < IDLE_RESTART_S) return 'the user is active';
  return null;
}

// ── The marker that lets the restarted app come back as it was ──────────────
function writeMarker(userDataDir, { mainVisible }, now = Date.now()) {
  try {
    fs.writeFileSync(path.join(userDataDir, MARKER_FILE), JSON.stringify({ at: now, mainVisible: !!mainVisible }));
    return true;
  } catch { return false; }
}

/** Read and delete the marker. Returns { mainVisible } for a fresh one, else null. */
function consumeMarker(userDataDir, now = Date.now()) {
  const file = path.join(userDataDir, MARKER_FILE);
  let m = null;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  try { fs.unlinkSync(file); } catch { /* best effort */ }
  if (!m || typeof m !== 'object' || !Number.isFinite(m.at) || now - m.at > MARKER_FRESH_MS || now < m.at) return null;
  return { mainVisible: m.mainVisible === true };
}

// ── An update waiting from last session: install it at this start ──────────
// update-pending.json = { version, attempts }, written when a download lands.
// At start, a pending version newer than the running one is installed as soon
// as electron-updater re-finds it in its cache (no download: the file is on
// disk). Two failed attempts for one version stop it trying at start, so a
// broken installer cannot restart the app in a loop; the idle restart and
// Restart now still apply.
const PENDING_FILE = 'update-pending.json';
const LAUNCH_ATTEMPTS = 2;

/** -1 / 0 / 1 for dotted numeric versions ("1.0.1017" vs "1.0.1018"). */
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function readPending(userDataDir) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(userDataDir, PENDING_FILE), 'utf8'));
    if (p && typeof p.version === 'string' && p.version) return { version: p.version, attempts: Number(p.attempts) || 0 };
  } catch { /* none, or unreadable: nothing pending */ }
  return null;
}

/** Note a downloaded version. A new version starts at 0 attempts. */
function writePending(userDataDir, version, attempts) {
  try {
    const prev = readPending(userDataDir);
    const n = Number.isFinite(attempts) ? attempts : (prev && prev.version === version ? prev.attempts : 0);
    fs.writeFileSync(path.join(userDataDir, PENDING_FILE), JSON.stringify({ version, attempts: n }));
    return true;
  } catch { return false; }
}

function clearPending(userDataDir) {
  try { fs.unlinkSync(path.join(userDataDir, PENDING_FILE)); } catch { /* already gone */ }
}

/**
 * At start: which waiting version to install now, or null. A pending version
 * that is not newer than the running app was installed (the note is stale and
 * is removed); one that has failed LAUNCH_ATTEMPTS times is left to the idle
 * restart.
 */
function installOnLaunch(userDataDir, currentVersion) {
  const p = readPending(userDataDir);
  if (!p) return null;
  if (compareVersions(p.version, currentVersion) <= 0) { clearPending(userDataDir); return null; }
  if (p.attempts >= LAUNCH_ATTEMPTS) return null;
  return p;
}

module.exports = {
  IDLE_RESTART_S, ASKED_IDLE_S, CHECK_EVERY_MS, STALE_BUSY_MS, MARKER_FILE, MARKER_FRESH_MS,
  PENDING_FILE, LAUNCH_ATTEMPTS,
  beginBusy, busyNow, trackGenerator, trackAsync,
  restartBlocker, writeMarker, consumeMarker,
  compareVersions, readPending, writePending, clearPending, installOnLaunch,
};
