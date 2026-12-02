'use strict';


const path = require('path');

const kAXValueCGPointType = 1;
const kAXValueCGSizeType  = 2;
const kAXValueCGRectType  = 3;
const kAXValueCFRangeType = 4;

const kCFStringEncodingUTF8 = 0x08000100;

const MAX_TEXT_BYTES = 256 * 1024;

let _koffi = null;
let _loaded = false;
let _dead = false;
let _armed = false;
let _returned = 0;

const FUSE_SETTLE_PROBES = 8;

let _AXIsProcessTrusted, _AXUIElementCreateSystemWide, _AXUIElementCopyAttributeValue,
    _AXUIElementCopyParameterizedAttributeValue, _AXUIElementIsAttributeSettable,
    _AXUIElementCopyElementAtPosition, _AXUIElementGetPid,
    _AXValueGetValue, _AXValueCreate,
    _CFStringCreateWithCString, _CFStringGetLength, _CFStringGetCString, _CFRelease;

let _kFocused = null, _kSelText = null, _kSelRange = null, _kBoundsForRange = null;
let _kValue = null, _kRole = null;
let _kSelMarkerRange = null, _kStringForMarkerRange = null, _kBoundsForMarkerRange = null;
let _kFocusedApp = null, _kFocusedWindow = null, _kTitle = null, _kPosition = null, _kSize = null;
let _kDescription = null, _kSubrole = null;
let _kStringForRange = null;
let _OutRef = null;

function _fusePath() {
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'mac-ax.fuse');
  } catch { return null; }
}
function _isPackaged() {
  try { return !!require('electron').app.isPackaged; } catch { return false; }
}
function _fuseTripped() {
  if (!_isPackaged()) return false;
  const p = _fusePath();
  if (!p) return false;
  try {
    const raw = require('fs').readFileSync(p, 'utf8').trim();
    if (!raw) return false;
    let ver = '0';
    try { ver = require('electron').app.getVersion(); } catch {}
    if (raw !== ver) { _clearFuse(); return false; }
    return true;
  } catch { return false; }
}
function _armFuse() {
  if (!_isPackaged()) return;
  const p = _fusePath();
  if (!p) return;
  try {
    let ver = '0';
    try { ver = require('electron').app.getVersion(); } catch {}
    require('fs').writeFileSync(p, ver);
  } catch {}
}
function _clearFuse() {
  const p = _fusePath();
  if (!p) return;
  try { require('fs').unlinkSync(p); } catch {}
}

function _cfStr(s) {
  return _CFStringCreateWithCString(null, s, kCFStringEncodingUTF8);
}

function _init() {
  if (_dead) return false;
  if (_loaded) return true;
  if (process.platform !== 'darwin') return false;
  if (_fuseTripped()) {
    console.warn('[mac-ax] DISABLED — a previous run did not return from the AX probe. QuickDot falls back to mouse placement.');
    _dead = true;
    return false;
  }
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    const ax = _koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
    _OutRef = _koffi.out(_koffi.pointer('void *'));

    _AXIsProcessTrusted = ax.func('AXIsProcessTrusted', 'bool', []);
    _AXUIElementCreateSystemWide = ax.func('AXUIElementCreateSystemWide', 'void *', []);
    _AXUIElementCopyAttributeValue = ax.func('AXUIElementCopyAttributeValue', 'int',
      ['void *', 'void *', _OutRef]);
    _AXUIElementCopyParameterizedAttributeValue = ax.func('AXUIElementCopyParameterizedAttributeValue', 'int',
      ['void *', 'void *', 'void *', _OutRef]);
    _AXUIElementIsAttributeSettable = ax.func('AXUIElementIsAttributeSettable', 'int',
      ['void *', 'void *', 'void *']);
    _AXValueGetValue = ax.func('AXValueGetValue', 'bool', ['void *', 'uint32', 'void *']);
    _AXValueCreate = ax.func('AXValueCreate', 'void *', ['uint32', 'void *']);
    _AXUIElementCopyElementAtPosition = ax.func('AXUIElementCopyElementAtPosition', 'int',
      ['void *', 'float', 'float', _OutRef]);
    _AXUIElementGetPid = ax.func('AXUIElementGetPid', 'int', ['void *', _koffi.out(_koffi.pointer('int'))]);

    const cf = _koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    _CFStringCreateWithCString = cf.func('CFStringCreateWithCString', 'void *', ['void *', 'str', 'uint32']);
    _CFStringGetLength         = cf.func('CFStringGetLength', 'long', ['void *']);
    _CFStringGetCString        = cf.func('CFStringGetCString', 'bool', ['void *', 'void *', 'long', 'uint32']);
    _CFRelease                 = cf.func('CFRelease', 'void', ['void *']);

    _kFocused        = _cfStr('AXFocusedUIElement');
    _kSelText        = _cfStr('AXSelectedText');
    _kSelRange       = _cfStr('AXSelectedTextRange');
    _kBoundsForRange = _cfStr('AXBoundsForRange');
    _kValue          = _cfStr('AXValue');
    _kRole           = _cfStr('AXRole');
    _kSelMarkerRange       = _cfStr('AXSelectedTextMarkerRange');
    _kStringForMarkerRange = _cfStr('AXStringForTextMarkerRange');
    _kBoundsForMarkerRange = _cfStr('AXBoundsForTextMarkerRange');
    _kFocusedApp     = _cfStr('AXFocusedApplication');
    _kFocusedWindow  = _cfStr('AXFocusedWindow');
    _kTitle          = _cfStr('AXTitle');
    _kPosition       = _cfStr('AXPosition');
    _kSize           = _cfStr('AXSize');
    _kDescription    = _cfStr('AXDescription');
    _kSubrole        = _cfStr('AXSubrole');
    _kStringForRange = _cfStr('AXStringForRange');
    if (!_kFocused || !_kSelText || !_kSelRange || !_kBoundsForRange || !_kValue || !_kRole) return false;

    _loaded = true;
    return true;
  } catch (e) {
    console.warn('[mac-ax] FFI init failed:', e && e.message);
    return false;
  }
}

function _copyAttr(el, attrCf) {
  if (!el || !attrCf) return null;
  const out = [null];
  const err = _AXUIElementCopyAttributeValue(el, attrCf, out);
  if (err !== 0) return null;
  return out[0] || null;
}

function _release(ref) { if (ref) { try { _CFRelease(ref); } catch {} } }

function _settable(el, attrCf) {
  if (!el || !attrCf) return null;
  const out = Buffer.alloc(1);
  try {
    const err = _AXUIElementIsAttributeSettable(el, attrCf, out);
    if (err !== 0) return null;
    return out[0] !== 0;
  } catch { return null; }
}

const EDITABLE_ROLES = /^AX(TextField|TextArea|ComboBox|SearchField)$/;

function _readEditable(focused) {
  const sel = _settable(focused, _kSelText);
  if (sel === true) return true;
  const val = _settable(focused, _kValue);
  if (val === true) return true;
  if (sel === false || val === false) return false;
  let roleRef = null;
  try {
    roleRef = _copyAttr(focused, _kRole);
    return EDITABLE_ROLES.test(_cfToString(roleRef));
  } catch { return false; } finally { _release(roleRef); }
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

function _readMarkerSelection(focused) {
  if (!_kSelMarkerRange || !_kStringForMarkerRange) return undefined;
  let range = null, cfText = null, axRect = null;
  try {
    range = _copyAttr(focused, _kSelMarkerRange);
    if (!range) return undefined;

    const strOut = [null];
    if (_AXUIElementCopyParameterizedAttributeValue(focused, _kStringForMarkerRange, range, strOut) !== 0) {
      return undefined;
    }
    cfText = strOut[0] || null;
    const text = cfText ? _cfToString(cfText) : '';
    if (!text) return null;

    const out = { text, editable: _readEditable(focused), endX: null, centerY: null, via: 'marker', box: null };

    if (_kBoundsForMarkerRange) {
      const rectOut = [null];
      if (_AXUIElementCopyParameterizedAttributeValue(focused, _kBoundsForMarkerRange, range, rectOut) === 0) {
        axRect = rectOut[0] || null;
        const rectBuf = Buffer.alloc(32);
        if (axRect && _AXValueGetValue(axRect, kAXValueCGRectType, rectBuf)) {
          const x = rectBuf.readDoubleLE(0), y = rectBuf.readDoubleLE(8);
          const w = rectBuf.readDoubleLE(16), h = rectBuf.readDoubleLE(24);
          if ([x, y, w, h].every(Number.isFinite) && h > 0) out.box = { x, y, w, h };
          if ([x, y, w, h].every(Number.isFinite) && h > 0 && h < 60) {
            out.endX = Math.round(x + w);
            out.centerY = Math.round(y + h / 2);
          }
        }
      }
    }
    return out;
  } catch { return undefined; } finally {
    _release(axRect); _release(cfText); _release(range);
  }
}

const TEXTY_ROLES = /^AX(StaticText|TextField|TextArea|TextView|ComboBox|SearchField)$/;

function pointIsTexty(x, y) {
  if (!_init()) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let sysWide = null, el = null, roleRef = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    const out = [null];
    if (_AXUIElementCopyElementAtPosition(sysWide, x, y, out) !== 0) return null;
    el = out[0] || null;
    if (!el) return null;
    roleRef = _copyAttr(el, _kRole);
    if (!roleRef) return null;
    const role = _cfToString(roleRef);
    if (!role) return null;
    return TEXTY_ROLES.test(role);
  } catch (e) {
    console.warn('[mac-ax] point probe failed:', e && e.message);
    return null;
  } finally {
    _release(roleRef); _release(el); _release(sysWide);
  }
}

function readSelection() {
  if (!_init()) return { unreadable: true };
  if (!_armed && _returned < FUSE_SETTLE_PROBES) { _armFuse(); _armed = true; }

  let sysWide = null, focused = null, cfText = null, axRange = null, lastCharVal = null, axRect = null;
  try {
    if (!_AXIsProcessTrusted()) return { unreadable: true };

    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return { unreadable: true };
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return { unreadable: true };

    const editable = _readEditable(focused);

    cfText = _copyAttr(focused, _kSelText);
    if (cfText === null) {
      const marked = _readMarkerSelection(focused);
      if (marked !== undefined) return marked;
      return { unreadable: true };
    }
    const text = _cfToString(cfText);
    if (!text) return null;

    axRange = _copyAttr(focused, _kSelRange);
    if (!axRange) return { text, editable, endX: null, centerY: null, via: 'range' };
    const rangeBuf = Buffer.alloc(16);
    if (!_AXValueGetValue(axRange, kAXValueCFRangeType, rangeBuf)) {
      return { text, editable, endX: null, centerY: null, via: 'range' };
    }
    const loc = Number(rangeBuf.readBigInt64LE(0));
    const len = Number(rangeBuf.readBigInt64LE(8));
    if (!(len > 0)) return { text, editable, endX: null, centerY: null, via: 'range' };

    const lastBuf = Buffer.alloc(16);
    lastBuf.writeBigInt64LE(BigInt(loc + len - 1), 0);
    lastBuf.writeBigInt64LE(1n, 8);
    lastCharVal = _AXValueCreate(kAXValueCFRangeType, lastBuf);
    if (!lastCharVal) return { text, editable, endX: null, centerY: null, via: 'range' };

    const rectOut = [null];
    const err = _AXUIElementCopyParameterizedAttributeValue(
      focused, _kBoundsForRange, lastCharVal, rectOut);
    if (err !== 0) return { text, editable, endX: null, centerY: null, via: 'range' };
    axRect = rectOut[0] || null;
    if (!axRect) return { text, editable, endX: null, centerY: null, via: 'range' };

    const rectBuf = Buffer.alloc(32);
    if (!_AXValueGetValue(axRect, kAXValueCGRectType, rectBuf)) {
      return { text, editable, endX: null, centerY: null, via: 'range' };
    }
    const x = rectBuf.readDoubleLE(0);
    const y = rectBuf.readDoubleLE(8);
    const w = rectBuf.readDoubleLE(16);
    const h = rectBuf.readDoubleLE(24);
    if (![x, y, w, h].every(Number.isFinite)) return { text, editable, endX: null, centerY: null, via: 'range' };

    return { text, editable, endX: Math.round(x + w), centerY: Math.round(y + h / 2), via: 'range' };
  } catch (e) {
    console.warn('[mac-ax] probe failed:', e && e.message);
    return { unreadable: true };
  } finally {
    _release(axRect); _release(lastCharVal); _release(axRange);
    _release(cfText); _release(focused); _release(sysWide);
    if (_armed && ++_returned >= FUSE_SETTLE_PROBES) { _clearFuse(); _armed = false; }
  }
}

function isAvailable() {
  if (!_init()) return false;
  try { return !!_AXIsProcessTrusted(); } catch { return false; }
}

function noteLaunchOutcome(outcome) {
  try {
    if (outcome && outcome.prevClean === true) { _clearFuse(); _dead = false; }
  } catch {}
}

function focusedWindowTitle() {
  if (!_init() || !_kFocusedApp || !_kFocusedWindow || !_kTitle) return null;
  let sysWide = null, app = null, win = null, title = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    win = _copyAttr(app, _kFocusedWindow);
    if (!win) return null;
    title = _copyAttr(win, _kTitle);
    return title ? (_cfToString(title) || null) : null;
  } catch { return null; }
  finally { _release(title); _release(win); _release(app); _release(sysWide); }
}

function focusedWindowFrame() {
  if (!_init() || !_kFocusedApp || !_kFocusedWindow || !_kPosition || !_kSize) return null;
  let sysWide = null, app = null, win = null, pos = null, size = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    win = _copyAttr(app, _kFocusedWindow);
    if (!win) return null;
    pos = _copyAttr(win, _kPosition);
    size = _copyAttr(win, _kSize);
    if (!pos || !size) return null;
    const pb = Buffer.alloc(16), sb = Buffer.alloc(16);
    if (!_AXValueGetValue(pos, kAXValueCGPointType, pb) || !_AXValueGetValue(size, kAXValueCGSizeType, sb)) return null;
    const f = { x: pb.readDoubleLE(0), y: pb.readDoubleLE(8), w: sb.readDoubleLE(0), h: sb.readDoubleLE(8) };
    return [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0 ? f : null;
  } catch { return null; }
  finally { _release(size); _release(pos); _release(win); _release(app); _release(sysWide); }
}

function frontmostAppName() {
  if (!_init() || !_kFocusedApp || !_kTitle) return null;
  let sysWide = null, app = null, title = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    title = _copyAttr(app, _kTitle);
    return title ? (_cfToString(title) || null) : null;
  } catch { return null; }
  finally { _release(title); _release(app); _release(sysWide); }
}

function frontmostPid() {
  if (!_init() || !_kFocusedApp || !_AXUIElementGetPid) return null;
  let sysWide = null, app = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    const out = [0];
    if (_AXUIElementGetPid(app, out) !== 0) return null;
    const pid = Number(out[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
  finally { _release(app); _release(sysWide); }
}

function textBeforeCaret(max = 500) {
  if (!_init() || !_kStringForRange) return null;
  let sysWide = null, focused = null, axRange = null, want = null, str = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    axRange = _copyAttr(focused, _kSelRange);
    if (!axRange) return null;
    const rangeBuf = Buffer.alloc(16);
    if (!_AXValueGetValue(axRange, kAXValueCFRangeType, rangeBuf)) return null;
    const loc = Number(rangeBuf.readBigInt64LE(0));
    if (!Number.isSafeInteger(loc) || loc < 0) return null;
    if (loc === 0) return '';
    const start = Math.max(0, loc - Math.max(1, max));
    const wantBuf = Buffer.alloc(16);
    wantBuf.writeBigInt64LE(BigInt(start), 0);
    wantBuf.writeBigInt64LE(BigInt(loc - start), 8);
    want = _AXValueCreate(kAXValueCFRangeType, wantBuf);
    if (!want) return null;
    const out = [null];
    if (_AXUIElementCopyParameterizedAttributeValue(focused, _kStringForRange, want, out) !== 0) return null;
    str = out[0] || null;
    if (!str) return null;
    return _cfToString(str);
  } catch { return null; }
  finally { _release(str); _release(want); _release(axRange); _release(focused); _release(sysWide); }
}

function focusedFrame() {
  if (!_init() || !_kPosition || !_kSize) return null;
  let sysWide = null, focused = null, pos = null, size = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    pos = _copyAttr(focused, _kPosition);
    size = _copyAttr(focused, _kSize);
    if (!pos || !size) return null;
    const pb = Buffer.alloc(16), sb = Buffer.alloc(16);
    if (!_AXValueGetValue(pos, kAXValueCGPointType, pb) || !_AXValueGetValue(size, kAXValueCGSizeType, sb)) return null;
    const f = { x: pb.readDoubleLE(0), y: pb.readDoubleLE(8), w: sb.readDoubleLE(0), h: sb.readDoubleLE(8) };
    return [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0 ? f : null;
  } catch { return null; }
  finally { _release(size); _release(pos); _release(focused); _release(sysWide); }
}

function focusedEditable() {
  if (!_init()) return null;
  let sysWide = null, focused = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    return _readEditable(focused);
  } catch { return null; }
  finally { _release(focused); _release(sysWide); }
}

function focusedRole() {
  if (!_init()) return null;
  let sysWide = null, focused = null, roleRef = null, subRef = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    roleRef = _copyAttr(focused, _kRole);
    subRef = _kSubrole ? _copyAttr(focused, _kSubrole) : null;
    return { role: _cfToString(roleRef) || '', subrole: _cfToString(subRef) || '' };
  } catch { return null; }
  finally { _release(subRef); _release(roleRef); _release(focused); _release(sysWide); }
}

function elementAt(x, y) {
  if (!_init()) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let sysWide = null, el = null;
  const refs = [];
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    const out = [null];
    if (_AXUIElementCopyElementAtPosition(sysWide, x, y, out) !== 0) return null;
    el = out[0] || null;
    if (!el) return null;
    const str = (key) => {
      if (!key) return '';
      const r = _copyAttr(el, key);
      if (!r) return '';
      refs.push(r);
      return _cfToString(r) || '';
    };
    return { role: str(_kRole), title: str(_kTitle), description: str(_kDescription) };
  } catch (e) {
    console.warn('[mac-ax] element probe failed:', e && e.message);
    return null;
  } finally {
    for (const r of refs) _release(r);
    _release(el); _release(sysWide);
  }
}

module.exports = { readSelection, isAvailable, noteLaunchOutcome, pointIsTexty, focusedWindowTitle, focusedWindowFrame };
module.exports.focusedEditable = focusedEditable;
module.exports.elementAt = elementAt;
module.exports.focusedRole = focusedRole;
module.exports.frontmostAppName = frontmostAppName;
module.exports.frontmostPid = frontmostPid;
module.exports.textBeforeCaret = textBeforeCaret;
module.exports.focusedFrame = focusedFrame;
