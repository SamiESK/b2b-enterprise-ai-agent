'use strict';


let _koffi, _user32, _kernel32;
let _RECT, _GetWindowRect;
let _GetForegroundWindow, _SetForegroundWindow, _GetWindowThreadProcessId;
let _GetCurrentThreadId, _AttachThreadInput, _SendInput, _SetFocus;
let _GetGUIThreadInfo, _GetAsyncKeyState, _keybd_event, _GetClassName;
let _GUITHREADINFO;
let _loaded = false;

const VK_CONTROL = 0x11;
const VK_V       = 0x56;
const KEYEVENTF_KEYUP = 0x0002;

function _init() {
  if (_loaded) return true;
  try { _koffi = require('koffi'); } catch { return false; }

  _user32  = _koffi.load('user32.dll');
  _kernel32 = _koffi.load('kernel32.dll');

  _GetForegroundWindow      = _user32.func('__stdcall', 'GetForegroundWindow', 'intptr', []);
  _SetForegroundWindow      = _user32.func('__stdcall', 'SetForegroundWindow', 'int', ['intptr']);
  _GetWindowThreadProcessId = _user32.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['intptr', 'void *']);
  _GetCurrentThreadId       = _kernel32.func('__stdcall', 'GetCurrentThreadId', 'uint32', []);
  _AttachThreadInput        = _user32.func('__stdcall', 'AttachThreadInput', 'int', ['uint32', 'uint32', 'int']);
  _SetFocus                 = _user32.func('__stdcall', 'SetFocus', 'intptr', ['intptr']);
  _SendInput                = _user32.func('__stdcall', 'SendInput', 'uint32', ['uint32', 'void *', 'int']);

  _GUITHREADINFO = _koffi.struct('GUITHREADINFO', {
    cbSize:       'uint32',
    flags:        'uint32',
    hwndActive:   'intptr',
    hwndFocus:    'intptr',
    hwndCapture:  'intptr',
    hwndMenuOwner:'intptr',
    hwndMoveSize: 'intptr',
    hwndCaret:    'intptr',
    rcCaretLeft:  'long',
    rcCaretTop:   'long',
    rcCaretRight: 'long',
    rcCaretBottom:'long',
  });

  _GetGUIThreadInfo   = _user32.func('__stdcall', 'GetGUIThreadInfo', 'int', ['uint32', _koffi.inout(_koffi.pointer(_GUITHREADINFO))]);
  _GetAsyncKeyState   = _user32.func('__stdcall', 'GetAsyncKeyState', 'short', ['int']);
  _RECT = _koffi.struct('QM_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
  _GetWindowRect      = _user32.func('__stdcall', 'GetWindowRect', 'int', ['intptr', _koffi.out(_koffi.pointer(_RECT))]);
  _keybd_event        = _user32.func('__stdcall', 'keybd_event', 'void', ['uint8', 'uint8', 'uint32', 'uintptr']);
  _GetClassName        = _user32.func('__stdcall', 'GetClassNameW', 'int', ['intptr', 'void *', 'int']);

  _loaded = true;
  return true;
}

function captureFocus() {
  if (!_init()) return { hwnd: 0, focusedControl: 0 };

  const hwnd = _GetForegroundWindow();
  if (!hwnd) return { hwnd: 0, focusedControl: 0 };

  const threadId = _GetWindowThreadProcessId(hwnd, null);
  let focusedControl = 0;

  if (threadId) {
    const gti = {
      cbSize: _koffi.sizeof(_GUITHREADINFO),
      flags: 0, hwndActive: 0, hwndFocus: 0, hwndCapture: 0,
      hwndMenuOwner: 0, hwndMoveSize: 0, hwndCaret: 0,
      rcCaretLeft: 0, rcCaretTop: 0, rcCaretRight: 0, rcCaretBottom: 0,
    };
    if (_GetGUIThreadInfo(threadId, gti)) {
      focusedControl = gti.hwndFocus || 0;
    }
  }

  return { hwnd, focusedControl };
}

function _getClassName(hwnd) {
  if (!_GetClassName) return '';
  const buf = Buffer.alloc(512);
  const len = _GetClassName(hwnd, buf, 256);
  if (len <= 0) return '';
  return buf.toString('utf16le', 0, len * 2);
}

const EDITABLE_CLASSES = /^(Edit|RichEdit\w*|TextBox|RICHEDIT\w*|Scintilla|_WwG|_WwB|MozillaWindowClass)$/i;

const CHROMIUM_RENDERER = /Chrome_RenderWidgetHostHWND|Chrome_WidgetWin/i;

function isFocusedControlEditable() {
  if (!_init()) return false;
  const hwnd = _GetForegroundWindow();
  if (!hwnd) return false;
  const threadId = _GetWindowThreadProcessId(hwnd, null);
  if (!threadId) return false;
  const gti = {
    cbSize: _koffi.sizeof(_GUITHREADINFO),
    flags: 0, hwndActive: 0, hwndFocus: 0, hwndCapture: 0,
    hwndMenuOwner: 0, hwndMoveSize: 0, hwndCaret: 0,
    rcCaretLeft: 0, rcCaretTop: 0, rcCaretRight: 0, rcCaretBottom: 0,
  };
  if (!_GetGUIThreadInfo(threadId, gti)) return false;

  if ((gti.flags & 0x01) || gti.hwndCaret) return true;

  const focusHwnd = gti.hwndFocus || hwnd;
  const className = _getClassName(focusHwnd);

  if (EDITABLE_CLASSES.test(className)) return true;

  if (CHROMIUM_RENDERER.test(className)) {
    const hasCaretRect = gti.rcCaretLeft !== 0 || gti.rcCaretTop !== 0 ||
                         gti.rcCaretRight !== 0 || gti.rcCaretBottom !== 0;
    if (hasCaretRect) return true;
  }

  if (gti.hwndFocus && gti.hwndFocus !== gti.hwndActive) {
    const parentClass = _getClassName(gti.hwndActive);
    if (CHROMIUM_RENDERER.test(parentClass) || /Electron/i.test(parentClass)) {
      const hasCaretRect = gti.rcCaretLeft !== 0 || gti.rcCaretTop !== 0;
      if (hasCaretRect) return true;
    }
  }

  return false;
}

function getForegroundWindow() {
  if (!_init()) return 0;
  return _GetForegroundWindow();
}

const INPUT_SIZE_X64 = 40;

function _writeKeyInput(buf, offset, vk, flags) {
  buf.writeUInt32LE(1, offset);
  buf.writeUInt16LE(vk, offset + 8);
  buf.writeUInt16LE(0,  offset + 10);
  buf.writeUInt32LE(flags, offset + 12);
  buf.writeUInt32LE(0,  offset + 16);
}

function focusAndPaste(hwnd, focusedControl) {
  if (!_init()) return false;
  const hwndInt = typeof hwnd === 'string' ? parseInt(hwnd, 10) : Number(hwnd);
  if (!hwndInt || isNaN(hwndInt)) return false;
  const ctrlInt = focusedControl ? (typeof focusedControl === 'string' ? parseInt(focusedControl, 10) : Number(focusedControl)) : 0;

  const targetThread = _GetWindowThreadProcessId(hwndInt, null);
  const ourThread = _GetCurrentThreadId();
  const attached = targetThread && targetThread !== ourThread
    ? _AttachThreadInput(ourThread, targetThread, 1)
    : false;

  try {
    _SetForegroundWindow(hwndInt);

    if (ctrlInt && ctrlInt !== hwndInt) {
      _SetFocus(ctrlInt);
    }

    const start = Date.now();
    while (Date.now() - start < 200) { }

    const buf = Buffer.alloc(INPUT_SIZE_X64 * 4);
    _writeKeyInput(buf, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
    _writeKeyInput(buf, INPUT_SIZE_X64 * 1, VK_V,       0);
    _writeKeyInput(buf, INPUT_SIZE_X64 * 2, VK_V,       KEYEVENTF_KEYUP);
    _writeKeyInput(buf, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
    _SendInput(4, buf, INPUT_SIZE_X64);
    return true;
  } finally {
    if (attached) _AttachThreadInput(ourThread, targetThread, 0);
  }
}

function focusAndSelectAll(hwnd) {
  if (!_init()) return false;
  const hwndInt = typeof hwnd === 'string' ? parseInt(hwnd, 10) : Number(hwnd);
  if (!hwndInt || isNaN(hwndInt)) return false;

  const VK_A   = 0x41;
  const VK_END = 0x23;

  const targetThread = _GetWindowThreadProcessId(hwndInt, null);
  const ourThread    = _GetCurrentThreadId();
  const attached     = targetThread && targetThread !== ourThread
    ? _AttachThreadInput(ourThread, targetThread, 1) : false;

  try {
    _SetForegroundWindow(hwndInt);
    const t0 = Date.now(); while (Date.now() - t0 < 50) {}

    const bufA = Buffer.alloc(INPUT_SIZE_X64 * 4);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 1, VK_A,       0);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 2, VK_A,       KEYEVENTF_KEYUP);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
    _SendInput(4, bufA, INPUT_SIZE_X64);

    const bufC = Buffer.alloc(INPUT_SIZE_X64 * 4);
    const VK_C = 0x43;
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 1, VK_C,       0);
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 2, VK_C,       KEYEVENTF_KEYUP);
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
    _SendInput(4, bufC, INPUT_SIZE_X64);

    const bufEnd = Buffer.alloc(INPUT_SIZE_X64 * 2);
    _writeKeyInput(bufEnd, INPUT_SIZE_X64 * 0, VK_END, 0);
    _writeKeyInput(bufEnd, INPUT_SIZE_X64 * 1, VK_END, KEYEVENTF_KEYUP);
    _SendInput(2, bufEnd, INPUT_SIZE_X64);

    return true;
  } finally {
    if (attached) _AttachThreadInput(ourThread, targetThread, 0);
  }
}

function sendCtrlA() {
  if (!_init()) return false;
  const VK_A = 0x41;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 4);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, VK_A,       0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 2, VK_A,       KEYEVENTF_KEYUP);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
  _SendInput(4, buf, INPUT_SIZE_X64);
  return true;
}

function sendKey(vk) {
  if (!_init()) return false;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 2);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, vk, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, vk, KEYEVENTF_KEYUP);
  _SendInput(2, buf, INPUT_SIZE_X64);
  return true;
}

function sendCtrlC() {
  if (!_init()) return false;
  const VK_C = 0x43;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 4);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, VK_C,       0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 2, VK_C,       KEYEVENTF_KEYUP);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
  _SendInput(4, buf, INPUT_SIZE_X64);
  return true;
}

function sendCtrlV() {
  if (!_init()) return false;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 4);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, VK_V,       0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 2, VK_V,       KEYEVENTF_KEYUP);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
  const sent = _SendInput(4, buf, INPUT_SIZE_X64);
  return sent === 4;
}

function sendCtrlZ() {
  if (!_init()) return false;
  const VK_Z = 0x5A;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 4);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, VK_Z,       0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 2, VK_Z,       KEYEVENTF_KEYUP);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
  _SendInput(4, buf, INPUT_SIZE_X64);
  return true;
}

function sendBackspaces(n) {
  if (!_init()) return false;
  const VK_BACK = 0x08;
  const count = Math.max(0, Math.min(n | 0, 500));
  if (!count) return true;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * count * 2);
  for (let i = 0; i < count; i++) {
    _writeKeyInput(buf, INPUT_SIZE_X64 * (i * 2),     VK_BACK, 0);
    _writeKeyInput(buf, INPUT_SIZE_X64 * (i * 2 + 1), VK_BACK, KEYEVENTF_KEYUP);
  }
  _SendInput(count * 2, buf, INPUT_SIZE_X64);
  return true;
}

function getAsyncKeyState(vk) {
  if (!_init()) return 0;
  return _GetAsyncKeyState(vk);
}

function focusWindow(hwnd, focusedControl) {
  if (!_init()) return false;
  const hwndInt = typeof hwnd === 'string' ? parseInt(hwnd, 10) : Number(hwnd);
  if (!hwndInt || isNaN(hwndInt)) return false;
  const ctrlInt = focusedControl ? (typeof focusedControl === 'string' ? parseInt(focusedControl, 10) : Number(focusedControl)) : 0;

  const targetThread = _GetWindowThreadProcessId(hwndInt, null);
  const ourThread = _GetCurrentThreadId();
  const attached = targetThread && targetThread !== ourThread
    ? _AttachThreadInput(ourThread, targetThread, 1)
    : false;

  try {
    _SetForegroundWindow(hwndInt);
    if (ctrlInt && ctrlInt !== hwndInt) _SetFocus(ctrlInt);
    return true;
  } finally {
    if (attached) _AttachThreadInput(ourThread, targetThread, 0);
  }
}

function sendMediaPlayPause() {
  return sendKey(0xB3);
}

async function readFieldContext() {
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('field-context', [], { timeout: 2000, maxBuffer: 64 * 1024 });
    if (helper !== null) return helper;
  }
  return '';
}

async function readSelectedText() {
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('selected-text', ['4000'], { timeout: 1200, maxBuffer: 32 * 1024 });
    if (helper !== null) return helper;
  }
  return '';
}

function _parseRect(out, source) {
  if (!out) return null;
  const p = out.split(',').map(n => parseInt(n, 10));
  if (p.length === 4 && p.every(Number.isFinite) && p[3] > 0) {
    const [left, top, width, height] = p;
    return { endX: left + width, centerY: top + Math.round(height / 2), top, height, source };
  }
  return null;
}

async function getSelectionEndRect() {
  const { sel, caret } = await getSelectionEndRects();
  return sel || caret;
}

async function getSelectionEndRects() {
  if (process.platform !== 'win32') return { sel: null, caret: null };
  const uia = require('./uiaHelper');
  const [sel, caret] = await Promise.all([
    uia.run('selection-rect', [], { timeout: 2000, maxBuffer: 256 }).then(o => _parseRect(o, 'selection-rect')).catch(() => null),
    uia.run('caret-rect',     [], { timeout: 1000, maxBuffer: 256 }).then(o => _parseRect(o, 'caret-rect')).catch(() => null),
  ]);
  return { sel, caret };
}

async function ia2SelectionRect() {
  if (process.platform !== 'win32') return null;
  try {
    const out = await require('./uiaHelper').run('ia2-selrect', [], { timeout: 1800, maxBuffer: 256 });
    return _parseRect(out, 'ia2');
  } catch {}
  return null;
}

async function findTextRect(text, near) {
  if (process.platform !== 'win32' || !text) return null;
  const tail = text.length > 200 ? text.slice(-200) : text;
  const b64 = Buffer.from(tail, 'utf8').toString('base64');
  const args = [b64];
  if (near && Number.isFinite(near.x) && Number.isFinite(near.y)) args.push(String(Math.round(near.x)), String(Math.round(near.y)));
  try {
    const out = await require('./uiaHelper').run('findtext-rect', args, { timeout: 2000, maxBuffer: 256 });
    return _parseRect(out, 'findtext');
  } catch {}
  return null;
}

async function isFocusedControlEditableUIA() {
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('editable', [], { timeout: 1500, maxBuffer: 1024 });
    if (helper === '1') return true;
    if (helper === '0') return false;
  }
  return null;
}

function isForegroundFullscreen() {
  if (!_init()) return false;
  try {
    const hwnd = _GetForegroundWindow();
    if (!hwnd) return false;
    const rect = {};
    if (!_GetWindowRect(hwnd, rect)) return false;
    const { screen } = require('electron');
    for (const d of screen.getAllDisplays()) {
      const b = d.bounds, s = d.scaleFactor || 1;
      const px = { x: Math.round(b.x * s), y: Math.round(b.y * s), w: Math.round(b.width * s), h: Math.round(b.height * s) };
      if (rect.left === px.x && rect.top === px.y &&
          (rect.right - rect.left) === px.w && (rect.bottom - rect.top) === px.h) return true;
    }
  } catch {}
  return false;
}

module.exports = { captureFocus, getForegroundWindow, isFocusedControlEditable, isFocusedControlEditableUIA, isForegroundFullscreen, focusAndPaste, focusWindow, focusAndSelectAll, sendCtrlV, sendCtrlC, sendCtrlA, sendCtrlZ, sendBackspaces, sendKey, sendMediaPlayPause, readFieldContext, readSelectedText, getSelectionEndRect, getSelectionEndRects, ia2SelectionRect, findTextRect, getAsyncKeyState };
