// ── Synchronous crash breadcrumbs ─────────────────────────────────────────────
// JS error handlers (uncaughtException/unhandledRejection) only catch JavaScript
// throws. A native crash — an access violation inside a native addon (uiohook-napi,
// koffi FFI, the audio/Deepgram pipeline) or a hard process kill — terminates the
// process at the OS level WITHOUT raising a JS exception, so nothing reaches those
// handlers and the async log stream loses its buffered tail on the way down.
//
// crashReporter (Crashpad) is meant to capture native crashes as minidumps, but
// it only surfaces on the NEXT launch, and an aggressive EDR can block the Crashpad
// handler outright. So we ALSO drop a synchronous breadcrumb to the log file right
// before each risky native boundary: appendFileSync flushes to disk before the next
// instruction runs, so even an instant native crash leaves its last step on record.
// When the app dies with no error, the final breadcrumb tells us exactly what died.

const path = require("path");

let _file; // resolved log path (cached), or null in dev / unresolved
function _logFile() {
  if (_file !== undefined) return _file;
  try {
    const { app } = require("electron");
    // Packaged only: in dev the terminal already shows console output, and we
    // don't want to litter a log file next to the source tree.
    _file = app.isPackaged ? path.join(app.getPath("userData"), "quickmind.log") : null;
  } catch {
    _file = null; // electron not ready / unavailable
  }
  return _file;
}

// Synchronous, best-effort append. Never throws.
function syncLog(line) {
  try {
    const f = _logFile();
    const stamped = `[${new Date().toISOString()}] ${line}\n`;
    if (f) require("fs").appendFileSync(f, stamped);
    else if (process.env.QM_BOOTLOG === "1") console.log(line); // dev opt-in
  } catch { /* logging must never break the app */ }
}

// Breadcrumb: a "[boot] <stage>" line flushed synchronously to disk. Place one
// immediately before (and, where useful, after) a native call that might crash.
function breadcrumb(stage) {
  syncLog(`[boot] ${stage}`);
}

// ── Clean-shutdown stamp ──────────────────────────────────────────────────────
// Armed dirty at every boot, flipped clean in the 'quit' handler. A stamp still
// dirty on the next launch means the last session never reached 'quit' — native
// crash, task-kill, or power loss — which no in-process handler can record.
// A dev run gets its OWN stamp. On a Mac the dev data folder (quickmind,
// main.js) and the installed app's (QuickMind) are the same folder, because the
// disk ignores case. They shared this file, so every dev session stopped from
// the editor or with Ctrl+C, which never writes "clean", counted as a crash of
// the INSTALLED app: it read 11 and 14 unclean shutdowns in a row, and the
// backdrop's crash breaker switched the glass off (a solid pill) without any
// installed session having crashed.
function _stampFile() {
  try {
    const { app } = require("electron");
    return path.join(app.getPath("userData"), app.isPackaged ? "session-stamp.json" : "session-stamp-dev.json");
  } catch { return null; }
}

/** Call once at boot: reports how the PREVIOUS session ended, then arms the
 *  stamp for this one. prevClean: true/false, or null on first run.
 *
 *  dirtyStreak: how many CONSECUTIVE sessions have now ended uncleanly, carried
 *  through the stamp file itself. The file is rewritten every boot, so a streak
 *  cannot be reconstructed after the fact — it has to be counted forward, here,
 *  by the one function that both reads the old stamp and writes the new one.
 *  Anything above 1 is a pattern rather than a task-kill/power-loss one-off,
 *  which is what lets a consumer trip a breaker on a *repeatedly* crashing
 *  native feature (see lib/backdrop.js `noteLaunchOutcome`) instead of
 *  disabling it permanently over a single non-event.
 *
 *  Counting: prev dirty → prev.dirtyStreak + 1; prev clean (or first run) → 0.
 *  So the streak reaches 2 on the launch that follows two dirty shutdowns. */
function checkAndArmSessionStamp() {
  const f = _stampFile();
  if (!f) return { prevClean: null, dirtyStreak: 0 };
  const fs = require("fs");
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const prevClean = prev ? prev.clean === true : null;
  const prevStreak = prev && Number.isFinite(prev.dirtyStreak) ? prev.dirtyStreak : 0;
  // Only a KNOWN-dirty previous session extends the streak; an unreadable or
  // absent stamp is "unknown", not "dirty", and must never arm a breaker.
  const dirtyStreak = prevClean === false ? prevStreak + 1 : 0;
  try { fs.writeFileSync(f, JSON.stringify({ clean: false, startedAt: new Date().toISOString(), pid: process.pid, dirtyStreak })); } catch {}
  return prev
    ? { prevClean, prevStartedAt: prev.startedAt, dirtyStreak }
    : { prevClean: null, dirtyStreak: 0 };
}

function markCleanShutdown() {
  const f = _stampFile();
  // dirtyStreak: 0 written explicitly — a clean shutdown ENDS the streak, and
  // the next boot reads this file as its `prev`.
  if (!f) return;
  try { require("fs").writeFileSync(f, JSON.stringify({ clean: true, endedAt: new Date().toISOString(), dirtyStreak: 0 })); } catch {}
}

module.exports = { syncLog, breadcrumb, checkAndArmSessionStamp, markCleanShutdown };
