'use strict';


const path = require('path');

let _koffi, _user32, _kernel32;
let _IsWindowVisible, _GetWindowTextW, _GetWindowTextLengthW;
let _GetWindowThreadProcessId, _OpenProcess, _QueryFullProcessImageNameW, _CloseHandle;
let _GetClassNameW, _GetWindowLongW, _GetWindowRect;
let _GetWindow, _GetDesktopWindow;
let _loaded = false;


const GWL_EXSTYLE      = -20;
const GWL_STYLE        = -16;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_NOACTIVATE = 0x08000000;
const WS_MINIMIZE      = 0x20000000;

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

  _GetDesktopWindow = _user32.func('__stdcall', 'GetDesktopWindow', 'intptr', []);
  _GetWindow        = _user32.func('__stdcall', 'GetWindow', 'intptr', ['intptr', 'uint32']);

  _loaded = true;
  return true;
}

function _getWindowText(hwnd) {
  const len = _GetWindowTextLengthW(hwnd);
  if (len <= 0) return '';
  const buf = Buffer.alloc((len + 1) * 2);
  _GetWindowTextW(hwnd, buf, len + 1);
  return buf.toString('utf16le').replace(/\0+$/, '');
}

function _getProcessExePath(pid) {
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const hProc = _OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!hProc) return '';
  try {
    const buf = Buffer.alloc(1024 * 2);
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
    const buf = Buffer.alloc(256 * 2);
    _GetClassNameW(hwnd, buf, 256);
    return buf.toString('utf16le').replace(/\0+$/, '');
  } catch { return ''; }
}

function _getExStyle(hwnd) {
  try { return _GetWindowLongW(hwnd, GWL_EXSTYLE) >>> 0; } catch { return 0; }
}

function _getWindowRect(hwnd) {
  try {
    const buf = Buffer.alloc(16);
    _GetWindowRect(hwnd, buf);
    const left   = buf.readInt32LE(0);
    const top    = buf.readInt32LE(4);
    const right  = buf.readInt32LE(8);
    const bottom = buf.readInt32LE(12);
    return { width: right - left, height: bottom - top };
  } catch { return { width: 0, height: 0 }; }
}

function getVisibleWindows() {
  if (!_init()) return [];

  const windows = [];
  const pidBuf = Buffer.alloc(4);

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

  for (const hwnd of hwnds) {
    try {
      if (!_IsWindowVisible(hwnd)) continue;

      const className        = _getClassName(hwnd);
      const exStyle          = _getExStyle(hwnd);
      const { width, height } = _getWindowRect(hwnd);
      const title            = _getWindowText(hwnd);
      const style       = (() => { try { return _GetWindowLongW(hwnd, GWL_STYLE) >>> 0; } catch { return 0; } })();
      const isMinimized = (style & WS_MINIMIZE) !== 0;

      const _logFiltered = (reason) => {
        const key = `${title}|${className}`;
        if (!_filteredLogDedup.has(key)) {
          _filteredLogDedup.add(key);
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

function getWindowTitle(hwnd) {
  if (!_init()) return '';
  try { return _getWindowText(parseInt(hwnd, 10)); } catch { return ''; }
}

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
