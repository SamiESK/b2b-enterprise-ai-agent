'use strict';

/**
 * axCore.js — the macOS Accessibility walk behind every meeting reader on the
 * Mac (nativeMac.js): Zoom, Teams and Slack, and a browser whose tab is a
 * Google Meet call.
 *
 * It runs in a worker thread of the main process (axHost.js / axWorker.js),
 * never on the main thread itself. A browser's page is thousands of elements,
 * each read a round trip to the browser; walked on the thread every window and
 * the global input hook wait on, it froze the app for the length of every
 * read, once a second, for the whole meeting. The same PROCESS on purpose: the
 * Accessibility permission QuickMind holds is QuickMind's, and a thread of it
 * has it with no doubt.
 *
 * Electron-free: a worker cannot require('electron'), so the fuse's file, the
 * app version and whether this is a packaged build arrive through configure().
 *
 * ── SAME FFI DISCIPLINE AS lib/macSelection.js ─────────────────────────────
 * This is koffi: a wrong signature is a segfault, not an exception. So this
 * module copies macSelection.js's loading, declarations, CFString handling and
 * crash fuse verbatim, and adds only what a tree walk needs, each with its C
 * prototype beside it:
 *
 *   · No pointer is ever a JS number (see macSelection's POINTERS header —
 *     tagged pointers lose their low bits through Number()). Every CF/AX ref
 *     is koffi's opaque `void *`; out-params come back through
 *     koffi.out(koffi.pointer('void *')).
 *   · Every CF ref is TYPE-CHECKED (CFGetTypeID) before it is read as a string
 *     or an array. AXValue is not always a string; calling CFStringGetLength
 *     on a CFNumber is an unrecognized-selector crash.
 *   · Elements taken out of a CFArray are BORROWED (CFArrayGetValueAtIndex
 *     does not retain). Every array a walk copies stays alive until the walk
 *     ends and is released then — so a queued child never outlives its owner.
 *   · Its own fuse marker (mac-ax-speakers.fuse), separate from QuickDot's:
 *     a crash here must not switch off text selection, or the reverse. A
 *     worker that crashes takes the process with it, so the fuse still guards.
 *
 * ── A BROWSER IS READ FROM ITS PAGE, NEVER FROM "WHATEVER IS IN FRONT" ─────
 * An app's meeting window is found by its title, or failing that the app's
 * main window. A browser has no meeting window, only a tab: its window counts
 * when its title carries the meeting code, or when the page it shows (the
 * AXWebArea, whose AXURL is the tab's address) is a call. Never its main
 * window: that is just some page. And the walk starts AT the page, not at the
 * window, so the toolbar and the tab strip cost nothing. A browser exposes only
 * the tab it is showing, so a call in a tab behind another one is not found:
 * the caller says so (nativeMac.js), rather than reading the wrong page.
 *
 * Accessibility permission is required (QuickMind already asks — see
 * lib/permissionGuard.js). Without it AXIsProcessTrusted() is false and every
 * probe returns null: the feature is quietly absent, never broken.
 */

const path = require('path');
const parse = require('./parse');
const { TARGETS, titleMatches } = require('./targets');

const kCFStringEncodingUTF8 = 0x08000100;

// An accessible name or value; nothing here is a document.
const MAX_TEXT_BYTES = 16 * 1024;

// One fuse for the AX walk, whichever app it reads: what trips it is what the
// app hands back (a tagged-pointer string, an odd AXValue), and the code path
// is identical for every target.
const FUSE_FILE = 'mac-ax-speakers.fuse';

// ── HOW LONG ONE REQUEST MAY HANG ───────────────────────────────────────────
// Every attribute read is a message to the app, answered on ITS main thread.
// A browser busy painting a call can sit on one for seconds (the default limit
// is six), and a walk is thousands of them. Bounded per request instead; an
// element that does not answer in time reads as empty. Set on the app element
// AND on each element read (_bound): whether a child element inherits its
// app's setting is not documented, and setting it is local — no message.
const AX_TIMEOUT_SEC = 0.5;

// How much of a browser window's own chrome is searched for its pages and its
// tab strip: both sit a handful of levels under the window (Chrome ~4–8,
// Safari ~5), and a page is never descended into here.
const CHROME_MAX_NODES = 600;
const CHROME_MAX_DEPTH = 12;

let _koffi = null;
let _loaded = false;
let _dead = false;   // a walk did not come back — see the fuse below
let _armed = false;   // the fuse marker is currently on disk
let _returned = 0;    // walks that have come back cleanly since it was armed

// configure(): what a worker cannot ask Electron for.
let _cfg = { fusePath: null, version: '0', packaged: false, libs: null, platform: process.platform };

// ── HOW LONG THE FUSE STAYS ARMED ───────────────────────────────────────────
// Same reasoning as macSelection.js: whether a walk crashes depends on what
// the app hands back (a tagged-pointer string, an odd AXValue), not on which
// walk it is, so the marker stays armed across the first several walks.
const FUSE_SETTLE_PROBES = 8;

let _AXIsProcessTrusted, _AXUIElementCreateApplication, _AXUIElementCopyAttributeValue,
    _AXUIElementCopyMultipleAttributeValues, _AXUIElementSetMessagingTimeout,
    _CFStringCreateWithCString, _CFStringGetLength, _CFStringGetCString, _CFRelease,
    _CFGetTypeID, _CFStringGetTypeID, _CFArrayGetTypeID, _CFArrayGetCount, _CFArrayGetValueAtIndex,
    _CFArrayCreate, _CFURLGetTypeID, _CFURLGetString;
let _OutRef = null;
let _stringTypeId = null, _arrayTypeId = null, _urlTypeId = null;

// Attribute-name CFStrings, created once and kept — constants.
let _kRole = null, _kRoleDesc = null, _kTitle = null, _kDesc = null, _kValue = null;
let _kDomClassList = null, _kChildren = null, _kWindows = null, _kFocusedWindow = null, _kMainWindow = null;
let _kURL = null;
// The attribute lists one element is read with in ONE request (_readNode).
// Index order is the read order there: role, title, description, value,
// classes, children (+ role description for a dump). CFArrays made once, kept.
let _kWalkAttrs = null, _kWalkAttrsFull = null;
const WALK_ATTRS = 6, WALK_ATTRS_FULL = 7;

// The real frameworks. A test points both at a stand-in library with the same
// C functions (configure({ libs })), so the FFI is exercised off a Mac.
const LIBS = Object.freeze({
  ax: '/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices',
  cf: '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
});

/**
 * The fuse's file, the build version, packaged or not — from the main process.
 * `libs` and `platform` are test seams: the libraries to load instead of the
 * frameworks, and the platform to believe.
 */
function configure({ fusePath = null, userDataDir = null, version = '0', packaged = false, libs = null, platform = null } = {}) {
  _cfg = {
    fusePath: fusePath || (userDataDir ? path.join(userDataDir, FUSE_FILE) : null),
    version: String(version || '0'),
    packaged: !!packaged,
    libs: libs && typeof libs === 'object' ? { ...LIBS, ...libs } : LIBS,
    platform: platform || process.platform,
  };
}

/**
 * ── THE FUSE ────────────────────────────────────────────────────────────────
 * A marker is written before the first walk of a process and removed once
 * several have returned. Still present at the next launch ⇒ the last run died
 * inside here ⇒ this path stays off for that build. Packaged builds only, for
 * the reasons macSelection.js gives (a dev Ctrl+C looks identical to a crash).
 */
function _fusePath() { return _cfg.fusePath; }
function _isPackaged() { return !!_cfg.packaged; }
function _fuseTripped() {
  if (!_isPackaged()) return false;
  const p = _fusePath();
  if (!p) return false;
  try {
    const raw = require('fs').readFileSync(p, 'utf8').trim();
    if (!raw) return false;
    const ver = _cfg.version;
    // Scoped to the build that tripped it: a new build is exactly when the bug
    // may be fixed, and a sticky marker would keep a working path disabled.
    if (raw !== ver) { _clearFuse(); return false; }
    return true;
  } catch { return false; }
}
function _armFuse() {
  if (!_isPackaged()) return;
  const p = _fusePath();
  if (!p) return;
  try { require('fs').writeFileSync(p, _cfg.version); } catch {}
}
function _clearFuse() {
  const p = _fusePath();
  if (!p) return;
  try { require('fs').unlinkSync(p); } catch {}
}

function _cfStr(s) {
  // NULL allocator — koffi takes JS null for a null pointer.
  return _CFStringCreateWithCString(null, s, kCFStringEncodingUTF8);
}

function init() {
  if (_dead) return false;
  if (_loaded) return true;
  if (_cfg.platform !== 'darwin') return false;
  if (_fuseTripped()) {
    console.warn('[mac-ax-speakers] DISABLED — a previous run did not return from the AX walk. Speaker observation is off for this build.');
    _dead = true;
    return false;
  }
  try { _koffi = require('koffi'); } catch { return false; }
  const libs = _cfg.libs || LIBS;
  try {
    const ax = _koffi.load(libs.ax);
    // Out-parameter shape for every CFTypeRef* — koffi fills element 0 of an
    // array with an opaque pointer. Nothing is ever narrowed to a double.
    _OutRef = _koffi.out(_koffi.pointer('void *'));

    // Boolean AXIsProcessTrusted(void)
    _AXIsProcessTrusted = ax.func('AXIsProcessTrusted', 'bool', []);
    // AXUIElementRef AXUIElementCreateApplication(pid_t pid)   — pid_t is int32
    _AXUIElementCreateApplication = ax.func('AXUIElementCreateApplication', 'void *', ['int']);
    // AXError AXUIElementCopyAttributeValue(AXUIElementRef, CFStringRef, CFTypeRef *)
    _AXUIElementCopyAttributeValue = ax.func('AXUIElementCopyAttributeValue', 'int',
      ['void *', 'void *', _OutRef]);
    // AXError AXUIElementCopyMultipleAttributeValues(AXUIElementRef element, CFArrayRef attributes,
    //                                                AXCopyMultipleAttributeOptions options, CFArrayRef *values)
    //   — the options are a UInt32 enum; 0 = an attribute that fails comes back
    //     as an AXValue error IN the array, the rest still read.
    _AXUIElementCopyMultipleAttributeValues = ax.func('AXUIElementCopyMultipleAttributeValues', 'int',
      ['void *', 'void *', 'uint32', _OutRef]);
    // AXError AXUIElementSetMessagingTimeout(AXUIElementRef element, float timeoutInSeconds)
    _AXUIElementSetMessagingTimeout = ax.func('AXUIElementSetMessagingTimeout', 'int', ['void *', 'float']);

    const cf = _koffi.load(libs.cf);
    _CFStringCreateWithCString = cf.func('CFStringCreateWithCString', 'void *', ['void *', 'str', 'uint32']);
    _CFStringGetLength         = cf.func('CFStringGetLength', 'long', ['void *']);
    _CFStringGetCString        = cf.func('CFStringGetCString', 'bool', ['void *', 'void *', 'long', 'uint32']);
    _CFRelease                 = cf.func('CFRelease', 'void', ['void *']);
    // CFTypeID CFGetTypeID(CFTypeRef cf)        — CFTypeID is unsigned long (8 bytes on LP64)
    _CFGetTypeID               = cf.func('CFGetTypeID', 'ulong', ['void *']);
    // CFTypeID CFStringGetTypeID(void)
    _CFStringGetTypeID         = cf.func('CFStringGetTypeID', 'ulong', []);
    // CFTypeID CFArrayGetTypeID(void)
    _CFArrayGetTypeID          = cf.func('CFArrayGetTypeID', 'ulong', []);
    // CFIndex CFArrayGetCount(CFArrayRef theArray)   — CFIndex is long
    _CFArrayGetCount           = cf.func('CFArrayGetCount', 'long', ['void *']);
    // const void *CFArrayGetValueAtIndex(CFArrayRef theArray, CFIndex idx)
    //   — returns a BORROWED reference: never CFRelease what this hands back.
    _CFArrayGetValueAtIndex    = cf.func('CFArrayGetValueAtIndex', 'void *', ['void *', 'long']);
    // CFTypeID CFURLGetTypeID(void)
    _CFURLGetTypeID            = cf.func('CFURLGetTypeID', 'ulong', []);
    // CFStringRef CFURLGetString(CFURLRef anURL)
    //   — the Get rule: BORROWED from the URL, never CFRelease what this hands back.
    _CFURLGetString            = cf.func('CFURLGetString', 'void *', ['void *']);
    // CFArrayRef CFArrayCreate(CFAllocatorRef allocator, const void **values, CFIndex numValues,
    //                          const CFArrayCallBacks *callBacks)
    //   — koffi copies a JS array of opaque pointers into the C array. NULL
    //     callbacks: the array does not retain its values; ours are the
    //     attribute-name CFStrings below, created once and never released, so
    //     nothing in it can dangle.
    _CFArrayCreate             = cf.func('CFArrayCreate', 'void *', ['void *', _koffi.pointer('void *'), 'long', 'void *']);

    _stringTypeId = Number(_CFStringGetTypeID());
    _arrayTypeId  = Number(_CFArrayGetTypeID());
    _urlTypeId    = Number(_CFURLGetTypeID());

    _kRole          = _cfStr('AXRole');
    _kRoleDesc      = _cfStr('AXRoleDescription');
    _kTitle         = _cfStr('AXTitle');
    _kDesc          = _cfStr('AXDescription');
    _kValue         = _cfStr('AXValue');
    _kDomClassList  = _cfStr('AXDOMClassList');
    _kChildren      = _cfStr('AXChildren');
    _kWindows       = _cfStr('AXWindows');
    _kFocusedWindow = _cfStr('AXFocusedWindow');
    _kMainWindow    = _cfStr('AXMainWindow');
    _kURL           = _cfStr('AXURL');
    if (!_kRole || !_kTitle || !_kDesc || !_kValue || !_kChildren || !_kWindows) return false;

    // Without these the walk still runs, one request per attribute (_readNode).
    if (_kDomClassList && _kRoleDesc) {
      const walk = [_kRole, _kTitle, _kDesc, _kValue, _kDomClassList, _kChildren];
      try {
        _kWalkAttrs = _CFArrayCreate(null, walk, WALK_ATTRS, null) || null;
        _kWalkAttrsFull = _CFArrayCreate(null, [...walk, _kRoleDesc], WALK_ATTRS_FULL, null) || null;
      } catch { _kWalkAttrs = null; _kWalkAttrsFull = null; }
    }

    _loaded = true;
    return true;
  } catch (e) {
    console.warn('[mac-ax-speakers] FFI init failed:', e && e.message);
    return false;
  }
}

/** Is QuickMind trusted for Accessibility? False when the FFI cannot load. */
function trusted() {
  if (!init()) return false;
  try { return !!_AXIsProcessTrusted(); } catch { return false; }
}

/**
 * Read one CFTypeRef attribute. Returns an OPAQUE koffi pointer (owned — the
 * caller releases it), or null.
 */
function _copyAttr(el, attrCf) {
  if (!el || !attrCf) return null;
  const out = [null];
  const err = _AXUIElementCopyAttributeValue(el, attrCf, out);
  if (err !== 0) return null;
  return out[0] || null;
}

function _release(ref) { if (ref) { try { _CFRelease(ref); } catch {} } }

/** Is this CF ref of the given CFTypeID? False for null or on any failure. */
function _typeIs(ref, typeId) {
  if (!ref || typeId == null) return false;
  try { return Number(_CFGetTypeID(ref)) === typeId; } catch { return false; }
}

/** CFStringRef → JS string. Same as macSelection.js. */
function _cfToString(ref) {
  if (!ref) return '';
  let len = 0;
  try { len = Number(_CFStringGetLength(ref)) || 0; } catch { return ''; }
  if (len <= 0) return '';
  // Worst case 4 UTF-8 bytes per UTF-16 unit, plus the terminator.
  const size = Math.min(MAX_TEXT_BYTES, len * 4 + 1);
  const buf = Buffer.alloc(size);
  let ok = false;
  try { ok = _CFStringGetCString(ref, buf, size, kCFStringEncodingUTF8); } catch { return ''; }
  if (!ok) return '';
  const nul = buf.indexOf(0);
  return buf.toString('utf8', 0, nul === -1 ? size : nul);
}

/** A string attribute, '' when absent or not a CFString. Releases what it copies. */
function _strAttr(el, attrCf) {
  const ref = _copyAttr(el, attrCf);
  if (!ref) return '';
  try { return _typeIs(ref, _stringTypeId) ? _cfToString(ref) : ''; }
  finally { _release(ref); }
}

/** AXURL → string: a CFURL (its string is borrowed from it), or a plain CFString. */
function _urlAttr(el) {
  const ref = _copyAttr(el, _kURL);
  if (!ref) return '';
  try {
    if (_typeIs(ref, _urlTypeId)) {
      const s = _CFURLGetString(ref);   // borrowed: released with the URL below
      return s && _typeIs(s, _stringTypeId) ? _cfToString(s) : '';
    }
    return _typeIs(ref, _stringTypeId) ? _cfToString(ref) : '';
  } finally { _release(ref); }
}

/** A class list (a CFArray of CFStrings) → string[]; [] for anything else. Reads, never releases. */
function _classList(ref) {
  if (!ref || !_typeIs(ref, _arrayTypeId)) return [];
  const n = Math.min(64, Number(_CFArrayGetCount(ref)) || 0);
  const out = [];
  for (let i = 0; i < n; i++) {
    const item = _CFArrayGetValueAtIndex(ref, i);   // borrowed
    if (item && _typeIs(item, _stringTypeId)) {
      const s = _cfToString(item);
      if (s) out.push(s);
    }
  }
  return out;
}

/** AXDOMClassList → string[] ([] when absent or not an array of strings). */
function _classListAttr(el) {
  const ref = _copyAttr(el, _kDomClassList);
  if (!ref) return [];
  try { return _classList(ref); }
  finally { _release(ref); }
}

/**
 * One element's walk attributes — role, title, description, value, classes,
 * and its children — in ONE request (AXUIElementCopyMultipleAttributeValues).
 * Each is a round trip to the app's main thread, and six per element was most
 * of a page walk's time. The values array goes onto `owned` (the children are
 * borrowed from it). Read one request per attribute instead when the app
 * refuses the batch; `batch` remembers a refusal for the rest of the walk.
 * → { node, kids } where `kids` is a borrowed CFArray or null.
 */
function _readNode(el, full, owned, batch) {
  const attrs = full ? _kWalkAttrsFull : _kWalkAttrs;
  if (attrs && batch.on) {
    const out = [null];
    let err = -1;
    try { err = _AXUIElementCopyMultipleAttributeValues(el, attrs, 0, out); } catch { err = -1; }
    const vals = err === 0 ? (out[0] || null) : null;
    if (vals) owned.push(vals);
    if (vals && _typeIs(vals, _arrayTypeId) && Number(_CFArrayGetCount(vals)) >= (full ? WALK_ATTRS_FULL : WALK_ATTRS)) {
      batch.ok++;
      const at = (i) => _CFArrayGetValueAtIndex(vals, i);   // borrowed from vals
      const str = (i) => { const r = at(i); return r && _typeIs(r, _stringTypeId) ? _cfToString(r) : ''; };
      const node = { role: str(0), title: str(1), description: str(2), value: str(3), domClasses: _classList(at(4)) };
      if (full) node.roleDescription = str(6);
      const kids = at(5);
      return { node, kids: kids && _typeIs(kids, _arrayTypeId) ? kids : null };
    }
    // An app that refuses the batch refuses it every time: stop asking.
    if (!batch.ok && ++batch.failed >= 3) batch.on = false;
  }
  const node = {
    role: _strAttr(el, _kRole),
    title: _strAttr(el, _kTitle),
    description: _strAttr(el, _kDesc),
    value: _strAttr(el, _kValue),
    domClasses: _classListAttr(el),
  };
  if (full) node.roleDescription = _strAttr(el, _kRoleDesc);
  const kidsRef = _copyAttr(el, _kChildren);
  if (kidsRef) owned.push(kidsRef);   // the children it holds are borrowed from it
  return { node, kids: kidsRef && _typeIs(kidsRef, _arrayTypeId) ? kidsRef : null };
}

function _newBatch() { return { on: true, ok: 0, failed: 0 }; }

/** Bound every request to this element (see AX_TIMEOUT_SEC). Local: no message. */
function _bound(el, sec) {
  try { _AXUIElementSetMessagingTimeout(el, sec); } catch { /* the default limit then */ }
}

/**
 * A browser window's own chrome, breadth-first and bounded, NEVER descending
 * into a page: the pages it shows (each top-level AXWebArea: the tab's page,
 * and a side panel or docked DevTools beside it) and the titles of its tab
 * strip (a tab is an AXRadioButton named after its page, in Chrome and in
 * Safari). The pages come back BORROWED from arrays pushed onto `owned`.
 */
function _chromeOf(win, owned, sec, batch = _newBatch()) {
  const pages = [];
  const tabs = [];
  const queue = [{ el: win, depth: 0 }];
  let seen = 0;
  while (queue.length && seen < CHROME_MAX_NODES) {
    const { el, depth } = queue.shift();
    seen++;
    _bound(el, sec);
    const { node, kids } = _readNode(el, false, owned, batch);
    if (depth > 0) {
      if (node.role === 'AXWebArea') { pages.push(el); continue; }
      if (node.role === 'AXRadioButton' || node.role === 'AXTab') {
        const t = node.title || node.description;
        if (t && tabs.length < 200) tabs.push(t);
        continue;
      }
    }
    if (depth >= CHROME_MAX_DEPTH || !kids) continue;
    const n = Math.min(400, Number(_CFArrayGetCount(kids)) || 0);
    for (let i = 0; i < n; i++) {
      const child = _CFArrayGetValueAtIndex(kids, i);   // borrowed from an array in `owned`
      if (child) queue.push({ el: child, depth: depth + 1 });
    }
  }
  return { pages, tabs };
}

/** Does this page address belong to the target's call? (Browser targets.) */
function _urlMatches(target, url) {
  if (!target || !url || typeof target.url !== 'function') return false;
  try { return !!target.url(String(url)); } catch { return false; }
}

/** Of a window's pages, the one at the call's address, else the first: { page, url, matched } or null. */
function _pickPage(pages, target) {
  let first = null;
  for (const page of pages) {
    const url = _urlAttr(page);
    if (_urlMatches(target, url)) return { page, url, matched: true };
    if (!first) first = { page, url, matched: false };
  }
  return first;
}

/** AXWindows as [{ w, title }] (borrowed from an array pushed onto `owned`). */
function _windowsOf(appEl, owned, sec) {
  const out = [];
  const winsRef = _copyAttr(appEl, _kWindows);
  if (!winsRef) return out;
  owned.push(winsRef);
  if (!_typeIs(winsRef, _arrayTypeId)) return out;
  const n = Math.min(32, Number(_CFArrayGetCount(winsRef)) || 0);
  for (let i = 0; i < n; i++) {
    const w = _CFArrayGetValueAtIndex(winsRef, i);   // borrowed from winsRef
    if (!w) continue;
    _bound(w, sec);
    out.push({ w, title: _strAttr(w, _kTitle) });
  }
  return out;
}

/**
 * Where the walk starts: { root, kind, title, url }, or { root: null, why,
 * windows, tab? } saying why there is nothing to read.
 *
 * An app target: the AXWindows entry whose title passes the in-call test (the
 * target's isInCallTitle predicate, or the markers' windowTitleRegex when set),
 * else the main window, else the focused window, else the first window.
 *
 * A browser target: ONLY the window whose title carries the call (its active
 * tab is the call), or whose page is at the call's address (a Safari window
 * titled after its profile) — and the walk starts at that page. No fallback: a
 * browser's main window is just some page, and reading it would put the names
 * of whatever is on it into a meeting. When neither is found but a tab-strip
 * title names the call, the call is in a tab behind another one: `tab-hidden`,
 * which the meeting page says in words (a browser exposes only the tab it
 * shows). Otherwise `no-call`.
 *
 * Whatever is returned is either borrowed from an array in `owned` or pushed
 * onto `owned` itself — the caller releases `owned`.
 */
function _pickRoot(appEl, cfg, owned, target, sec, batch) {
  const titleRe = parse.compileRegex(cfg.windowTitleRegex);
  const inCall = titleRe ? (t) => titleRe.test(t) : (t) => titleMatches(target, t);
  const wins = _windowsOf(appEl, owned, sec);
  if (target && target.browser) {
    for (const { w, title } of wins) {
      if (!(title && inCall(title))) continue;
      const pick = _pickPage(_chromeOf(w, owned, sec, batch).pages, target);
      return pick ? { root: pick.page, kind: 'page', title, url: pick.url } : { root: w, kind: 'window', title, url: '' };
    }
    // No window at all is its own answer: every one is on another desktop,
    // in full screen elsewhere, or closed — not "no call".
    if (!wins.length) return { root: null, why: 'no-window', windows: 0 };
    let hidden = '';
    for (const { w, title } of wins) {
      const { pages, tabs } = _chromeOf(w, owned, sec, batch);
      const pick = _pickPage(pages, target);
      if (pick && pick.matched) return { root: pick.page, kind: 'page', title, url: pick.url };
      if (!hidden) hidden = tabs.find((t) => inCall(t)) || '';
    }
    return { root: null, why: hidden ? 'tab-hidden' : 'no-call', windows: wins.length, ...(hidden ? { tab: hidden } : {}) };
  }
  for (const { w, title } of wins) {
    if (title && inCall(title)) return { root: w, kind: 'window', title, url: '' };
  }
  const main = _copyAttr(appEl, _kMainWindow);
  if (main) { owned.push(main); _bound(main, sec); return { root: main, kind: 'window', title: _strAttr(main, _kTitle), url: '' }; }
  const focused = _copyAttr(appEl, _kFocusedWindow);
  if (focused) { owned.push(focused); _bound(focused, sec); return { root: focused, kind: 'window', title: _strAttr(focused, _kTitle), url: '' }; }
  if (wins.length) return { root: wins[0].w, kind: 'window', title: wins[0].title, url: '' };
  return { root: null, why: 'no-window', windows: 0 };
}

/**
 * Bounded breadth-first walk from the picked root. Returns
 * { found: true, nodes: [{ role, roleDescription?, title, description, value, domClasses, depth, parent }],
 *   partial, kind, title, url, ms }
 * or { found: false, why, windows, tab? } when there is nothing to read (see
 * _pickRoot). Every CFArray copied along the way lives until the walk ends, so
 * queued children stay valid; released in `finally`.
 */
function _walk(appEl, cfg, { full = false } = {}, target, sec) {
  const maxNodes = Math.max(1, Math.min(20000, Number(cfg.maxNodes) || 1500));
  const maxDepth = Math.max(0, Math.min(64, Number(cfg.maxDepth) || 14));
  const budgetMs = Math.max(50, Math.min(30000, Number(cfg.budgetMs) || 700));
  const owned = [];
  const nodes = [];
  let partial = false;
  const batch = _newBatch();
  try {
    const t0 = Date.now();
    const picked = _pickRoot(appEl, cfg, owned, target, sec, batch);
    if (!picked.root) {
      const out = { found: false, why: picked.why, windows: picked.windows, ms: Date.now() - t0 };
      if (picked.tab) out.tab = picked.tab;
      return out;
    }
    const queue = [{ el: picked.root, depth: 0, parent: -1 }];
    while (queue.length) {
      if (nodes.length >= maxNodes || Date.now() - t0 > budgetMs) { partial = true; break; }
      const { el, depth, parent } = queue.shift();
      _bound(el, sec);
      // `kids` is borrowed from an array in `owned`, alive until `finally`.
      const { node, kids } = _readNode(el, full, owned, batch);
      node.depth = depth;
      node.parent = parent;
      const idx = nodes.length;
      nodes.push(node);
      if (depth >= maxDepth || queue.length > maxNodes * 2 || !kids) continue;
      const n = Math.min(2000, Number(_CFArrayGetCount(kids)) || 0);
      for (let i = 0; i < n; i++) {
        const child = _CFArrayGetValueAtIndex(kids, i);
        if (child) queue.push({ el: child, depth: depth + 1, parent: idx });
      }
    }
    return { found: true, nodes, partial, kind: picked.kind, title: picked.title || '', url: picked.url || '', ms: Date.now() - t0, batched: batch.ok > 0 };
  } finally {
    for (let i = owned.length - 1; i >= 0; i--) _release(owned[i]);
  }
}

/**
 * Run `fn(appEl, sec)` against the app element of `pid`, fused: the marker is
 * armed before the first call of the process and cleared once
 * FUSE_SETTLE_PROBES have returned. null when the FFI is unavailable, the pid
 * is not a pid, or anything threw.
 */
function _withApp(pid, timeoutSec, fn) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!init()) return null;
  if (!_armed && _returned < FUSE_SETTLE_PROBES) { _armFuse(); _armed = true; }
  let appEl = null;
  try {
    appEl = _AXUIElementCreateApplication(pid);
    if (!appEl) return null;
    const sec = Number(timeoutSec) > 0 ? Math.min(5, Number(timeoutSec)) : AX_TIMEOUT_SEC;
    _bound(appEl, sec);
    return fn(appEl, sec);
  } catch (e) {
    console.warn('[mac-ax-speakers] walk failed:', e && e.message);
    return null;
  } finally {
    _release(appEl);
    // Returning AT ALL is what the fuse tests.
    if (_armed && ++_returned >= FUSE_SETTLE_PROBES) { _clearFuse(); _armed = false; }
  }
}

/** A targets.js entry, from itself or from its key (a worker's message carries the key). */
function _target(t) { return typeof t === 'string' ? (TARGETS[t] || null) : (t || null); }

/**
 * One walk of the target app: { found: true, nodes, … } | { found: false, why, … } | null.
 * `target` is a targets.js entry, or its key.
 */
function probe(pid, cfg, opts, target) {
  const t = _target(target);
  if (!t) return null;
  const c = cfg || {};
  return _withApp(pid, c.axTimeoutSec, (appEl, sec) => _walk(appEl, c, opts || {}, t, sec));
}

/**
 * probe(), and with `opts.sample` the sample read from it HERE (parse.js), so
 * a thread hands back the few names it found rather than thousands of nodes.
 * The nodes are kept only when `opts.full` asks for them (a dump).
 */
function read(pid, cfg, opts = {}, target) {
  const res = probe(pid, cfg, { full: !!opts.full }, target);
  if (!res || !res.found || !opts.sample) return res;
  const out = { ...res, nodeCount: res.nodes.length, sample: parse.sampleFromAxNodes(res.nodes, cfg || {}) };
  if (!opts.full) delete out.nodes;
  return out;
}

/**
 * What a browser shows, window by window — to find a call without asking the
 * browser anything but Accessibility: each window's title, the addresses of the
 * pages it shows (AXWebArea's AXURL) and the titles in its tab strip (a call in
 * a tab behind another one still names itself there). No page is walked.
 * { windows: [{ title, urls: string[], tabs: string[] }] } or null.
 */
function scanBrowser(pid, opts = {}) {
  return _withApp(pid, opts.axTimeoutSec, (appEl, sec) => {
    const owned = [];
    const batch = _newBatch();
    try {
      const windows = _windowsOf(appEl, owned, sec).map(({ w, title }) => {
        const { pages, tabs } = _chromeOf(w, owned, sec, batch);
        return { title, urls: pages.map(_urlAttr).filter(Boolean), tabs };
      });
      return { windows };
    } finally {
      for (let i = owned.length - 1; i >= 0; i--) _release(owned[i]);
    }
  });
}

/**
 * Arm the fuse from the last session's clean/dirty verdict — the same outcome
 * macSelection.noteLaunchOutcome consumes (main.js). A clean previous session
 * clears the marker (the walk plainly did not crash); a dirty one keeps it.
 */
function noteLaunchOutcome(outcome) {
  try {
    if (outcome && outcome.prevClean === true) { _clearFuse(); _dead = false; }
  } catch {}
}

module.exports = {
  configure,
  init,
  trusted,
  probe,
  read,
  scanBrowser,
  noteLaunchOutcome,
  FUSE_FILE,
  FUSE_SETTLE_PROBES,
  AX_TIMEOUT_SEC,
  _internal: { _urlMatches, _target },
};
