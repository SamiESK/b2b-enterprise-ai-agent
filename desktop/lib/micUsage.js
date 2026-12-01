'use strict';

/**
 * micUsage.js — "Is a meeting happening right now?" via the microphone.
 *
 * The mic is the reliable signal: if Zoom/Teams/Slack/etc. is actively capturing
 * the microphone, you're in a call — no window-title guessing. Returns a friendly
 * meeting-app name, or null.
 *
 *  - Windows: read the per-app ConsentStore (winMic) → match meeting apps by name.
 *  - macOS 14+: per-process CoreAudio API (macMic.getActiveMicApps) names the apps
 *    capturing input — same authority as Windows (match by bundle id).
 *  - macOS < 14: CoreAudio only says "input is in use" (not by whom), so pair that
 *    with "a meeting app is open" from recentApps.
 */

// Matched against a Windows ConsentStore key OR a macOS BUNDLE ID, so the
// patterns have to cover both spellings of the same app. The macOS bundle ids
// are the non-obvious half — several do not contain the product name at all:
//   us.zoom.xos · com.microsoft.teams / .teams2 · com.tinyspeck.slackmacgap
//   Cisco-Systems.Spark (Webex!) · com.hnc.Discord · com.google.Chrome
const MEETING_MIC = [
  { re: /zoom/i,                     name: 'Zoom' },
  { re: /teams|ms-teams/i,           name: 'Microsoft Teams' },
  { re: /slack/i,                    name: 'Slack Huddle' },
  // `Cisco-Systems.Spark` is Webex's real bundle id — the old /webex/ alone
  // could never match it, so a Webex call was invisible to this detector on
  // macOS however well the CoreAudio side worked.
  { re: /webex|cisco-systems\.spark/i, name: 'Webex' },
  { re: /discord/i,                  name: 'Discord' },
];
// NO BROWSERS HERE, ON PURPOSE. A browser-hosted call (Google Meet, Teams web,
// Zoom web) reports the mic under the browser's own process — on macOS that is
// `com.apple.WebKit.GPU` for Safari and `com.google.Chrome.helper` for Chrome —
// and a browser holding the microphone is not evidence of a meeting. It is
// equally a voice memo, a language app, or a speech-to-text field. Adding
// /webkit|chrome/ here would make every one of those a "Meeting detected in
// Safari — record it?" prompt, which is exactly the false positive this
// detector's design rejects for Zoom and Slack ("open" is not "in a call").
//
// Browser calls are caught by the WINDOW TITLE instead, which carries a signal
// the mic cannot: a live Google Meet title contains a 3-4-3 meeting code, a
// Teams call window says "Meeting", a Zoom web call says "Zoom Meeting". See
// meetingCapture.detectMeetingApp — the poller ORs the two detectors, so the
// title path stands alone and needs no help from this one.
// Our own process must never count as "a meeting" (dictation/our own capture).
const SELF = require('./ownApp').anyRe();   // a company's app's name too (ADR 0037)

function getMicMeetingApp(state) {
  try {
    if (process.platform === 'win32') {
      const { getActiveMicApps } = require('./winMic');
      for (const appKey of getActiveMicApps()) {
        if (SELF.test(appKey)) continue;
        for (const m of MEETING_MIC) if (m.re.test(appKey)) return m.name;
      }
      return null;
    }
    if (process.platform === 'darwin') {
      const { getActiveMicApps, isInputInUse } = require('./macMic');

      // macOS 14+: authoritative per-process attribution by bundle id
      // (e.g. "us.zoom.xos" matches /zoom/). null = pre-Sonoma → fall back.
      const apps = getActiveMicApps();
      if (apps !== null) {
        for (const bundleId of apps) {
          if (SELF.test(bundleId)) continue;
          for (const m of MEETING_MIC) if (m.re.test(bundleId)) return m.name;
        }
        return null;
      }

      // macOS < 14 fallback: device says input is in use (not by whom), so
      // require a known meeting app to also be open in recentApps.
      if (!isInputInUse()) return null;
      for (const a of (state && state.recentApps) || []) {
        const hay = ((a.displayName || a.name || '') + ' ' + (a.appName || '') + ' ' + (a.exePath || '')).toLowerCase();
        if (SELF.test(hay)) continue;
        for (const m of MEETING_MIC) if (m.re.test(hay)) return m.name;
      }
      return null;
    }
  } catch { /* any native failure → fall back to the title heuristic */ }
  return null;
}

// A browser process holding the microphone. Weak on its own (a voice memo,
// a dictation field) — which is why browsers are NOT in MEETING_MIC — but as
// the second half of "a browser window carries a live meeting title AND a
// browser holds the mic" it is exactly the evidence the title lacks.
//   Windows ConsentStore keys are exe paths with '#' separators
//   ("C:#Program Files#Google#Chrome#Application#chrome.exe"); macOS bundle
//   ids are the helper processes that actually capture: com.google.Chrome.helper,
//   com.microsoft.edgemac.helper, com.brave.Browser.helper, com.apple.WebKit.GPU
//   (Safari), org.mozilla.firefox.
const BROWSER_MIC = /chrome|chromium|msedge|edgemac|brave|vivaldi|opera|webkit|safari|firefox/i;

function isBrowserMicActive(state) {
  try {
    if (process.platform === 'win32') {
      const { getActiveMicApps } = require('./winMic');
      return getActiveMicApps().some((k) => !SELF.test(k) && BROWSER_MIC.test(k));
    }
    if (process.platform === 'darwin') {
      const { getActiveMicApps, isInputInUse } = require('./macMic');
      const apps = getActiveMicApps();
      if (apps !== null) return apps.some((b) => !SELF.test(b) && BROWSER_MIC.test(b));
      // Pre-Sonoma: the device says input is in use, not by whom. The caller
      // already has a live meeting title from a browser window, so "some app
      // is capturing" is the best corroboration this OS can give.
      return !!isInputInUse();
    }
  } catch { /* native failure → no evidence */ }
  return false;
}

/**
 * THE meeting detector — the one rule the prompt poller and the auto-stop
 * watcher share. The MICROPHONE IS THE GATE: a meeting app that is merely
 * open, or a window whose title looks like a call, never prompts on its own.
 *
 *   1. A known meeting app (Zoom/Teams/Slack/Webex/Discord) is capturing the
 *      mic → that app. This is what catches a Zoom Phone call too: no "Zoom
 *      Meeting" window ever appears, but Zoom holds the mic.
 *   2. Otherwise a window title says a call is on (meetingCapture's
 *      detectMeetingApp — the meeting code, "Zoom Meeting", "huddle"…) AND a
 *      browser holds the mic → that app. Browser-hosted calls (Meet, web
 *      Zoom/Teams) report the mic under the browser's own process, so the
 *      title is what names the app and the mic is what proves the call.
 *   3. Otherwise null. A Meet tab sitting in the lobby with the mic off, a
 *      Zoom window left open after a call, a Teams calendar tab: no prompt.
 *
 * `deps` is for tests (the three inputs are native reads).
 */
function detectActiveMeeting(state, deps = {}) {
  const micApp = deps.micApp !== undefined ? deps.micApp : getMicMeetingApp(state);
  if (micApp) return micApp;
  const titleApp = deps.titleApp !== undefined ? deps.titleApp : require('./meetingCapture').detectMeetingApp(state);
  const browserMic = deps.browserMic !== undefined ? deps.browserMic : isBrowserMicActive(state);
  if (!browserMic) return null;
  if (titleApp) return titleApp;
  // A browser holds the mic but no window title says why. Safari with a
  // profile titles its window with the PROFILE's name, so a live Meet call
  // there never matched a title. Ask the mic-holding browser for its tab URLs
  // (lib/browserCallTabs.js): a call URL is the second witness the title was.
  const urlApp = deps.urlApp !== undefined ? deps.urlApp : require('./browserCallTabs').current(_browserMicApps());
  return urlApp || null;
}

/** macOS bundle ids of the browser processes holding the mic now ([] elsewhere,
 *  or before macOS 14, where CoreAudio cannot say who). */
function _browserMicApps() {
  try {
    if (process.platform !== 'darwin') return [];
    const apps = require('./macMic').getActiveMicApps();
    return (apps || []).filter((b) => !SELF.test(b) && BROWSER_MIC.test(b));
  } catch { return []; }
}

module.exports = { getMicMeetingApp, isBrowserMicActive, detectActiveMeeting, BROWSER_MIC };
