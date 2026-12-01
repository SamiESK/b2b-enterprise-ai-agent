'use strict';

/**
 * quickDotReopen.js — when a macOS "reopen" (the app's 'activate') belongs to
 * QuickDot rather than to someone asking for the main window.
 *
 * Clicking QuickDot activates QuickMind, and macOS can report that as
 * applicationShouldHandleReopen — the Dock-click event main.js answers by
 * restoring the main window. While the dot is on screen that is the user on the
 * dot, so the restore is skipped.
 *
 * 2026-10-28: "I hit the x button for the quick dot menu. It brings up the
 * overlay." The × closes the dot 220 ms after the click (a fade), and app
 * activation is asynchronous: a reopen landing after the close found no dot,
 * and the minimized main window came back. So the dot keeps the reopen for a
 * moment after it closes, too.
 *
 * Pure: main.js passes the dot's state and the clock.
 */

const QUICKDOT_REOPEN_GRACE_MS = 1500;

function quickDotOwnsReopen({ dotVisible = false, dotClosedAt = 0, now = Date.now() } = {}) {
  if (dotVisible) return true;
  if (!Number.isFinite(dotClosedAt) || dotClosedAt <= 0) return false;
  const since = now - dotClosedAt;
  return since >= 0 && since < QUICKDOT_REOPEN_GRACE_MS;
}

module.exports = { QUICKDOT_REOPEN_GRACE_MS, quickDotOwnsReopen };
