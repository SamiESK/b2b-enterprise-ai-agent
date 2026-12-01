'use strict';

/**
 * targets.js — WHICH window or process a speaker driver reads, per meeting
 * app and platform. The one table both platforms select from.
 *
 * ── WHY ONE TABLE ───────────────────────────────────────────────────────────
 * Zoom's meeting UI, Teams (new Teams is WebView2, classic Teams is Electron),
 * Slack (Electron) and a browser showing Google Meet all render the call in
 * embedded Chromium. Chromium exposes the same accessibility tree everywhere:
 * UI Automation with IAccessible2 `class` attributes on Windows, the AX API
 * with AXDOMClassList on macOS. So the WALK is one piece of code per platform
 * (nativeWin.js, nativeMac.js) and what differs per app is only
 *
 *   (a) how to find the target — the process image and the in-call window
 *       title on Windows, the process name(s) on macOS — which lives HERE, and
 *   (b) what to look for in the tree — the markers, which live in
 *       lib/speakerMarkers.js under `markersKey`.
 *
 * Google Meet is a browser target on both platforms: the Windows reader walks
 * the browser window through UI Automation, the macOS one through the
 * Accessibility API (nativeMac.js) — no page script, no AppleScript, nothing
 * from the browser but what any accessibility client sees (ADR 0012 addendum,
 * 2026-10-29).
 *
 * ── IN-CALL TITLES ARE NOT DEFINED HERE ─────────────────────────────────────
 * `title` reuses meetingCapture.js's isInCallTitle — the SAME predicate that
 * decides a meeting started and that it is still going. A third copy would be
 * the drift that once made those two disagree. meetingCapture.js has no
 * top-level requires, so importing it here pulls in nothing else.
 *
 * ── A BROWSER TARGET IS THE WINDOW WITH THE MEETING CODE ────────────────────
 * For Meet the target is a browser WINDOW whose title carries the 3-4-3
 * meeting code (`Meet - abc-defg-hij`). A window's title is its active tab's
 * title, so this also guarantees the Meet tab is the one the browser exposes in
 * the accessibility tree (background tabs are not). On the Mac a window also
 * counts when the page it shows is at the call's address (`url`): Safari with
 * a profile titles its window with the profile's name. Firefox is excluded on
 * purpose: its accessibility tree is Gecko's, and neither the class
 * attributes nor the tree shape match. Safari is in on the Mac: WebKit exposes
 * the page, and its classes (AXDOMClassList), without being asked.
 */

const { isInCallTitle, MEET_URL } = require('../meetingCapture');

// Chromium-family browser images on Windows (basename, case-insensitive).
const BROWSER_EXE = /^(chrome|msedge|brave|vivaldi|opera|chromium)\.exe$/i;

// Browser process names on macOS, for `pgrep -x`: Chrome first (most calls),
// then the rest of the Chromium family, then Safari. Every one running is
// looked at; the order only breaks ties.
const BROWSER_PROCESSES_MAC = Object.freeze(['Google Chrome', 'Microsoft Edge', 'Safari', 'Brave Browser', 'Arc', 'Chromium', 'Vivaldi', 'Opera']);

const inCall = (app) => (t) => isInCallTitle(app, t);

/**
 * One entry per (app, platform) driver. Fields:
 *   app          the string detectMeetingApp() returns
 *   platform     'win32' | 'darwin'
 *   source       the sample/log source tag
 *   driver       'nativeWin' | 'nativeMac'
 *   markersKey   top-level key in speakerMarkers.js DEFAULT_MARKERS
 *   exe          (win) RegExp over the process image BASENAME
 *   title        (win/mac) in-call window title predicate (lower-cased title)
 *   url          (mac, browser) the call's page address predicate
 *   processNames (mac) exact process names for `pgrep -x`: an app's first hit
 *                wins; a browser target looks at every one running
 *   browser      the target is a browser window: a big, lazily built tree —
 *                the drivers tighten their walk bounds, and on the Mac only a
 *                window showing the call is ever read
 */
const TARGETS = Object.freeze({
  zoom_win: Object.freeze({
    app: 'Zoom', platform: 'win32', source: 'zoom_win', driver: 'nativeWin', markersKey: 'zoom',
    exe: /^zoom\.exe$/i, title: inCall('Zoom'), browser: false,
  }),
  zoom_mac: Object.freeze({
    app: 'Zoom', platform: 'darwin', source: 'zoom_mac', driver: 'nativeMac', markersKey: 'zoom',
    processNames: Object.freeze(['zoom.us']), title: inCall('Zoom'),
  }),
  teams_win: Object.freeze({
    app: 'Microsoft Teams', platform: 'win32', source: 'teams_win', driver: 'nativeWin', markersKey: 'teams',
    // ms-teams.exe is new Teams (WebView2); Teams.exe is classic (Electron).
    exe: /^(ms-teams|teams)\.exe$/i, title: inCall('Microsoft Teams'), browser: false,
  }),
  teams_mac: Object.freeze({
    app: 'Microsoft Teams', platform: 'darwin', source: 'teams_mac', driver: 'nativeMac', markersKey: 'teams',
    // 'MSTeams' is the new Teams executable, 'Microsoft Teams' the classic one.
    processNames: Object.freeze(['MSTeams', 'Microsoft Teams']), title: inCall('Microsoft Teams'),
  }),
  slack_win: Object.freeze({
    app: 'Slack Huddle', platform: 'win32', source: 'slack_win', driver: 'nativeWin', markersKey: 'slack',
    exe: /^slack\.exe$/i, title: inCall('Slack Huddle'), browser: false,
  }),
  slack_mac: Object.freeze({
    app: 'Slack Huddle', platform: 'darwin', source: 'slack_mac', driver: 'nativeMac', markersKey: 'slack',
    processNames: Object.freeze(['Slack']), title: inCall('Slack Huddle'),
  }),
  meet_win: Object.freeze({
    app: 'Google Meet', platform: 'win32', source: 'meet_win', driver: 'nativeWin', markersKey: 'meet',
    exe: BROWSER_EXE, title: inCall('Google Meet'), browser: true,
  }),
  meet_mac: Object.freeze({
    app: 'Google Meet', platform: 'darwin', source: 'meet_mac', driver: 'nativeMac', markersKey: 'meet',
    processNames: BROWSER_PROCESSES_MAC, title: inCall('Google Meet'),
    url: (u) => MEET_URL.test(String(u || '')), browser: true,
  }),
});

const SOURCES = Object.freeze(Object.fromEntries(Object.keys(TARGETS).map((k) => [k, TARGETS[k].source])));

/** The target for (app, platform), or null when the combination has no driver. */
function targetFor(app, platform = process.platform) {
  const a = String(app || '').trim().toLowerCase();
  if (!a) return null;
  for (const key of Object.keys(TARGETS)) {
    const t = TARGETS[key];
    if (t.platform === platform && t.app.toLowerCase() === a) return t;
  }
  return null;
}

/** The markers sub-tree a target reads: markers[markersKey][win|mac], or {}. */
function markersFor(target, markers) {
  if (!target || !markers || typeof markers !== 'object') return {};
  const app = markers[target.markersKey];
  if (!app || typeof app !== 'object') return {};
  const plat = target.platform === 'win32' ? 'win' : 'mac';
  const cfg = app[plat];
  return cfg && typeof cfg === 'object' ? cfg : {};
}

/** Basename of a Windows or POSIX path ('' for nothing). */
function exeBasename(exePath) {
  const parts = String(exePath || '').split(/[\\/]/);
  return parts.length ? parts[parts.length - 1] : '';
}

/** Does this process image belong to the target? (Windows targets only.) */
function exeMatches(target, exePath) {
  if (!target || !(target.exe instanceof RegExp)) return false;
  return target.exe.test(exeBasename(exePath));
}

/** Does this window title say the target app is in a call? */
function titleMatches(target, title) {
  if (!target || typeof target.title !== 'function') return false;
  try { return !!target.title(String(title || '').toLowerCase()); } catch { return false; }
}

module.exports = { TARGETS, SOURCES, BROWSER_EXE, BROWSER_PROCESSES_MAC, targetFor, markersFor, exeMatches, titleMatches, exeBasename };
