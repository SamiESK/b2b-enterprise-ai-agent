'use strict';

/**
 * browserCallTabs.js — which call is the browser that holds the mic in?
 *
 * A Google Meet call in Safari was never offered for recording, and when it
 * was recorded by hand it got no names. The detector reads WINDOW TITLES, and
 * Meet's title carries the meeting code ("Meet - abc-defg-hij") — but Safari
 * with a profile titled the window "Ahmad Al-Essawy US", the profile's name,
 * so no title ever matched. Meanwhile the strongest evidence was right there:
 * Safari (com.apple.WebKit.GPU) was holding the microphone.
 *
 * So when a browser holds the mic and no title says why, look at THAT browser:
 * its windows' titles, the address of the page each shows, and the titles in
 * each tab strip. A live call has one of them: meet.google.com/abc-defg-hij
 * (the code only exists in a call, never on the Meet home page), app.zoom.us/
 * wc/…, teams.microsoft.com/l/meetup-join/…, or a tab named after the call.
 * Mic + call = a meeting; either alone is not (a Meet tab left open, a
 * dictation field).
 *
 * ── THROUGH ACCESSIBILITY, NOT APPLESCRIPT ─────────────────────────────────
 * It used to ask the browser for every tab's URL in AppleScript, which needs
 * Automation for that browser — a macOS prompt naming the browser, mid-call.
 * The Accessibility API QuickMind already holds shows the same evidence for
 * every browser alike (speakerDrivers/axCore.js scanBrowser, on the walker
 * thread): a background tab's address is not visible that way, but its title
 * in the tab strip is, and a call names itself there. No new permission, no
 * prompt (ADR 0012 addendum, 2026-10-29).
 *
 * The poller is synchronous and runs every 3 s; the scan is not. So current()
 * answers from a cache at once and refreshes it in the background, at most
 * every REFRESH_MS.
 */

const { execFile } = require('child_process');

const REFRESH_MS = 5000;

// A call's own URL, not the product's home page.
const CALL_URLS = [
  { re: /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i,                        name: 'Google Meet' },
  { re: /(?:^|\/\/)(?:[\w-]+\.)?zoom\.us\/(?:wc|j)\/\d+/i,                           name: 'Zoom' },
  { re: /teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet|v2\/\?meetingjoin)/i, name: 'Microsoft Teams' },
];

// The apps whose in-call TITLE names a call (meetingCapture.js IN_CALL_TITLE).
const TITLE_APPS = ['Google Meet', 'Zoom', 'Microsoft Teams', 'Slack Huddle'];

/** The call a list of tab URLs shows, or null. Pure. */
function callFromUrls(urls) {
  for (const u of Array.isArray(urls) ? urls : []) {
    for (const c of CALL_URLS) if (c.re.test(String(u || ''))) return c.name;
  }
  return null;
}

/**
 * The call a browser's windows show, or null. Pure. `windows` is
 * axCore.scanBrowser's answer: [{ title, urls: [], tabs: [] }]. A page's
 * address first (the strongest evidence), then a window or tab title by the
 * same in-call rule the title detector uses.
 */
function callFromWindows(windows) {
  const list = Array.isArray(windows) ? windows.filter((w) => w && typeof w === 'object') : [];
  for (const w of list) {
    const app = callFromUrls(w.urls);
    if (app) return app;
  }
  const { isInCallTitle } = require('./meetingCapture');
  for (const w of list) {
    const titles = [w.title, ...(Array.isArray(w.tabs) ? w.tabs : [])];
    for (const t of titles) {
      for (const app of TITLE_APPS) if (t && isInCallTitle(app, String(t))) return app;
    }
  }
  return null;
}

// The process that holds the mic → the browser to look at. macOS reports the
// helper that captures, not the browser: Safari's is com.apple.WebKit.GPU.
// `name` is the browser's process name (pgrep -x).
const MIC_TO_BROWSER = [
  { re: /webkit|safari/i,                 name: 'Safari' },
  { re: /com\.google\.chrome/i,           name: 'Google Chrome' },
  { re: /edgemac|msedge/i,                name: 'Microsoft Edge' },
  { re: /brave/i,                         name: 'Brave Browser' },
  { re: /company\.thebrowser|\barc\b/i,   name: 'Arc' },
  { re: /vivaldi/i,                       name: 'Vivaldi' },
  { re: /opera/i,                         name: 'Opera' },
  { re: /chromium/i,                      name: 'Chromium' },
];

/** Browser names for the mic-holding processes (bundle ids). Pure. */
function browsersForMicApps(micApps) {
  const out = [];
  for (const id of Array.isArray(micApps) ? micApps : []) {
    for (const b of MIC_TO_BROWSER) {
      if (b.re.test(String(id || '')) && !out.includes(b.name)) { out.push(b.name); break; }
    }
  }
  return out;
}

/** The browser's pid, by its exact process name (a name from MIC_TO_BROWSER only). */
function _pidOf(browser, exec) {
  if (!MIC_TO_BROWSER.some((b) => b.name === browser)) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      exec('pgrep', ['-x', browser], { timeout: 1500 }, (err, out) => {
        if (err) return resolve(null);
        const pid = parseInt(String(out || '').split(/\s+/)[0], 10);
        resolve(Number.isInteger(pid) && pid > 0 ? pid : null);
      });
    } catch { resolve(null); }
  });
}

/** What the browser shows, through the walker thread: { windows } or null. */
function _scan(pid) {
  return require('./speakerDrivers/axHost').appHost().scan(pid, {});
}

let _cache = { app: null, at: 0, browser: null };
let _inflight = false;

/**
 * The call the mic-holding browser is in, from the cache; refreshes it in the
 * background when stale. `micApps`: the bundle ids holding the mic now.
 * deps (tests): { force, exec, scan, now }.
 */
function current(micApps, deps = {}) {
  if (process.platform !== 'darwin' && !deps.force) return null;
  const browsers = browsersForMicApps(micApps);
  if (!browsers.length) { _cache = { app: null, at: Date.now(), browser: null }; return null; }
  const now = deps.now ? deps.now() : Date.now();
  if (!_inflight && now - _cache.at >= REFRESH_MS) {
    _inflight = true;
    const exec = deps.exec || execFile;
    const scan = deps.scan || _scan;
    (async () => {
      let found = null, via = null;
      for (const b of browsers) {
        const pid = await _pidOf(b, exec);
        if (!pid) continue;
        const seen = await scan(pid);
        const app = seen ? callFromWindows(seen.windows) : null;
        if (app) { found = app; via = b; break; }
      }
      if (found !== _cache.app) console.log(`[meeting] browser windows: ${found ? `${found} in ${via}` : `no call in ${browsers.join(', ')}`}`);
      _cache = { app: found, at: Date.now(), browser: via };
    })().catch(() => {}).finally(() => { _inflight = false; });
  }
  return _cache.app;
}

function _reset() { _cache = { app: null, at: 0, browser: null }; _inflight = false; }

module.exports = { current, callFromUrls, callFromWindows, browsersForMicApps, REFRESH_MS, _reset };
