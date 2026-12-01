'use strict';

/**
 * winEnum.js — Enumerate visible windows with their process exe paths via koffi.
 *
 * Replaces the PowerShell Get-Process + QueryFullProcessImageName approach
 * which takes 500ms+ due to PowerShell startup. This runs in <10ms.
 */

const path = require('path');

let _koffi, _user32, _kernel32;
let _IsWindowVisible, _GetWindowTextW, _GetWindowTextLengthW;
let _GetWindowThreadProcessId, _OpenProcess, _QueryFullProcessImageNameW, _CloseHandle;
let _GetClassNameW, _GetWindowLongW, _GetWindowRect;
let _GetWindow, _GetDesktopWindow;
let _loaded = false;

// ── Filter constants ──────────────────────────────────────────────────────────

const GWL_EXSTYLE      = -20;
const GWL_STYLE        = -16;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_NOACTIVATE = 0x08000000;
const WS_MINIMIZE      = 0x20000000; // window is minimized (iconic)

// GetWindow() relationships — used to walk the top-level window list WITHOUT a
// callback (EnumWindows' koffi callback trampoline crashes on Win11 24H2).
const GW_HWNDNEXT = 2;
const GW_CHILD    = 5;

const BLOCKED_CLASS_NAMES = new Set([
  'ApplicationFrameWindow',
  'Windows.UI.Core.CoreWindow',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'Progman',
  'WorkerW',
  'Windows.Internal.Shell.TabProxyWindow',
  'MSCTFIME UI',
  'IME',
  'ForegroundStaging',
  'TaskListThumbnailWnd',
  'TaskListOverlayWnd',
  'NotifyIconOverflowWindow',
  'TopLevelWindowForOverflowXamlIsland',
]);

// Deduplication set — each unique (title, className) pair is only logged once
const _filteredLogDedup = new Set();

function _init() {
  if (_loaded) return true;
  try { _koffi = require('koffi'); } catch { return false; }

  _user32  = _koffi.load('user32.dll');
  _kernel32 = _koffi.load('kernel32.dll');

  _IsWindowVisible = _user32.func('__stdcall', 'IsWindowVisible', 'int', ['intptr']);
  _GetWindowTextLengthW = _user32.func('__stdcall', 'GetWindowTextLengthW', 'int', ['intptr']);
  _GetWindowTextW = _user32.func('__stdcall', 'GetWindowTextW', 'int', ['intptr', 'void *', 'int']);
  _GetWindowThreadProcessId = _user32.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['intptr', 'uint32 *']);

  _OpenProcess = _kernel32.func('__stdcall', 'OpenProcess', 'intptr', ['uint32', 'int', 'uint32']);
  _QueryFullProcessImageNameW = _kernel32.func('__stdcall', 'QueryFullProcessImageNameW', 'int', ['intptr', 'uint32', 'void *', 'uint32 *']);
  _CloseHandle = _kernel32.func('__stdcall', 'CloseHandle', 'int', ['intptr']);

  _GetClassNameW  = _user32.func('__stdcall', 'GetClassNameW', 'int', ['intptr', 'void *', 'int']);
  _GetWindowLongW = _user32.func('__stdcall', 'GetWindowLongW', 'int', ['intptr', 'int']);
  _GetWindowRect  = _user32.func('__stdcall', 'GetWindowRect', 'int', ['intptr', 'void *']);

  // Callback-free window enumeration (replaces EnumWindows + its crashing koffi callback)
  _GetDesktopWindow = _user32.func('__stdcall', 'GetDesktopWindow', 'intptr', []);
  _GetWindow        = _user32.func('__stdcall', 'GetWindow', 'intptr', ['intptr', 'uint32']);

  _loaded = true;
  return true;
}

function _getWindowText(hwnd) {
  const len = _GetWindowTextLengthW(hwnd);
  if (len <= 0) return '';
  const buf = Buffer.alloc((len + 1) * 2); // UTF-16
  _GetWindowTextW(hwnd, buf, len + 1);
  return buf.toString('utf16le').replace(/\0+$/, '');
}

function _getProcessExePath(pid) {
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const hProc = _OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!hProc) return '';
  try {
    const buf = Buffer.alloc(1024 * 2); // UTF-16
    const size = Buffer.alloc(4);
    size.writeUInt32LE(1024, 0);
    if (_QueryFullProcessImageNameW(hProc, 0, buf, size)) {
      return buf.toString('utf16le').replace(/\0+$/, '');
    }
    return '';
  } finally {
    _CloseHandle(hProc);
  }
}

function _getClassName(hwnd) {
  try {
    const buf = Buffer.alloc(256 * 2); // UTF-16
    _GetClassNameW(hwnd, buf, 256);
    return buf.toString('utf16le').replace(/\0+$/, '');
  } catch { return ''; }
}

function _getExStyle(hwnd) {
  try { return _GetWindowLongW(hwnd, GWL_EXSTYLE) >>> 0; } catch { return 0; }
}

function _getWindowRect(hwnd) {
  try {
    const buf = Buffer.alloc(16); // 4 × LONG (4 bytes each): left, top, right, bottom
    _GetWindowRect(hwnd, buf);
    const left   = buf.readInt32LE(0);
    const top    = buf.readInt32LE(4);
    const right  = buf.readInt32LE(8);
    const bottom = buf.readInt32LE(12);
    return { width: right - left, height: bottom - top };
  } catch { return { width: 0, height: 0 }; }
}

/**
 * Enumerate all visible top-level windows with titles.
 * Returns [{ hwnd, exePath, name, title, className, exStyle, width, height }]
 * Overlay/system windows are filtered out before being returned.
 */
function getVisibleWindows() {
  if (!_init()) return [];

  const windows = [];
  const pidBuf = Buffer.alloc(4);

  // ── Phase 1: collect top-level HWNDs WITHOUT a callback ───────────────────
  // EnumWindows requires a koffi-registered callback. Invoking that callback
  // trampoline crashed inside ntdll!KiUserCallbackDispatcher (fixed fault offset
  // 0x164747, 0xC0000005) on Windows 11 24H2 — confirmed by breadcrumbs (the
  // process died between "EnumWindows start" and the first window). Walk the
  // top-level window list iteratively via GetWindow(GW_HWNDNEXT) instead: no
  // callback, no trampoline, no crash. Same set of top-level windows.
  const hwnds = [];
  try {
    let h = _GetWindow(_GetDesktopWindow(), GW_CHILD);
    let guard = 0;
    while (h && guard++ < 10000) {
      hwnds.push(h);
      h = _GetWindow(h, GW_HWNDNEXT);
    }
  } catch (e) {
    console.log('[winEnum] window walk failed:', e.message);
  }

  // ── Phase 2: process each window OUTSIDE the callback ─────────────────────
  for (const hwnd of hwnds) {
    try {
      if (!_IsWindowVisible(hwnd)) continue;

      // Gather metadata for filtering
      const className        = _getClassName(hwnd);
      const exStyle          = _getExStyle(hwnd);
      const { width, height } = _getWindowRect(hwnd);
      const title            = _getWindowText(hwnd);
      // Minimized windows report a 0×0 rect (all coords = -32000) — detect via WS_MINIMIZE
      // so we can skip the size filter for them while still applying all other filters.
      const style       = (() => { try { return _GetWindowLongW(hwnd, GWL_STYLE) >>> 0; } catch { return 0; } })();
      const isMinimized = (style & WS_MINIMIZE) !== 0;

      const _logFiltered = (reason) => {
        const key = `${title}|${className}`;
        if (!_filteredLogDedup.has(key)) {
          _filteredLogDedup.add(key);
          // console.log(`[winEnum] filtered: "${title}" (class=${className}, exStyle=0x${exStyle.toString(16)}, size=${width}x${height}, reason=${reason})`);
        }
      };

      if (BLOCKED_CLASS_NAMES.has(className))                      { _logFiltered('blocked class');              continue; }
      if ((exStyle & WS_EX_TOOLWINDOW) !== 0)                      { _logFiltered('WS_EX_TOOLWINDOW');            continue; }
      if ((exStyle & WS_EX_NOACTIVATE) !== 0 && !title)            { _logFiltered('WS_EX_NOACTIVATE + no title'); continue; }
      if (!isMinimized && (width < 100 || height < 100))           { _logFiltered('too small');                   continue; }

      if (!title) continue;

      _GetWindowThreadProcessId(hwnd, pidBuf);
      const pid = pidBuf.readUInt32LE(0);
      if (!pid) continue;

      const exePath = _getProcessExePath(pid);
      if (!exePath) continue;

      const name = path.basename(exePath, path.extname(exePath));
      windows.push({ hwnd: String(hwnd), exePath, name, title, className, exStyle, width, height });
    } catch {}
  }

  return windows;
}

/**
 * Get the title text of a single window by HWND.
 * @param {number|string} hwnd
 * @returns {string}
 */
function getWindowTitle(hwnd) {
  if (!_init()) return '';
  try { return _getWindowText(parseInt(hwnd, 10)); } catch { return ''; }
}

/**
 * Current foreground app: { hwnd, exePath, name, title } or null.
 * Native replacement for the PowerShell foreground-window watcher — no child
 * process, runs in <1ms. Used by focusTracker's app-tracking poll.
 */
function getForegroundApp() {
  if (!_init()) return null;
  let hwnd = 0;
  try { hwnd = require('./winFocus').getForegroundWindow(); } catch { return null; }
  if (!hwnd) return null;
  try {
    const pidBuf = Buffer.alloc(4);
    _GetWindowThreadProcessId(hwnd, pidBuf);
    const pid = pidBuf.readUInt32LE(0);
    if (!pid) return null;
    const exePath = _getProcessExePath(pid);
    if (!exePath) return null;
    const title = _getWindowText(hwnd);
    const name = path.basename(exePath, path.extname(exePath));
    return { hwnd: String(hwnd), exePath, name, title };
  } catch { return null; }
}

module.exports = { getVisibleWindows, getWindowTitle, getForegroundApp };
