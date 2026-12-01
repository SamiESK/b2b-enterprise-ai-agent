'use strict';

/**
 * winFocus.js — Native Win32 focus capture & restore via koffi.
 *
 * Replaces PowerShell-based GetForegroundWindow / SetForegroundWindow / SendKeys
 * with direct Win32 API calls. Instant, no child processes, not flagged by EDR.
 */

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

  // GUITHREADINFO — used to capture which control has keyboard focus within a window.
  // struct size: cbSize(4) + flags(4) + hwndActive(8) + hwndFocus(8) + hwndCapture(8)
  //            + hwndMenuOwner(8) + hwndMoveSize(8) + hwndCaret(8) + rcCaret(16) = 72 bytes on x64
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
  // keybd_event — older API but more compatible with Electron/Chromium apps
  _keybd_event        = _user32.func('__stdcall', 'keybd_event', 'void', ['uint8', 'uint8', 'uint32', 'uintptr']);
  _GetClassName        = _user32.func('__stdcall', 'GetClassNameW', 'int', ['intptr', 'void *', 'int']);

  _loaded = true;
  return true;
}

/**
 * Capture the current foreground window AND the focused control within it.
 * Returns { hwnd: number, focusedControl: number } or { hwnd: 0, focusedControl: 0 }.
 */
function captureFocus() {
  if (!_init()) return { hwnd: 0, focusedControl: 0 };

  const hwnd = _GetForegroundWindow();
  if (!hwnd) return { hwnd: 0, focusedControl: 0 };

  // Get the thread that owns the foreground window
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

/**
 * Get the Win32 class name of a window handle.
 * Returns a string like "Edit", "Chrome_RenderWidgetHostHWND", etc.
 */
function _getClassName(hwnd) {
  if (!_GetClassName) return '';
  const buf = Buffer.alloc(512);
  const len = _GetClassName(hwnd, buf, 256);
  if (len <= 0) return '';
  return buf.toString('utf16le', 0, len * 2);
}

// Known editable Win32 control class names
const EDITABLE_CLASSES = /^(Edit|RichEdit\w*|TextBox|RICHEDIT\w*|Scintilla|_WwG|_WwB|MozillaWindowClass)$/i;

// Chromium renderer — used by Chrome, Electron (Slack, VS Code, etc.)
// These render their own carets so Windows caret APIs don't detect them.
const CHROMIUM_RENDERER = /Chrome_RenderWidgetHostHWND|Chrome_WidgetWin/i;

/**
 * Check if the currently focused control is editable.
 *
 * Multi-signal detection:
 * 1. Windows caret API (GUI_CARETBLINKING / hwndCaret) — works for native Edit controls
 * 2. Win32 class name — known editable classes (Edit, RichEdit, Scintilla, etc.)
 * 3. Chromium heuristic — if focused control is Chrome_RenderWidgetHostHWND AND
 *    there's a caret rect (rcCaret non-zero), the user is in an editable field.
 *    Chromium sets the IME composition window position via rcCaret even though
 *    it doesn't use the Windows caret API for blinking.
 * 4. Focus depth — if hwndFocus differs from hwndActive, focus is on a child
 *    control, which is more likely an input field than a read-only surface.
 */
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

  // Signal 1: Windows caret is blinking or caret hwnd exists
  if ((gti.flags & 0x01) || gti.hwndCaret) return true;

  const focusHwnd = gti.hwndFocus || hwnd;
  const className = _getClassName(focusHwnd);

  // Signal 2: Known native editable control class
  if (EDITABLE_CLASSES.test(className)) return true;

  // Signal 3: Chromium renderer with an active IME caret position
  // When you're typing in a Chromium text field, it sets rcCaret for IME positioning.
  // When reading (not in a text field), rcCaret is all zeros.
  if (CHROMIUM_RENDERER.test(className)) {
    const hasCaretRect = gti.rcCaretLeft !== 0 || gti.rcCaretTop !== 0 ||
                         gti.rcCaretRight !== 0 || gti.rcCaretBottom !== 0;
    if (hasCaretRect) return true;
  }

  // Signal 4: Focus on a child control in a Chromium window
  // Check the parent window class — if it's Chromium and focus is on a deep child,
  // it's likely an input element (Chromium creates separate hwnds for focused inputs)
  if (gti.hwndFocus && gti.hwndFocus !== gti.hwndActive) {
    const parentClass = _getClassName(gti.hwndActive);
    if (CHROMIUM_RENDERER.test(parentClass) || /Electron/i.test(parentClass)) {
      // Focus moved to a child — more likely to be an input than a static region
      // But this alone isn't conclusive; combine with caret rect
      const hasCaretRect = gti.rcCaretLeft !== 0 || gti.rcCaretTop !== 0;
      if (hasCaretRect) return true;
    }
  }

  return false;
}

/**
 * Get the current foreground window handle (synchronous, instant).
 * Returns a numeric HWND or 0.
 */
function getForegroundWindow() {
  if (!_init()) return 0;
  return _GetForegroundWindow();
}

// sizeof(INPUT) on x64 Windows = 40 bytes:
//   type (DWORD, 4) + padding (4) + union starting at offset 8
//   KEYBDINPUT: wVk(2)+wScan(2)+dwFlags(4)+time(4)+padding(4)+dwExtraInfo(8) = 24 bytes
//   MOUSEINPUT: 32 bytes — largest union member, so total union = 32
//   Total: 8 + 32 = 40 bytes
// On x86 it would be 28 — but Electron on Windows is always x64.
const INPUT_SIZE_X64 = 40;

// Helper: write a keyboard INPUT event into a buffer at the given offset.
// Offsets follow the x64 INPUT/KEYBDINPUT layout (union starts at +8 due to alignment).
// Buffer.alloc zero-initialises, so padding and dwExtraInfo are 0 automatically.
function _writeKeyInput(buf, offset, vk, flags) {
  buf.writeUInt32LE(1, offset);           // type = INPUT_KEYBOARD (1) at +0
  // +4..+7: alignment padding (left as 0)
  buf.writeUInt16LE(vk, offset + 8);      // ki.wVk at +8
  buf.writeUInt16LE(0,  offset + 10);     // ki.wScan at +10
  buf.writeUInt32LE(flags, offset + 12);  // ki.dwFlags at +12
  buf.writeUInt32LE(0,  offset + 16);     // ki.time at +16
  // +20..+23: alignment padding; +24..+31: ki.dwExtraInfo (all 0)
  // +32..+39: extra bytes to match MOUSEINPUT union size (all 0)
}

/**
 * Restore focus to a window (and optionally a specific control within it),
 * then send Ctrl+V.
 *
 * @param {number|string} hwnd  Window handle
 * @param {number|string} focusedControl  Optional: specific control handle within the window
 */
function focusAndPaste(hwnd, focusedControl) {
  if (!_init()) return false;
  const hwndInt = typeof hwnd === 'string' ? parseInt(hwnd, 10) : Number(hwnd);
  if (!hwndInt || isNaN(hwndInt)) return false;
  const ctrlInt = focusedControl ? (typeof focusedControl === 'string' ? parseInt(focusedControl, 10) : Number(focusedControl)) : 0;

  // Attach our thread to the target's input queue so SetForegroundWindow works reliably
  const targetThread = _GetWindowThreadProcessId(hwndInt, null);
  const ourThread = _GetCurrentThreadId();
  const attached = targetThread && targetThread !== ourThread
    ? _AttachThreadInput(ourThread, targetThread, 1)
    : false;

  try {
    _SetForegroundWindow(hwndInt);

    // If we captured the specific focused control, restore focus to it
    if (ctrlInt && ctrlInt !== hwndInt) {
      _SetFocus(ctrlInt);
    }

    // Delay to let the OS process the focus change
    const start = Date.now();
    while (Date.now() - start < 200) { /* spin */ }

    // Send Ctrl+V via SendInput (all 4 events in one call — atomic)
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

/**
 * Bring hwnd to the foreground, then send Ctrl+A + Ctrl+C so the caller can
 * read the focused field's full text from the clipboard.
 * Sends End afterwards to deselect — avoids accidentally overwriting selected text.
 * Returns true on success, false if koffi is unavailable.
 */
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
    // Brief spin so the OS processes the focus change before we send keys
    const t0 = Date.now(); while (Date.now() - t0 < 50) {}

    // Ctrl+A (select all)
    const bufA = Buffer.alloc(INPUT_SIZE_X64 * 4);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 1, VK_A,       0);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 2, VK_A,       KEYEVENTF_KEYUP);
    _writeKeyInput(bufA, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
    _SendInput(4, bufA, INPUT_SIZE_X64);

    // Ctrl+C (copy selected)
    const bufC = Buffer.alloc(INPUT_SIZE_X64 * 4);
    const VK_C = 0x43;
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 1, VK_C,       0);
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 2, VK_C,       KEYEVENTF_KEYUP);
    _writeKeyInput(bufC, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
    _SendInput(4, bufC, INPUT_SIZE_X64);

    // End key — collapse selection so user doesn't accidentally overwrite it
    const bufEnd = Buffer.alloc(INPUT_SIZE_X64 * 2);
    _writeKeyInput(bufEnd, INPUT_SIZE_X64 * 0, VK_END, 0);
    _writeKeyInput(bufEnd, INPUT_SIZE_X64 * 1, VK_END, KEYEVENTF_KEYUP);
    _SendInput(2, bufEnd, INPUT_SIZE_X64);

    return true;
  } finally {
    if (attached) _AttachThreadInput(ourThread, targetThread, 0);
  }
}

/**
 * Send Ctrl+A to the current foreground window (select all in focused field).
 */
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

/**
 * Send a single key press (down + up) to the current foreground window.
 */
function sendKey(vk) {
  if (!_init()) return false;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 2);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, vk, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, vk, KEYEVENTF_KEYUP);
  _SendInput(2, buf, INPUT_SIZE_X64);
  return true;
}

/**
 * Send Ctrl+C to the current foreground window (for copying selected text).
 * No focus change — assumes the target app already has focus.
 */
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

/**
 * Send Ctrl+V to the current foreground window.
 * Used after hiding the strip window (which returns OS focus to the previous app).
 */
function sendCtrlV() {
  if (!_init()) return false;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * 4);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 0, VK_CONTROL, 0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 1, VK_V,       0);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 2, VK_V,       KEYEVENTF_KEYUP);
  _writeKeyInput(buf, INPUT_SIZE_X64 * 3, VK_CONTROL, KEYEVENTF_KEYUP);
  // SendInput returns how many events it injected. 0 with an elevated (admin)
  // foreground window — UIPI blocks keystrokes from non-elevated processes
  // WITHOUT any error dialog. That's the classic "paste did nothing" report;
  // callers use this to keep the text on the clipboard and tell the user.
  const sent = _SendInput(4, buf, INPUT_SIZE_X64);
  return sent === 4;
}

/**
 * Send Ctrl+Z (undo) to the current foreground window.
 */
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

/**
 * Send N Backspace key presses to the current foreground window.
 */
function sendBackspaces(n) {
  if (!_init()) return false;
  const VK_BACK = 0x08;
  const count = Math.max(0, Math.min(n | 0, 500)); // safety cap
  if (!count) return true;
  const buf = Buffer.alloc(INPUT_SIZE_X64 * count * 2);
  for (let i = 0; i < count; i++) {
    _writeKeyInput(buf, INPUT_SIZE_X64 * (i * 2),     VK_BACK, 0);
    _writeKeyInput(buf, INPUT_SIZE_X64 * (i * 2 + 1), VK_BACK, KEYEVENTF_KEYUP);
  }
  _SendInput(count * 2, buf, INPUT_SIZE_X64);
  return true;
}

/**
 * Returns the GetAsyncKeyState value for a virtual key code.
 * Bit 0 (0x0001) is set if the key was pressed since the last call.
 * Bit 15 (0x8000) is set if the key is currently down.
 */
function getAsyncKeyState(vk) {
  if (!_init()) return 0;
  return _GetAsyncKeyState(vk);
}

/**
 * Restore focus to a window (and optionally a specific control) WITHOUT sending any keys.
 */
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

/**
 * Send VK_MEDIA_PLAY_PAUSE (0xB3) — toggles play/pause globally.
 * Works with Spotify, YouTube, Apple Music, VLC, etc.
 */
function sendMediaPlayPause() {
  return sendKey(0xB3);
}

/**
 * Read text before the cursor from the currently focused text field.
 * Uses UIAutomation TextPattern — same API screen readers use.
 * Returns up to ~500 chars of text preceding the cursor, or '' on failure.
 * Async — spawns a single PowerShell process (~200-400ms).
 */
async function readFieldContext() {
  // Signed native helper only (no powershell.exe → not flagged by EDR).
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('field-context', [], { timeout: 2000, maxBuffer: 64 * 1024 });
    if (helper !== null) return helper;
  }
  // No PowerShell fallback — helper-only (EDR safety).
  return '';
}

/**
 * Read the currently selected text in the focused element using UIAutomation.
 * Returns the selected text string, or '' if nothing is selected or not supported.
 * Does not touch the clipboard at all.
 * Async — spawns a PowerShell process (~200-400ms first call, faster on warm system).
 */
async function readSelectedText() {
  // Signed native helper only (no powershell.exe → not flagged by EDR).
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('selected-text', ['4000'], { timeout: 1200, maxBuffer: 32 * 1024 });
    if (helper !== null) return helper;
  }
  // No PowerShell fallback — helper-only (EDR safety).
  return '';
}

/**
 * Screen-pixel rectangle of the END of the current text selection, used to place
 * the QuickDot neatly at the end of the last selected line. Cascade:
 *   1. UIA selection-rect  — last visual line of the selection (Chrome/VS Code/Word/articles)
 *   2. caret-rect          — the caret at the selection's active end (Chromium/Electron, e.g. Discord)
 * Returns { endX, centerY, top, height, source } in PHYSICAL screen pixels, or null.
 */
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

/**
 * Both answers apart, { sel, caret }, for a caller that ranks them among others:
 * QuickDot puts IAccessible2 between them, since the caret is the selection's
 * ACTIVE end (where the mouse let go), which after a drag upward is its start.
 */
async function getSelectionEndRects() {
  if (process.platform !== 'win32') return { sel: null, caret: null };
  const uia = require('./uiaHelper');
  // Run both probes concurrently (each is a separate helper process). Halves the
  // latency vs sequential.
  const [sel, caret] = await Promise.all([
    // selection-rect now scans the foreground window's Document elements for the real
    // selection (Slack/Outlook keep it off the focused element) — a complex tree can
    // take >1s to walk, so give it room rather than timing out and losing the rect.
    uia.run('selection-rect', [], { timeout: 2000, maxBuffer: 256 }).then(o => _parseRect(o, 'selection-rect')).catch(() => null),
    uia.run('caret-rect',     [], { timeout: 1000, maxBuffer: 256 }).then(o => _parseRect(o, 'caret-rect')).catch(() => null),
  ]);
  return { sel, caret };
}

/**
 * Selection-END rect via IAccessible2 / IAccessibleText — the API screen readers use.
 * Works in Chromium/Electron read-only content (Slack/Discord) where UIA exposes no
 * selection. No clipboard, NO cursor — the helper follows the selection's end down to
 * its last character, so placement comes purely from the text (Canvas-style), never
 * the mouse. While the app is still building its accessibility tree (the first
 * selection after it starts) the helper asks again for up to ~0.5 s: hence the timeout.
 */
async function ia2SelectionRect() {
  if (process.platform !== 'win32') return null;
  try {
    const out = await require('./uiaHelper').run('ia2-selrect', [], { timeout: 1800, maxBuffer: 256 });
    return _parseRect(out, 'ia2');
  } catch {}
  return null;
}

/**
 * Locate the END of the highlighted text by searching the document layout for it
 * (TextPattern.FindText). The helper searches the FOCUSED element + foreground
 * Document. Used where the OS exposes no selection (Electron read-only chat).
 * `text` is the selected text; `near` ({x, y}, PHYSICAL px) is where the gesture
 * happened — the double-click, the end of the drag. Chats repeat words and
 * phrases, and the search used to take the LAST occurrence in the conversation,
 * so the dot landed on another message (scripts/quickdot-place-probe.js); with
 * `near` the helper takes the occurrence nearest it.
 */
async function findTextRect(text, near) {
  if (process.platform !== 'win32' || !text) return null;
  // Send a generous tail (~200 chars). The helper extracts the last line and tries
  // progressively shorter suffixes of it, so more material = more chances to match
  // despite whitespace/format differences between the clipboard text and the
  // document's accessibility text (Slack/Discord wrapped paragraphs).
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

/**
 * Reliable editability check for the focused element via UIAutomation.
 *
 * The synchronous Win32 heuristic (caret/class) can't see into a browser's DOM,
 * so it often can't tell a read-only article from an editable web field — both
 * live in the same Chrome_RenderWidgetHostHWND. UIA reads the accessibility tree:
 * an <input>/<textarea>/contenteditable exposes a non-read-only ValuePattern or
 * an Edit control type; a plain article does not.
 *
 * Async (~200-400ms PowerShell). Resolves true (editable), false (not), or null
 * (couldn't determine — caller should keep its own heuristic result).
 */
async function isFocusedControlEditableUIA() {
  // Signed native helper only (returns "1"/"0"/"") — no PowerShell fallback (EDR safety).
  // Returns true (editable), false (NOT editable — authoritative), or null when it
  // couldn't determine (helper unavailable / empty output) so the caller keeps its
  // own heuristic. Crucially '0' → false (not editable), never null — that's what
  // lets the caller DOWNGRADE a heuristic false-positive.
  if (process.platform === 'win32') {
    const helper = await require('./uiaHelper').run('editable', [], { timeout: 1500, maxBuffer: 1024 });
    if (helper === '1') return true;
    if (helper === '0') return false;
  }
  // Indeterminate (no helper / empty) — caller keeps its heuristic result.
  return null;
}

/**
 * True when the foreground window exactly covers an entire display — i.e. a
 * fullscreen-exclusive app (game, fullscreen video). Maximized windows do NOT
 * match (their rect spans the work area, not the full monitor, and on Win10/11
 * carries an invisible border offset). Used to avoid simulating Ctrl+C into
 * games where it can trigger in-game actions.
 */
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
      // bounds are DIP; GetWindowRect is physical pixels.
      const px = { x: Math.round(b.x * s), y: Math.round(b.y * s), w: Math.round(b.width * s), h: Math.round(b.height * s) };
      if (rect.left === px.x && rect.top === px.y &&
          (rect.right - rect.left) === px.w && (rect.bottom - rect.top) === px.h) return true;
    }
  } catch {}
  return false;
}

module.exports = { captureFocus, getForegroundWindow, isFocusedControlEditable, isFocusedControlEditableUIA, isForegroundFullscreen, focusAndPaste, focusWindow, focusAndSelectAll, sendCtrlV, sendCtrlC, sendCtrlA, sendCtrlZ, sendBackspaces, sendKey, sendMediaPlayPause, readFieldContext, readSelectedText, getSelectionEndRect, getSelectionEndRects, ia2SelectionRect, findTextRect, getAsyncKeyState };
