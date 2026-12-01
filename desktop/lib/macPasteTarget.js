'use strict';

/**
 * macPasteTarget.js — which app a macOS paste brings to the front, and what to
 * say when it cannot.
 *
 * The strip pastes by activating the app the command came from, then sending
 * Cmd+V. It activated whatever name the paste was labelled with, and on macOS
 * that label is often a WINDOW TITLE: the app tracker names a window by its
 * title (focusTracker: `displayName = windowTitle || macAppName`), and the
 * label falls back to it whenever no app was recorded at command time. In
 * Messages the title is the conversation, so the paste ran
 * `tell application "Lovti Ayoosha 🥰" to activate` — an app that does not
 * exist (-1728) — and then blamed Accessibility for it.
 *
 * Pure: the caller hands in the tracker's recent apps and the last app
 * recorded at a hotkey (state.recentApps, state.lastFocusedApp).
 */

const OWN = require('./ownApp').exactRe();   // a company's app's name too (ADR 0037)

function _appOf(entry) {
  const name = entry && String(entry.appName || entry.name || '').trim();
  return name && !OWN.test(name) ? name : '';
}

/**
 * The app to activate for a paste labelled `label` (an app name, or a window
 * title): the tracked app that owns that window, else the app recorded at the
 * hotkey, else the most recent app the user was in. '' when there is none —
 * the caller then pastes into whatever is frontmost. Never a window title,
 * never QuickMind.
 */
function appToActivate(label, { recentApps, lastFocusedApp } = {}) {
  const l = String(label || '').trim();
  const apps = Array.isArray(recentApps) ? recentApps.filter(Boolean) : [];
  if (l) {
    const owner = apps.find((a) => a.displayName === l || a.name === l || a.appName === l);
    const app = _appOf(owner);
    if (app) return app;
  }
  const last = lastFocusedApp && typeof lastFocusedApp.app === 'string' ? lastFocusedApp.app.trim() : '';
  if (last && !OWN.test(last)) return last;
  for (const a of apps) {
    const app = _appOf(a);
    if (app) return app;
  }
  return '';
}

/**
 * Why a macOS paste failed, as one sentence for the "Couldn't type into …"
 * notification (which adds that the text is on the clipboard). By the real
 * cause: the per-app Automation consent, Accessibility, or an app that could
 * not be brought to the front.
 */
function pasteFailureReason(errText) {
  const s = String(errText || '');
  if (/-1743\b|not authori[sz]ed to send apple ?events/i.test(s)) {
    return 'macOS blocked app control — enable it in Settings → Permissions (Automation).';
  }
  if (/-1719\b|-25211\b|assistive access/i.test(s)) {
    return 'The paste keystroke was blocked (check Accessibility permission).';
  }
  if (/-1728\b|-10814\b|-600\b|can.t get application|isn.t running/i.test(s)) {
    return 'QuickMind couldn\'t bring that app to the front.';
  }
  return 'The paste didn\'t go through.';
}

module.exports = { appToActivate, pasteFailureReason };
