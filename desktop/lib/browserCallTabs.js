'use strict';


const { execFile } = require('child_process');

const REFRESH_MS = 5000;

const CALL_URLS = [
  { re: /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i,                        name: 'Google Meet' },
  { re: /(?:^|\/\/)(?:[\w-]+\.)?zoom\.us\/(?:wc|j)\/\d+/i,                           name: 'Zoom' },
  { re: /teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet|v2\/\?meetingjoin)/i, name: 'Microsoft Teams' },
];

const TITLE_APPS = ['Google Meet', 'Zoom', 'Microsoft Teams', 'Slack Huddle'];

function callFromUrls(urls) {
  for (const u of Array.isArray(urls) ? urls : []) {
    for (const c of CALL_URLS) if (c.re.test(String(u || ''))) return c.name;
  }
  return null;
}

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

function browsersForMicApps(micApps) {
  const out = [];
  for (const id of Array.isArray(micApps) ? micApps : []) {
    for (const b of MIC_TO_BROWSER) {
      if (b.re.test(String(id || '')) && !out.includes(b.name)) { out.push(b.name); break; }
    }
  }
  return out;
}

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

function _scan(pid) {
  return require('./speakerDrivers/axHost').appHost().scan(pid, {});
}

let _cache = { app: null, at: 0, browser: null };
let _inflight = false;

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
