'use strict';

/**
 * screenGrant.js — has Screen & System Audio Recording been switched on since
 * this process started?
 *
 * macOS binds the grant at process start. Drop QuickMind into the list and
 * this process's own check (getMediaAccessStatus('screen')) keeps answering
 * "denied" for the rest of its life — which is why macOS offers "Quit &
 * Reopen", and why the drag helper offers a restart (lib/permissionCoach.js).
 *
 * A NEW process reads the grant fresh, and a child of QuickMind is judged as
 * QuickMind: TCC's responsible-process rule, the same one that makes macOS
 * name QuickMind (not osascript) when our AppleScript asks for Apple Events.
 * So a short-lived osascript can answer the question this process cannot,
 * and setup can move on the moment the toggle flips, then reopen QuickMind
 * once at the very end (docs/adr/0030-asking-for-permissions.md).
 *
 * A separate process for the same reason macWindowProbe.js is one: a wrong
 * bridge call is a non-zero exit, never a crash in the app. Every failure
 * resolves null ("can't tell"), and callers fall back to what they did before.
 */

const { execFile } = require('child_process');

// CGPreflightScreenCaptureAccess (macOS 10.15+) answers without prompting.
// Bound explicitly: older BridgeSupport metadata does not list it.
const SCRIPT = `
ObjC.import('CoreGraphics');
function run() {
  try { ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); } catch (e) {}
  try { return $.CGPreflightScreenCaptureAccess() ? 'granted' : 'denied'; } catch (e) { return 'unknown'; }
}
`;

/** What the probe printed → true / false / null (can't tell). Pure, for tests. */
function parseProbe(out) {
  const s = String(out || '').trim();
  if (s === 'granted') return true;
  if (s === 'denied') return false;
  return null;
}

/** The grant as a new process sees it: true, false, or null when unknown. */
function screenGrantedFresh() {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  return new Promise((resolve) => {
    try {
      execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT], { timeout: 4000 }, (err, stdout) => {
        resolve(err ? null : parseProbe(stdout));
      });
    } catch { resolve(null); }
  });
}

/** This process's own (stale-after-grant) answer. */
function screenGrantedHere() {
  if (process.platform !== 'darwin') return true;
  try { return require('electron').systemPreferences.getMediaAccessStatus('screen') === 'granted'; }
  catch { return false; }
}

/**
 * Switched on, but not yet for this process: only a reopen brings it in.
 * False whenever it cannot tell, so nothing ever restarts on a guess.
 * (`here`/`fresh` are the two checks above, swappable for the tests.)
 */
async function reopenNeeded({ platform = process.platform, here = screenGrantedHere, fresh = screenGrantedFresh } = {}) {
  if (platform !== 'darwin' || here()) return false;
  return (await fresh()) === true;
}

module.exports = { screenGrantedFresh, screenGrantedHere, reopenNeeded, parseProbe };
