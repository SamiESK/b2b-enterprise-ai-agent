'use strict';

/**
 * automationPermission.js — macOS Automation (Apple Events) permission, the
 * one behind "QuickMind wants access to control Google Chrome / System Events".
 *
 * Why this exists: unlike mic/screen/accessibility, this TCC grant is
 * PER-TARGET-APP, and macOS asks exactly ONCE per target. If the user clicks
 * "Don't Allow", the dialog never returns — every later AppleScript at that
 * app silently fails (-1743) and paste/tab-context just stop working with no
 * visible way back. This module gives the permissions UI what the OS won't:
 *
 *   check(bundleId)   → 'granted' | 'denied' | 'not-determined' |
 *                       'not-running' | 'unknown'   (NEVER prompts)
 *   statusMap()       → { systemEvents: st, chrome: st, ... } for the targets
 *                       QuickMind actually automates
 *   requestPrompt(key)→ fire the real one-time consent (benign AppleScript);
 *                       resolves with the post-answer status
 *
 * The no-prompt check is AEDeterminePermissionToAutomateTarget (CoreServices)
 * via koffi — same FFI pattern as macMic.js. Every call is wrapped; any
 * failure returns 'unknown' and callers must fail open (never block a feature
 * on a guess — see permissionGuard's philosophy).
 *
 * Targets: System Events is the workhorse (paste keystroke, frontmost-app
 * detection, activation fallback) and is a faceless daemon — safe to prompt
 * any time. Browsers are automated for active-tab context ("tell application
 * ... URL of active tab") and paste activation; their consent can only be
 * checked/prompted while they're RUNNING (-600 procNotFound otherwise).
 */

const TARGETS = {
  systemEvents: { bundleId: 'com.apple.systemevents',      label: 'System Events (paste & app detection)' },
  chrome:       { bundleId: 'com.google.Chrome',           label: 'Google Chrome' },
  safari:       { bundleId: 'com.apple.Safari',            label: 'Safari' },
  arc:          { bundleId: 'company.thebrowser.Browser',  label: 'Arc' },
  edge:         { bundleId: 'com.microsoft.edgemac',       label: 'Microsoft Edge' },
  brave:        { bundleId: 'com.brave.Browser',           label: 'Brave' },
  // QuickMind Assistant (ADR 0025): texting someone. Asked the first time the
  // Assistant uses each app, or from Settings › Assistant. launchToAsk: there
  // the user pressed Allow, so starting the app to ask is what they asked for.
  messages:     { bundleId: 'com.apple.MobileSMS',         label: 'Messages', launchToAsk: true },
  contacts:     { bundleId: 'com.apple.AddressBook',       label: 'Contacts', launchToAsk: true },
};

// AE FourCC constants
const typeApplicationBundleID = 0x62756E64; // 'bund'
const typeWildCard            = 0x2A2A2A2A; // '****'

let _koffi, _loaded = false;
let _AECreateDesc, _AEDisposeDesc, _AEDeterminePermission;

function _init() {
  if (_loaded) return !!_AEDeterminePermission;
  _loaded = true;
  if (process.platform !== 'darwin') return false;
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    const cs = _koffi.load('/System/Library/Frameworks/CoreServices.framework/CoreServices');
    // AEDesc is passed as a RAW 16-byte buffer (DescType u32 + pad + ptr on
    // LP64) rather than a koffi struct — buffers round-trip through 'void *'
    // params with zero marshalling ambiguity, and we never need the fields.
    // OSErr AECreateDesc(DescType, const void*, Size, AEDesc*) — Size is long (8B on LP64)
    _AECreateDesc = cs.func('AECreateDesc', 'int16', ['uint32', 'void *', 'int64', 'void *']);
    _AEDisposeDesc = cs.func('AEDisposeDesc', 'int16', ['void *']);
    // OSStatus AEDeterminePermissionToAutomateTarget(const AEAddressDesc*, AEEventClass, AEEventID, Boolean)
    _AEDeterminePermission = cs.func('AEDeterminePermissionToAutomateTarget', 'int32',
      ['void *', 'uint32', 'uint32', 'bool']);
    return true;
  } catch (e) {
    console.warn('[automation] AE FFI unavailable:', e.message);
    _AEDeterminePermission = null;
    return false;
  }
}

/** No-prompt status for one target bundle id. */
function check(bundleId) {
  if (process.platform !== 'darwin') return 'granted';
  if (!_init()) return 'unknown';
  try {
    const buf = Buffer.from(bundleId, 'utf8');
    const desc = Buffer.alloc(16); // AEDesc { DescType; pad; AEDataStorage }
    const err = _AECreateDesc(typeApplicationBundleID, buf, buf.length, desc);
    if (err !== 0) return 'unknown';
    try {
      const st = _AEDeterminePermission(desc, typeWildCard, typeWildCard, false);
      if (st === 0)     return 'granted';
      if (st === -1743) return 'denied';          // errAEEventNotPermitted — user clicked Don't Allow
      if (st === -1744) return 'not-determined';  // errAEEventWouldRequireUserConsent — never asked
      if (st === -600)  return 'not-running';     // procNotFound — target not running (or not installed)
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

/**
 * System Events quits itself after a few idle minutes, and the AE permission
 * API only answers for a RUNNING target — a granted consent reads as
 * 'not-running' (-600) whenever the daemon happens to be idle-quit, which the
 * UI then shows as "Not asked" (the bug: grant clearly ON in System Settings,
 * page says otherwise). Fix: launch it WITHOUT Apple Events (`open -gja` —
 * background, hidden, no consent prompt) and re-check. Faceless daemon, so
 * this is invisible; TCC only gates the events, not the launch.
 */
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

/** Status for every target QuickMind automates, keyed by TARGETS key. */
async function statusMap() {
  const out = {};
  for (const [key, t] of Object.entries(TARGETS)) {
    out[key] = key === 'systemEvents' ? await _checkSystemEventsEnsureRunning() : check(t.bundleId);
  }
  return out;
}

/**
 * Fire the REAL one-time macOS consent for a target by sending it a benign
 * Apple event (System Events: read a process name; browsers: count windows —
 * no side effects either way). Only meaningful when status is 'not-determined';
 * a denied target never re-prompts (that path goes to System Settings instead).
 * Resolves with the fresh post-dialog status. The osascript call BLOCKS while
 * the consent dialog is up, so give it a generous timeout and poll the
 * no-prompt check to resolve as soon as the user answers.
 */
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
    // Resolve early once the grant/denial lands (osascript can outlive the
    // dialog when the target is slow to answer the benign event).
    const poll = setInterval(() => {
      const st = check(t.bundleId);
      if (st === 'granted' || st === 'denied') finish();
    }, 1000);
    setTimeout(finish, 62000);
  });
}

/** App-name → TARGETS key (for callers that have the process name). */
const APP_NAME_KEYS = {
  'Google Chrome': 'chrome', 'Safari': 'safari', 'Arc': 'arc',
  'Microsoft Edge': 'edge', 'Brave Browser': 'brave', 'Chromium': 'chrome',
};

/**
 * Command-time consent gate: make sure QuickMind may control the target
 * browser, summoning the NATIVE macOS Allow/Don't-Allow dialog when the user
 * has never answered it. Called at the top of every command's browser
 * extraction, so the ask happens at the exact moment the user wants the
 * feature — and repeats on every command until answered (macOS keeps the
 * status not-determined until a button is clicked).
 *
 *   granted        → proceed silently (one Allow covers ALL Chrome profiles —
 *                    the consent is per-app, not per Google account)
 *   not-determined → fire the native consent via a benign Apple event and
 *                    WAIT (bounded) for the user's answer, then proceed/fail
 *   denied         → macOS permanently refuses to re-show the dialog; fire
 *                    the once-per-boot explainer pointing at Settings →
 *                    Permissions and fall through
 *
 * waitMs bounds how long a command stalls on an ignored dialog; the dialog
 * itself stays up, and the NEXT command re-checks (instant if answered since).
 */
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
    // The native dialog is gone forever (macOS rule) — point at the recovery path.
    try { require('./permissionGuard').explain('automation'); } catch {}
  }
  return st;
}

/**
 * May QuickMind script this browser RIGHT NOW without waiting on the user?
 * False only when the answer is known to be no ('denied') or not given yet
 * ('not-determined'): an AppleScript sent then is held by macOS until the
 * consent dialog is answered — the command stalled for as long as the script
 * timeout. Anything else (granted, not a known browser, the check failing)
 * keeps the previous behaviour.
 */
function isBrowserScriptable(appName) {
  if (process.platform !== 'darwin') return true;
  const key = APP_NAME_KEYS[appName];
  if (!key) return true;
  const st = check(TARGETS[key].bundleId);
  return !(st === 'denied' || st === 'not-determined');
}

module.exports = { TARGETS, APP_NAME_KEYS, check, statusMap, requestPrompt, ensureConsentInteractive, isBrowserScriptable };
