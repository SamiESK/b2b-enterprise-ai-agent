'use strict';


const path = require('path');
const parse = require('./parse');
const { TARGETS, titleMatches } = require('./targets');

const kCFStringEncodingUTF8 = 0x08000100;

const MAX_TEXT_BYTES = 16 * 1024;

const FUSE_FILE = 'mac-ax-speakers.fuse';

const AX_TIMEOUT_SEC = 0.5;

const CHROME_MAX_NODES = 600;
const CHROME_MAX_DEPTH = 12;

let _koffi = null;
let _loaded = false;
let _dead = false;
let _armed = false;
let _returned = 0;

let _cfg = { fusePath: null, version: '0', packaged: false, libs: null, platform: process.platform };

const FUSE_SETTLE_PROBES = 8;

let _AXIsProcessTrusted, _AXUIElementCreateApplication, _AXUIElementCopyAttributeValue,
    _AXUIElementCopyMultipleAttributeValues, _AXUIElementSetMessagingTimeout,
    _CFStringCreateWithCString, _CFStringGetLength, _CFStringGetCString, _CFRelease,
    _CFGetTypeID, _CFStringGetTypeID, _CFArrayGetTypeID, _CFArrayGetCount, _CFArrayGetValueAtIndex,
    _CFArrayCreate, _CFURLGetTypeID, _CFURLGetString;
let _OutRef = null;
let _stringTypeId = null, _arrayTypeId = null, _urlTypeId = null;

let _kRole = null, _kRoleDesc = null, _kTitle = null, _kDesc = null, _kValue = null;
let _kDomClassList = null, _kChildren = null, _kWindows = null, _kFocusedWindow = null, _kMainWindow = null;
let _kURL = null;
let _kWalkAttrs = null, _kWalkAttrsFull = null;
const WALK_ATTRS = 6, WALK_ATTRS_FULL = 7;

const LIBS = Object.freeze({
  ax: '/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices',
  cf: '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
});

function configure({ fusePath = null, userDataDir = null, version = '0', packaged = false, libs = null, platform = null } = {}) {
  _cfg = {
    fusePath: fusePath || (userDataDir ? path.join(userDataDir, FUSE_FILE) : null),
    version: String(version || '0'),
    packaged: !!packaged,
    libs: libs && typeof libs === 'object' ? { ...LIBS, ...libs } : LIBS,
    platform: platform || process.platform,
  };
}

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
    _OutRef = _koffi.out(_koffi.pointer('void *'));

    _AXIsProcessTrusted = ax.func('AXIsProcessTrusted', 'bool', []);
    _AXUIElementCreateApplication = ax.func('AXUIElementCreateApplication', 'void *', ['int']);
    _AXUIElementCopyAttributeValue = ax.func('AXUIElementCopyAttributeValue', 'int',
      ['void *', 'void *', _OutRef]);
    _AXUIElementCopyMultipleAttributeValues = ax.func('AXUIElementCopyMultipleAttributeValues', 'int',
      ['void *', 'void *', 'uint32', _OutRef]);
    _AXUIElementSetMessagingTimeout = ax.func('AXUIElementSetMessagingTimeout', 'int', ['void *', 'float']);

    const cf = _koffi.load(libs.cf);
    _CFStringCreateWithCString = cf.func('CFStringCreateWithCString', 'void *', ['void *', 'str', 'uint32']);
    _CFStringGetLength         = cf.func('CFStringGetLength', 'long', ['void *']);
    _CFStringGetCString        = cf.func('CFStringGetCString', 'bool', ['void *', 'void *', 'long', 'uint32']);
    _CFRelease                 = cf.func('CFRelease', 'void', ['void *']);
    _CFGetTypeID               = cf.func('CFGetTypeID', 'ulong', ['void *']);
    _CFStringGetTypeID         = cf.func('CFStringGetTypeID', 'ulong', []);
    _CFArrayGetTypeID          = cf.func('CFArrayGetTypeID', 'ulong', []);
    _CFArrayGetCount           = cf.func('CFArrayGetCount', 'long', ['void *']);
    _CFArrayGetValueAtIndex    = cf.func('CFArrayGetValueAtIndex', 'void *', ['void *', 'long']);
    _CFURLGetTypeID            = cf.func('CFURLGetTypeID', 'ulong', []);
    _CFURLGetString            = cf.func('CFURLGetString', 'void *', ['void *']);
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

function trusted() {
  if (!init()) return false;
  try { return !!_AXIsProcessTrusted(); } catch { return false; }
}

function _copyAttr(el, attrCf) {
  if (!el || !attrCf) return null;
  const out = [null];
  const err = _AXUIElementCopyAttributeValue(el, attrCf, out);
  if (err !== 0) return null;
  return out[0] || null;
}

function _release(ref) { if (ref) { try { _CFRelease(ref); } catch {} } }

function _typeIs(ref, typeId) {
  if (!ref || typeId == null) return false;
  try { return Number(_CFGetTypeID(ref)) === typeId; } catch { return false; }
}

function _cfToString(ref) {
  if (!ref) return '';
  let len = 0;
  try { len = Number(_CFStringGetLength(ref)) || 0; } catch { return ''; }
  if (len <= 0) return '';
  const size = Math.min(MAX_TEXT_BYTES, len * 4 + 1);
  const buf = Buffer.alloc(size);
  let ok = false;
  try { ok = _CFStringGetCString(ref, buf, size, kCFStringEncodingUTF8); } catch { return ''; }
  if (!ok) return '';
  const nul = buf.indexOf(0);
  return buf.toString('utf8', 0, nul === -1 ? size : nul);
}

function _strAttr(el, attrCf) {
  const ref = _copyAttr(el, attrCf);
  if (!ref) return '';
  try { return _typeIs(ref, _stringTypeId) ? _cfToString(ref) : ''; }
  finally { _release(ref); }
}

function _urlAttr(el) {
  const ref = _copyAttr(el, _kURL);
  if (!ref) return '';
  try {
    if (_typeIs(ref, _urlTypeId)) {
      const s = _CFURLGetString(ref);
      return s && _typeIs(s, _stringTypeId) ? _cfToString(s) : '';
    }
    return _typeIs(ref, _stringTypeId) ? _cfToString(ref) : '';
  } finally { _release(ref); }
}

function _classList(ref) {
  if (!ref || !_typeIs(ref, _arrayTypeId)) return [];
  const n = Math.min(64, Number(_CFArrayGetCount(ref)) || 0);
  const out = [];
  for (let i = 0; i < n; i++) {
    const item = _CFArrayGetValueAtIndex(ref, i);
    if (item && _typeIs(item, _stringTypeId)) {
      const s = _cfToString(item);
      if (s) out.push(s);
    }
  }
  return out;
}

function _classListAttr(el) {
  const ref = _copyAttr(el, _kDomClassList);
  if (!ref) return [];
  try { return _classList(ref); }
  finally { _release(ref); }
}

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
      const at = (i) => _CFArrayGetValueAtIndex(vals, i);
      const str = (i) => { const r = at(i); return r && _typeIs(r, _stringTypeId) ? _cfToString(r) : ''; };
      const node = { role: str(0), title: str(1), description: str(2), value: str(3), domClasses: _classList(at(4)) };
      if (full) node.roleDescription = str(6);
      const kids = at(5);
      return { node, kids: kids && _typeIs(kids, _arrayTypeId) ? kids : null };
    }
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
  if (kidsRef) owned.push(kidsRef);
  return { node, kids: kidsRef && _typeIs(kidsRef, _arrayTypeId) ? kidsRef : null };
}

function _newBatch() { return { on: true, ok: 0, failed: 0 }; }

function _bound(el, sec) {
  try { _AXUIElementSetMessagingTimeout(el, sec); } catch { }
}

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
      const child = _CFArrayGetValueAtIndex(kids, i);
      if (child) queue.push({ el: child, depth: depth + 1 });
    }
  }
  return { pages, tabs };
}

function _urlMatches(target, url) {
  if (!target || !url || typeof target.url !== 'function') return false;
  try { return !!target.url(String(url)); } catch { return false; }
}

function _pickPage(pages, target) {
  let first = null;
  for (const page of pages) {
    const url = _urlAttr(page);
    if (_urlMatches(target, url)) return { page, url, matched: true };
    if (!first) first = { page, url, matched: false };
  }
  return first;
}

function _windowsOf(appEl, owned, sec) {
  const out = [];
  const winsRef = _copyAttr(appEl, _kWindows);
  if (!winsRef) return out;
  owned.push(winsRef);
  if (!_typeIs(winsRef, _arrayTypeId)) return out;
  const n = Math.min(32, Number(_CFArrayGetCount(winsRef)) || 0);
  for (let i = 0; i < n; i++) {
    const w = _CFArrayGetValueAtIndex(winsRef, i);
    if (!w) continue;
    _bound(w, sec);
    out.push({ w, title: _strAttr(w, _kTitle) });
  }
  return out;
}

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
    if (_armed && ++_returned >= FUSE_SETTLE_PROBES) { _clearFuse(); _armed = false; }
  }
}

function _target(t) { return typeof t === 'string' ? (TARGETS[t] || null) : (t || null); }

function probe(pid, cfg, opts, target) {
  const t = _target(target);
  if (!t) return null;
  const c = cfg || {};
  return _withApp(pid, c.axTimeoutSec, (appEl, sec) => _walk(appEl, c, opts || {}, t, sec));
}

function read(pid, cfg, opts = {}, target) {
  const res = probe(pid, cfg, { full: !!opts.full }, target);
  if (!res || !res.found || !opts.sample) return res;
  const out = { ...res, nodeCount: res.nodes.length, sample: parse.sampleFromAxNodes(res.nodes, cfg || {}) };
  if (!opts.full) delete out.nodes;
  return out;
}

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
