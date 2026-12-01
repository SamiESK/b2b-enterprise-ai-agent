'use strict';

/**
 * captureTarget.js — which window to read when QuickMind itself is in front.
 *
 * Typing into the strip or the overlay makes a QuickMind window the foreground
 * one, so the Windows capture retargets to the app the user was in. That app
 * is recorded in state.lastFocusedApp, but only when the strip is opened by a
 * hotkey or the pill (focusTracker.captureLastFocusedApp). Click into a strip
 * that is already open and nothing was recorded: the capture read "no text" on
 * every turn while the focus tracker had the right window at the top of
 * recentApps the whole time (field report: a job-application form in Chrome).
 * The macOS path already falls back to recentApps; this gives Windows the same.
 *
 * Pure, so it is unit-tested (server/__tests__/screen-task-followups.test.js).
 */
function pickRetargetHwnd({ lastFocusedApp, recentApps, isOwn = () => false } = {}) {
  const usable = (h) => !!h && String(h) !== '0' && !isOwn(h);
  const last = lastFocusedApp && lastFocusedApp.platform === 'win32' ? lastFocusedApp.hwnd : null;
  if (usable(last)) return String(last);
  // recentApps is the focus tracker's list of real foreground apps, newest
  // first; QuickMind's own windows never enter it (focusTracker filters them).
  for (const a of Array.isArray(recentApps) ? recentApps : []) {
    if (a && usable(a.hwnd)) return String(a.hwnd);
  }
  return 0;
}

module.exports = { pickRetargetHwnd };
