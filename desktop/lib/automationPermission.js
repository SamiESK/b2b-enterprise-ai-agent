'use strict';


const TARGETS = {
  systemEvents: { bundleId: 'com.apple.systemevents',      label: 'System Events (paste & app detection)' },
  chrome:       { bundleId: 'com.google.Chrome',           label: 'Google Chrome' },
  safari:       { bundleId: 'com.apple.Safari',            label: 'Safari' },
  arc:          { bundleId: 'company.thebrowser.Browser',  label: 'Arc' },
  edge:         { bundleId: 'com.microsoft.edgemac',       label: 'Microsoft Edge' },
  brave:        { bundleId: 'com.brave.Browser',           label: 'Brave' },
  messages:     { bundleId: 'com.apple.MobileSMS',         label: 'Messages', launchToAsk: true },
  contacts:     { bundleId: 'com.apple.AddressBook',       label: 'Contacts', launchToAsk: true },
};

const typeApplicationBundleID = 0x62756E64;
const typeWildCard            = 0x2A2A2A2A;

let _koffi, _loaded = false;
let _AECreateDesc, _AEDisposeDesc, _AEDeterminePermission;

function _init() {
  if (_loaded) return !!_AEDeterminePermission;
  _loaded = true;
  if (process.platform !== 'darwin') return false;
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    const cs = _koffi.load('/System/Library/Frameworks/CoreServices.framework/CoreServices');
    _AECreateDesc = cs.func('AECreateDesc', 'int16', ['uint32', 'void *', 'int64', 'void *']);
    _AEDisposeDesc = cs.func('AEDisposeDesc', 'int16', ['void *']);
    _AEDeterminePermission = cs.func('AEDeterminePermissionToAutomateTarget', 'int32',
      ['void *', 'uint32', 'uint32', 'bool']);
    return true;
  } catch (e) {
    console.warn('[automation] AE FFI unavailable:', e.message);
    _AEDeterminePermission = null;
    return false;
  }
}

function check(bundleId) {
  if (process.platform !== 'darwin') return 'granted';
  if (!_init()) return 'unknown';
  try {
    const buf = Buffer.from(bundleId, 'utf8');
    const desc = Buffer.alloc(16);
    const err = _AECreateDesc(typeApplicationBundleID, buf, buf.length, desc);
    if (err !== 0) return 'unknown';
    try {
      const st = _AEDeterminePermission(desc, typeWildCard, typeWildCard, false);
      if (st === 0)     return 'granted';
      if (st === -1743) return 'denied';
      if (st === -1744) return 'not-determined';
      if (st === -600)  return 'not-running';
      console.warn(`[automation] determine(${bundleId}) unexpected OSStatus ${st}`);
      return 'unknown';
    } finally {
      try { _AEDisposeDesc(desc); } catch {}
    }
  } catch (e) {
    console.warn('[automation] check failed:', e.message);
    return 'unknown';
  }
}

async function _checkSystemEventsEnsureRunning() {
  const bid = TARGETS.systemEvents.bundleId;
  let st = check(bid);
  if (st !== 'not-running') return st;
  const { execFile } = require('child_process');
  try { execFile('open', ['-g', '-j', '-a', 'System Events'], { timeout: 5000 }, () => {}); } catch {}
  for (const delay of [400, 800, 1200]) {
    await new Promise(r => setTimeout(r, delay));
    st = check(bid);
    if (st !== 'not-running') return st;
  }
  return st;
}

async function statusMap() {
  const out = {};
  for (const [key, t] of Object.entries(TARGETS)) {
    out[key] = key === 'systemEvents' ? await _checkSystemEventsEnsureRunning() : check(t.bundleId);
  }
  return out;
}

function requestPrompt(key) {
  return new Promise((resolve) => {
    const t = TARGETS[key];
    if (!t || process.platform !== 'darwin') return resolve('unknown');
    const script = key === 'systemEvents'
      ? 'tell application "System Events" to get name of first application process'
      : `tell application id "${t.bundleId}" to count windows`;
    const { execFile } = require('child_process');
    let settled = false;
    const finish = () => { if (!settled) { settled = true; clearInterval(poll); resolve(check(t.bundleId)); } };
    execFile('osascript', ['-e', script], { timeout: 60000 }, () => finish());
    const poll = setInterval(() => {
      const st = check(t.bundleId);
      if (st === 'granted' || st === 'denied') finish();
    }, 1000);
    setTimeout(finish, 62000);
  });
}

const APP_NAME_KEYS = {
  'Google Chrome': 'chrome', 'Safari': 'safari', 'Arc': 'arc',
  'Microsoft Edge': 'edge', 'Brave Browser': 'brave', 'Chromium': 'chrome',
};

async function ensureConsentInteractive(appName, waitMs = 20000) {
  if (process.platform !== 'darwin') return 'granted';
  const key = APP_NAME_KEYS[appName];
  if (!key) return 'unknown';
  let st = check(TARGETS[key].bundleId);
  if (st === 'not-determined') {
    console.log(`[automation] ${appName}: consent not asked yet — summoning the native Allow dialog`);
    st = await Promise.race([
      requestPrompt(key),
      new Promise(r => setTimeout(() => r(check(TARGETS[key].bundleId)), waitMs)),
    ]);
  }
  if (st === 'denied') {
    try { require('./permissionGuard').explain('automation'); } catch {}
  }
  return st;
}

function isBrowserScriptable(appName) {
  if (process.platform !== 'darwin') return true;
  const key = APP_NAME_KEYS[appName];
  if (!key) return true;
  const st = check(TARGETS[key].bundleId);
  return !(st === 'denied' || st === 'not-determined');
}

module.exports = { TARGETS, APP_NAME_KEYS, check, statusMap, requestPrompt, ensureConsentInteractive, isBrowserScriptable };
