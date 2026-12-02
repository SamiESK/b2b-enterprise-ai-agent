'use strict';


const { ipcMain, BrowserWindow, screen, clipboard, globalShortcut } = require('electron');
const path = require('path');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');
const backdrop = require('../lib/backdrop');
const { dotCentre, watchDotHover } = require('../lib/quickDotHover');
const { implausibleEnd, firstPlausible, dragEnd, macSelectionEnd } = require('../lib/quickDotPlace');
const { buildTransformCommand, readTransformResult } = require('../lib/transformCommand');
const { createPromptSave } = require('../lib/quickdotPromptSave');
const _isMac = process.platform === 'darwin';

const _DOT_GLASS_RADIUS = 10;
function _reshapeDotGlass() {
  const win = state.magicDotWindow;
  if (!_isMac || !win || win.isDestroyed()) return;
  if (!backdrop.isNativeShape(win)) return;
  try { backdrop.setShape(win, { x: 0, y: 0, radius: _DOT_GLASS_RADIUS }); } catch {}
}

function _setMagicDotGlass(on) {
  const win = state.magicDotWindow;
  if (!win || win.isDestroyed()) return;
  try {
    if (_isMac) {
      if (on) {
        let attached = null;
        if (!backdrop.isNativeShape(win)) {
          attached = backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: _DOT_GLASS_RADIUS } });
        }
        const mat = backdrop.setMaterial(win, 'acrylic');
        const tinted = backdrop.applyNativeTint(win);
        if ((attached && attached.ok === false) || (mat && mat.ok === false) || !tinted) {
          console.warn('[quickdot] glass:', JSON.stringify({ attach: attached, material: mat, tinted }));
        }
        _reshapeDotGlass();
      } else if (backdrop.isNativeShape(win)) {
        backdrop.setMaterial(win, 'none');
      }
      return;
    }
    if (on) windowManager.applyAcrylic(win);
    else windowManager.clearAcrylic(win);
  } catch (_e) { }
}

const MAGIC_DOT_ENABLED = process.env.MAGIC_DOT_ENABLED !== 'false';
const MIN_SELECTION_LENGTH = 1;
const SELECTION_DELAY_MS   = 200;
const DOT_W = 300, DOT_H = 500;

const DEFAULT_QUICKDOT_PROMPTS = require('../lib/quickdotDefaults').DEFAULT_PROMPTS.map((p) => ({
  id: p.id, name: p.name, description: p.description, shortcut: p.shortcut, prompt: p.prompt,
  isBuiltin: true, settings: p.settings, kind: (p.settings && p.settings.kind) || 'replace',
}));
function _retireCachedPresets(store) {
  try {
    const list = store.get('quickDotPrompts', null);
    if (!Array.isArray(list)) return;
    const plan = require('../lib/quickdotDefaults').planRetirement(list);
    if (!plan.length) return;
    const next = list.map((p) => {
      const hit = plan.find((x) => x.from === p);
      if (!hit) return p;
      const d = DEFAULT_QUICKDOT_PROMPTS.find((q) => q.id === hit.to.id);
      return { ...d, shortcut: p.shortcut, position: p.position };
    });
    store.set('quickDotPrompts', next);
    console.log(`[quickdot] presets: ${plan.map((x) => `${x.from.name} → ${x.to.name}`).join(', ')}`);
  } catch {}
}

let _selectionTimer = null;
let _scrollRetrackTimer = null;
let _scrollWatch = false;
let _lastSelectionText = '';
let _activeSelectionText = '';
let _activeSelectionHtml = '';
let _activeSelectionHtmlText = null;
let _lastResultRich = false;
let _targetHwnd = null;
let _mouseupHwnd = null;
let _isEditable = false;
let _editableOverride = null;
let _dotExpanded = false;
let _dotCorner = null;
let _dotHovered = false;
let _dotRunning = false;
let _sourceIsOwnWindow = false;
let _checkBusy = false;
let _fadeOutTimer = null;
let _pendingSelectionRead = false;

function _checkMacEditable() {
  _editablePromise = new Promise((resolve) => {
    try {
      console.log('[magic-dot] editability: probing focused element via osascript…');
      require('child_process').exec(
        [
          `osascript`,
          `-e 'tell application "System Events"'`,
          `-e 'set theRole to ""'`,
          `-e 'set valSet to "false"'`,
          `-e 'set selTxt to ""'`,
          `-e 'try'`,
          `-e 'set fe to value of attribute "AXFocusedUIElement" of (first application process whose frontmost is true)'`,
          `-e 'try'`,
          `-e 'set theRole to (value of attribute "AXRole" of fe) as text'`,
          `-e 'end try'`,
          `-e 'try'`,
          `-e 'set valSet to (settable of attribute "AXValue" of fe) as text'`,
          `-e 'end try'`,
          `-e 'try'`,
          `-e 'set selTxt to (value of attribute "AXSelectedText" of fe) as text'`,
          `-e 'end try'`,
          `-e 'end try'`,
          `-e 'return theRole & "|" & valSet & "|" & selTxt'`,
          `-e 'end tell'`,
        ].join(' '),
        { timeout: 1500 },
        (err, stdout, stderr) => {
          try {
            if (err) {
              console.log(`[magic-dot] editability osascript ERROR: ${err.message} · stderr="${(stderr || '').trim()}"`);
              return;
            }
            const out = (stdout || '').trim();
            const parts = out.split('|');
            const role = parts[0] || '';
            const valSettable = /true/i.test(parts[1] || '');
            const selText = parts.slice(2).join('|');
            _isEditable = _editableOverride !== null ? _editableOverride : (valSettable && selText.length > 0);
            console.log(`[magic-dot] macOS editability: ${_isEditable} (role="${role}", settable=${valSettable}, selLen=${selText.length})`);
          } finally { resolve(_isEditable); }
        }
      );
    } catch (e) { console.log(`[magic-dot] editability threw: ${e && e.message}`); resolve(_isEditable); }
  });
  return _editablePromise;
}
function _selectionForModel() {
  const html = _activeSelectionHtmlText === _activeSelectionText ? _activeSelectionHtml : '';
  try { return require('../lib/richText').selectionForModel(_activeSelectionText, html); }
  catch { return { text: _activeSelectionText, rich: false }; }
}
function _writeResultToClipboard(text) {
  try {
    const f = require('../lib/richText').clipboardFlavours(text, { rich: _lastResultRich });
    if (f.html) { clipboard.write(f); return 'rich'; }
  } catch {}
  clipboard.writeText(text);
  return 'plain';
}
const GOOGLE_CANVAS_TITLE = /\bGoogle (?:Docs|Sheets|Slides)\b/;
function _isGoogleCanvasEditor() {
  try {
    const t = require('../lib/macSelection').focusedWindowTitle();
    return !!t && GOOGLE_CANVAS_TITLE.test(t);
  } catch { return false; }
}
function _endContext(source) {
  let win = null;
  if (_isMac) {
    try {
      const f = require('../lib/macSelection').focusedWindowFrame();
      if (f) win = { x: f.x, y: f.y, width: f.w, height: f.h };
    } catch {}
  }
  let displays = null;
  try {
    displays = screen.getAllDisplays().map(({ bounds }) =>
      (!_isMac && typeof screen.dipToScreenRect === 'function') ? screen.dipToScreenRect(null, bounds) : bounds);
  } catch {}
  return { source, bounds: _selectionBounds, gesture: _gesturePoint, displays, window: win };
}
function _implausibleEnd(x, y, source) {
  return implausibleEnd({ x, y }, _endContext(source));
}
let _mousedownPos = null;
let _selectionAnchor = null;
let _selectionBounds = null;
let _selectionEndPoint = null;
let _gesturePoint = null;
let _dragFrom = null;
let _editablePromise = null;
let _lastClickTime = 0;
let _lastClickPos  = null;
let _lastClipboardProbeTime = 0;
let _resizeAnim = null;
let _fadeInTimer = null;
let _dotHoverWatch = null;

const _EASE_OUT_CUBIC = (t) => 1 - Math.pow(1 - t, 3);
function _animateResize(win, targetY, targetH, duration = 180) {
  if (_resizeAnim) { clearInterval(_resizeAnim); _resizeAnim = null; }
  const start = win.getBounds();
  const dY = targetY - start.y, dH = targetH - start.height;
  if (Math.abs(dY) < 1 && Math.abs(dH) < 1) return;
  const t0 = Date.now();
  _resizeAnim = setInterval(() => {
    if (win.isDestroyed()) { clearInterval(_resizeAnim); _resizeAnim = null; return; }
    const t = Math.min(1, (Date.now() - t0) / duration);
    const e = _EASE_OUT_CUBIC(t);
    try {
      win.setBounds({
        x: start.x,
        y: Math.round(start.y + dY * e),
        width: start.width,
        height: Math.round(start.height + dH * e),
      });
    } catch {}
    _reshapeDotGlass();
    if (t >= 1) { clearInterval(_resizeAnim); _resizeAnim = null; }
  }, 16);
}

function _fadeIn(win, duration = 160) {
  if (_fadeInTimer) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
  const t0 = Date.now();
  try { win.setOpacity(0); } catch {}
  _fadeInTimer = setInterval(() => {
    if (win.isDestroyed()) { clearInterval(_fadeInTimer); _fadeInTimer = null; return; }
    const t = Math.min(1, (Date.now() - t0) / duration);
    try { win.setOpacity(t); } catch {}
    if (t >= 1) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
  }, 16);
}

function registerPromptList({ store, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI, onChange = () => {} }) {
  async function syncPromptsFromServer() {
    try {
      const prompts = await getQuickDotPromptsAPI();
      store.set('quickDotPrompts', prompts);
      return prompts;
    } catch {
      return store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    }
  }

  ipcMain.handle('quickdot:get-prompts', () => syncPromptsFromServer());

  const promptSave = createPromptSave({
    store,
    defaults: DEFAULT_QUICKDOT_PROMPTS,
    saveApi: saveQuickDotPromptAPI,
    deleteApi: deleteQuickDotPromptAPI,
    onChange: () => onChange(),
    log: (...a) => console.error(...a),
  });
  ipcMain.handle('quickdot:save-prompt', async (_, prompt) => (await promptSave.save(prompt)).prompts);
  ipcMain.handle('quickdot:save-prompt-checked', (_, prompt) => promptSave.save(prompt));
  ipcMain.handle('quickdot:delete-prompt', (_, { id }) => promptSave.remove(id));

  ipcMain.handle('quickdot:reset-prompts', async () => {
    store.set('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    try {
      const serverPrompts = await resetQuickDotPromptsAPI();
      store.set('quickDotPrompts', serverPrompts);
      return serverPrompts;
    } catch (err) {
      console.error('[quickdot] Failed to reset on server:', err.message);
      return DEFAULT_QUICKDOT_PROMPTS;
    }
  });

  return { syncPromptsFromServer };
}

function register(deps) {
  const { store, streamAICommand, streamQuickDot, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI } = deps;
  const _policy = require('../lib/companyPolicy');
  const _runStream = streamQuickDot || streamAICommand;
  _retireCachedPresets(store);

  let _afterPromptChange = () => {};
  const { syncPromptsFromServer } = registerPromptList({
    store, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI,
    onChange: () => _afterPromptChange(),
  });

  if (!MAGIC_DOT_ENABLED) return;
  if (!require('../lib/companyFeatures').has('quickDot')) {
    console.log('[quickdot] this app has no MagicDot: only the prompt list, for Notes\' transforms');
    return;
  }
  _afterPromptChange = () => _registerQuickDotShortcuts();


  const { uIOhook } = require('uiohook-napi');
  const MIN_DRAG_PX = 8;

  uIOhook.on('mousedown', (e) => {
    if (e.button === 1) {
      _mousedownPos = { x: e.x, y: e.y };
    }
  });

  const MODIFIER_KEYCODES = new Set([
    29, 97,
    56, 100,
    42, 54,
    3675, 3676,
  ]);
  const VC_A = 30;
  const CTRL_CODES = new Set([29, 3613]);
  const ALT_CODES  = new Set([56, 3640]);
  const META_CODES = new Set([3675, 3676]);
  let _ctrlDown = false, _altDown = false, _metaDown = false;
  uIOhook.on('keyup', (e) => {
    if (CTRL_CODES.has(e.keycode)) _ctrlDown = false;
    if (ALT_CODES.has(e.keycode))  _altDown = false;
    if (META_CODES.has(e.keycode)) _metaDown = false;
  });

  function _onSelectAllSummon() {
    if (!MAGIC_DOT_ENABLED || !_policy.isOn('magicDot')) return;
    if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
    if (state.floatingPillRecording || state.meetingRecording || state.shortcutCaptureActive) return;
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed() && state.miniStripWindow.isFocused()) return;

    _isEditable = false;
    _editableOverride = null;
    _mouseupHwnd = null;
    if (process.platform === 'win32') {
      try {
        const wf = require('../lib/winFocus');
        const focus = wf.captureFocus();
        _mouseupHwnd = focus.hwnd;
        _isEditable = wf.isFocusedControlEditable ? wf.isFocusedControlEditable() : false;
      } catch {}
    } else if (process.platform === 'darwin') {
      _checkMacEditable();
    }

    const cur = screen.getCursorScreenPoint();
    _selectionBounds = null;
    _gesturePoint = { x: cur.x, y: cur.y };
    _dragFrom = null;
    _selectionAnchor = { x: cur.x + 8, y: cur.y + 4 };

    if (_selectionTimer) clearTimeout(_selectionTimer);
    _selectionTimer = setTimeout(() => _checkSelection('ctrla'), SELECTION_DELAY_MS);
  }

  let _keyDismissTimer = null;
  uIOhook.on('keydown', (e) => {
    if (CTRL_CODES.has(e.keycode)) _ctrlDown = true;
    if (ALT_CODES.has(e.keycode))  _altDown = true;
    if (META_CODES.has(e.keycode)) _metaDown = true;
    const selectAllDown = _isMac ? _metaDown : _ctrlDown;
    if (selectAllDown && !_altDown && e.keycode === VC_A) {
      console.log(`[magic-dot] ${_isMac ? 'Cmd' : 'Ctrl'}+A detected → summon`);
      _onSelectAllSummon();
      return;
    }

    if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
    if (MODIFIER_KEYCODES.has(e.keycode)) return;
    _scrollWatch = false;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      if (_keyDismissTimer) clearTimeout(_keyDismissTimer);
      _keyDismissTimer = setTimeout(() => {
        _keyDismissTimer = null;
        if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
        if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
          _fadeOutAndClose();
        }
      }, 150);
    }
  });

  uIOhook.on('mouseup', (e) => {
    if (e.button !== 1) return;
    if (state.floatingPillRecording || state.meetingRecording || state.shortcutCaptureActive) return;
    if (!_policy.isOn('magicDot')) return;

    const downPos = _mousedownPos;
    _mousedownPos = null;
    const dx = downPos ? Math.abs(e.x - downPos.x) : 0;
    const dy = downPos ? Math.abs(e.y - downPos.y) : 0;
    const wasDrag = dx > MIN_DRAG_PX || dy > MIN_DRAG_PX;

    const now = Date.now();
    const isDoubleClick = _lastClickPos &&
      Math.abs(e.x - _lastClickPos.x) < 8 && Math.abs(e.y - _lastClickPos.y) < 8 &&
      now - _lastClickTime < 400;
    _lastClickTime = now;
    _lastClickPos = { x: e.x, y: e.y };

    const mightHaveSelection = wasDrag || isDoubleClick;

    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      try {
        const bounds = state.magicDotWindow.getBounds();
        const cursor = screen.getCursorScreenPoint();
        let inside;
        if (_dotExpanded) {
          inside = cursor.x >= bounds.x && cursor.x <= bounds.x + bounds.width &&
                   cursor.y >= bounds.y && cursor.y <= bounds.y + bounds.height;
        } else {
          const R = 30;
          const c = dotCentre(bounds, _dotCorner);
          inside = Math.abs(cursor.x - c.x) <= R && Math.abs(cursor.y - c.y) <= R;
        }
        if (inside) return;
        _fadeOutAndClose();
      } catch {
        _dismissDot();
      }
      if (!mightHaveSelection) return;
    } else if (!mightHaveSelection) {
      _scrollWatch = false;
      return;
    }

    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed() && state.miniStripWindow.isFocused()) return;

    _isEditable = false;
    _editableOverride = null;
    _mouseupHwnd = null;
    if (process.platform === 'win32') {
      try {
        const wf = require('../lib/winFocus');
        const focus = wf.captureFocus();
        _mouseupHwnd = focus.hwnd;
        _isEditable = wf.isFocusedControlEditable ? wf.isFocusedControlEditable() : false;
        console.log(`[magic-dot] editability: ${_isEditable} (hwnd=${_mouseupHwnd}, focusedCtrl=${focus.focusedControl})`);
      } catch {}
    } else if (process.platform === 'darwin') {
      _checkMacEditable();
    }

    _gesturePoint = { x: e.x, y: e.y };
    _dragFrom = downPos ? { x: downPos.x, y: downPos.y } : null;
    if (downPos) {
      const upPos   = { x: e.x, y: e.y };
      const leftX   = Math.min(downPos.x, upPos.x);
      const rightX  = Math.max(downPos.x, upPos.x);
      const topY    = Math.min(downPos.y, upPos.y);
      const bottomY = Math.max(downPos.y, upPos.y);
      _selectionBounds = { leftX, rightX, topY, bottomY };
      _selectionAnchor = { x: rightX + 8, y: bottomY + 4 };
    } else {
      _selectionBounds = null;
      _selectionAnchor = { x: e.x + 8, y: e.y + 4 };
    }

    if (_selectionTimer) clearTimeout(_selectionTimer);
    _selectionTimer = setTimeout(_checkSelection, SELECTION_DELAY_MS);
  });

  uIOhook.on('wheel', () => {
    if (!_policy.isOn('magicDot')) return;
    if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
    const win = state.magicDotWindow;
    const hasDot = win && !win.isDestroyed();
    if (!hasDot && !_scrollWatch && !_scrollRetrackTimer) return;
    if (hasDot) {
      if (_fadeInTimer) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
      try { win.setOpacity(0); win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
    }
    _scrollWatch = true;
    if (_scrollRetrackTimer) clearTimeout(_scrollRetrackTimer);
    _scrollRetrackTimer = setTimeout(() => {
      _scrollRetrackTimer = null;
      if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
      _checkSelection('scroll');
    }, 180);
  });

  async function _checkSelection(source) {
    if (_checkBusy) { if (source === 'ctrla') console.log('[magic-dot] Cmd+A: a selection check is already running — skipped'); return; }
    _checkBusy = true;
    const _t0 = Date.now();
    try {
      _targetHwnd = _mouseupHwnd || state.lastFocusedApp?.hwnd || null;
      _pendingSelectionRead = true;
      const wf = process.platform === 'win32' ? require('../lib/winFocus') : null;
      const _toDip = (pt) => (typeof screen.screenToDipPoint === 'function') ? screen.screenToDipPoint(pt) : pt;

      _editablePromise = (async () => {
        let v = _isEditable;
        if (wf && wf.isFocusedControlEditableUIA) {
          try { const u = await wf.isFocusedControlEditableUIA(); if (u === true) v = true; else if (u === false) v = false; } catch {}
        }
        _isEditable = v;
        return v;
      })();

      let endRect = null;
      if (wf) {
        const [os, ia2Rect] = await Promise.all([
          wf.getSelectionEndRects ? wf.getSelectionEndRects().catch(() => ({})) : {},
          wf.ia2SelectionRect ? wf.ia2SelectionRect().catch(() => null) : null,
        ]);
        const asEnd = (r) => (r ? { end: { x: r.endX, y: r.centerY }, via: r.source, rect: r } : null);
        const { pick, rejected } = firstPlausible([asEnd(os.sel), asEnd(ia2Rect), asEnd(os.caret)], _endContext(source));
        for (const r of rejected) console.log(`[magic-dot] ${r.via} end point ${r.why} — not used`);
        endRect = pick ? pick.rect : null;

        if (source === 'ctrla') { try { await _editablePromise; } catch {} }
        const allowClipboard = source !== 'scroll' && (source !== 'ctrla' || _isEditable);
        if (!endRect && allowClipboard && wf.findTextRect) {
          const text = await _readSelectedText();
          if (text && text.length >= MIN_SELECTION_LENGTH) {
            _activeSelectionText = text; _pendingSelectionRead = false;
            const found = await wf.findTextRect(text, source === 'ctrla' ? null : _gesturePoint);
            const why = found && _implausibleEnd(found.endX, found.centerY, source);
            if (why) console.log(`[magic-dot] findtext end point ${why} — not used`);
            endRect = why ? null : found;
          }
        }
      }

      let macSelected = false;
      let _axUnreadable = false;
      if (_isMac && !endRect && source !== 'scroll') {
        let ax = { unreadable: true };
        try { ax = require('../lib/macSelection').readSelection(); } catch { ax = { unreadable: true }; }
        if (ax && ax.unreadable) {
          _axUnreadable = true;
        } else if (ax && ax.text && ax.text.length >= MIN_SELECTION_LENGTH) {
          _activeSelectionText = ax.text;
          _activeSelectionHtml = '';
          _pendingSelectionRead = false;
          macSelected = true;
          if (typeof ax.editable === 'boolean') {
            _isEditable = ax.editable;
            _editablePromise = Promise.resolve(_isEditable);
            console.log(`[magic-dot] macOS editability: ${_isEditable} (via AX)`);
          }
          const end = macSelectionEnd(ax, { source, from: _dragFrom, to: _gesturePoint, window: _endContext(source).window });
          if (end) endRect = { endX: end.x, centerY: end.y, source: end.via };
        }
      }

      const _gCanvas = _isMac && source !== 'scroll' && !!_gesturePoint && _isGoogleCanvasEditor();
      if (_isMac && source === 'ctrla' && !_gCanvas) {
        let _t = null;
        try { _t = require('../lib/macSelection').focusedWindowTitle(); } catch {}
        console.log(`[magic-dot] Cmd+A: not a Google canvas editor (window "${_t == null ? '(unreadable)' : String(_t).slice(0, 60)}")`);
      }
      if (_gCanvas) {
        const _g = dragEnd(_dragFrom, _gesturePoint);
        endRect = { endX: _g.x, centerY: _g.y, source: 'gesture' };
        _activeSelectionText = '';
        _pendingSelectionRead = true;
        macSelected = true;
        _editableOverride = true;
        _isEditable = true;
        _editablePromise = Promise.resolve(true);
        console.log(`[magic-dot] Google canvas editor — dot at the ${source === 'ctrla' ? 'cursor' : 'mouse release'}, text read when an action is picked`);
      } else if (_isMac && endRect && (endRect.source === 'ax' || endRect.source === 'box-corner')) {
        const why = _implausibleEnd(endRect.endX, endRect.centerY, source);
        if (why) {
          console.log(`[magic-dot] AX end point ${why} — placing by the gesture`);
          endRect = null;
        }
      }

      // ── FALLBACK: gesture-placed dot, NO clipboard at highlight time ──────
      let _pointHasText = null;
      if (_isMac && !macSelected && !endRect && _axUnreadable && _gesturePoint) {
        const probe = [_gesturePoint];
        if (_selectionBounds) {
          probe.push({ x: _selectionBounds.leftX, y: _selectionBounds.topY });
          probe.push({ x: _selectionBounds.rightX, y: _selectionBounds.bottomY });
        }
        try {
          const ax = require('../lib/macSelection');
          const answers = probe.map((p) => ax.pointIsTexty(p.x, p.y));
          if (answers.some((a) => a === true)) _pointHasText = true;
          else if (answers.some((a) => a === false)) _pointHasText = false;
        } catch {}
        if (_pointHasText !== true) {
          console.log(`[magic-dot] no dot — no selectable text at the gesture (${_pointHasText === false ? 'non-text target' : 'AX could not read — check Accessibility grant'})`);
        }
      }
      if (_isMac && !macSelected && !endRect && source !== 'scroll' && _axUnreadable && _gesturePoint
          && _pointHasText === true) {
        const _g = dragEnd(_dragFrom, _gesturePoint);
        endRect = { endX: _g.x, centerY: _g.y, source: 'gesture' };
        _activeSelectionText = '';
        _pendingSelectionRead = true;
        macSelected = true;
        _checkMacEditable();
      }

      if (!endRect && !macSelected) {
        if (_isMac && source === 'ctrla') console.log('[magic-dot] Cmd+A: no selection found — no dot');
        if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) _dismissDot();
        if (source === 'scroll') _scrollWatch = true;
        return;
      }

      const allPrompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
      if (!allPrompts.length) { console.log('[magic-dot] No presets — hiding dot'); return; }

      if (endRect) {
        const dip = _toDip({ x: endRect.endX, y: endRect.centerY });
        _selectionEndPoint = { x: Math.round(dip.x), centerY: Math.round(dip.y) };
      } else {
        _selectionEndPoint = null;
      }

      console.log(`[magic-dot] show dot in ${Date.now() - _t0}ms (source=${source || 'mouse'} via=${endRect ? endRect.source : 'gesture'} endPt=${endRect ? 'yes' : 'no'}) presets=${allPrompts.length}`);
      _showDot(_activeSelectionText || '', { offscreenGuard: source === 'scroll' });
    } finally {
      _checkBusy = false;
    }
  }

  async function _readSelectedTextUIAOnly() {
    if (process.platform === 'win32') {
      try {
        const { readSelectedText } = require('../lib/winFocus');
        const text = await readSelectedText();
        if (text) return text;
      } catch {}
    }
    return '';
  }

  // Fallback: simulate Ctrl+C and poll clipboard (covers apps without TextPattern support)
  async function _readSelectedText(opts) {
    if (process.platform === 'win32') {
      try {
        const { readSelectedText } = require('../lib/winFocus');
        const text = await readSelectedText();
        if (text) return text;
      } catch {}
      // Fallback: clipboard approach
      return _readSelectionViaClipboard(opts);
    } else if (process.platform === 'darwin') {
      return _readSelectionViaClipboard(opts);
    }
    return '';
  }

  const _CLIPBOARD_SKIP_APPS = /snipping\s*tool|snippingtool|screenshot|snip\s*&\s*sketch|greenshot|sharex|lightshot|screenclip/i;

  async function _readSelectionViaClipboard(opts) {
    const deliberate = !!(opts && opts.deliberate);
    if (!deliberate && state.userClipboardActive) { console.log(`[clipboard] magicDot SKIPPED — user clipboard active`); return ''; }
    if (state.clipboardBusy) { console.log(`[clipboard] magicDot SKIPPED — clipboard busy`); return ''; }
    const now = Date.now();
    if (!deliberate) {
      if (now - _lastClipboardProbeTime < 3000) { return ''; }
      _lastClipboardProbeTime = now;
    }

    const _lfa = state.lastFocusedApp;
    const recentApp = state.recentApps?.[0];
    const focusedApp = _lfa?.name || _lfa?.title || _lfa?.displayName || recentApp?.name || recentApp?.displayName || recentApp?.title || '';
    console.log(`[clipboard] magicDot skip check: focusedApp="${focusedApp}"`);
    if (_CLIPBOARD_SKIP_APPS.test(focusedApp)) { console.log(`[clipboard] magicDot SKIPPED — matched skip list`); return ''; }

    if (process.platform === 'win32') {
      try {
        if (require('../lib/winFocus').isForegroundFullscreen()) {
          console.log('[clipboard] magicDot SKIPPED — fullscreen app');
          return '';
        }
      } catch {}
    }

    state.clipboardBusy = true;
    const saved = clipboard.readText() || '';
    let savedHtml = '';
    try { savedHtml = clipboard.readHTML() || ''; } catch {}
    _activeSelectionHtml = '';
    console.log(`[clipboard] magicDot._readSelectionViaClipboard: saving clipboard, simulating Ctrl+C`);
    try {
      clipboard.clear();
      if (process.platform === 'win32') {
        try { require('../lib/winFocus').sendCtrlC(); } catch { return ''; }
      } else if (process.platform === 'darwin') {
        await new Promise(resolve =>
          require('child_process').exec(
            `osascript -e 'tell application "System Events" to keystroke "c" using command down'`,
            { timeout: 1000 }, resolve
          )
        );
      }
      let text = '';
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 50));
        text = clipboard.readText().trim();
        if (text) break;
      }
      if (text) { try { _activeSelectionHtml = clipboard.readHTML() || ''; } catch { _activeSelectionHtml = ''; } }
      _activeSelectionHtmlText = text || null;
      console.log(`[clipboard] magicDot._readSelectionViaClipboard: got "${text.slice(0, 40)}..." (${text.length} chars${_activeSelectionHtml ? ', with formatting' : ''})`);
      const currentClip = clipboard.readText().trim();
      if (!currentClip || currentClip === text) {
        if (savedHtml) clipboard.write({ text: saved, html: savedHtml });
        else clipboard.writeText(saved);
      } else {
        console.log(`[clipboard] magicDot: clipboard modified externally — skipping restore`);
      }
      return text;
    } finally {
      state.clipboardBusy = false;
      console.log(`[clipboard] magicDot._readSelectionViaClipboard: done`);
    }
  }


  function _computeDotPosition(offscreenGuard) {
    const cursor = screen.getCursorScreenPoint();
    let x, y, flip = false, flipx = false;

    if (_selectionEndPoint) {
      const { x: endX, centerY } = _selectionEndPoint;
      const _disp = screen.getDisplayNearestPoint({ x: endX, y: centerY });
      const _b = _disp.bounds;
      if (offscreenGuard &&
          (endX < _b.x - 4 || endX > _b.x + _b.width + 4 ||
           centerY < _b.y - 4 || centerY > _b.y + _b.height + 4)) {
        return null;
      }
      const wa = _disp.workArea;
      const GAP = 4;
      flipx = (endX + DOT_W) > (wa.x + wa.width);
      flip  = (centerY + 300) > (wa.y + wa.height);
      const dotCenterX = endX + GAP + 10;
      const dotCenterY = centerY;
      const relX = flipx ? (DOT_W - 16) : 16;
      const relY = flip  ? (DOT_H - 18) : 16;
      x = Math.round(dotCenterX - relX);
      y = Math.round(dotCenterY - relY);
      x = Math.max(wa.x, Math.min(x, wa.x + wa.width - DOT_W));
      y = Math.max(wa.y, Math.min(y, wa.y + wa.height - DOT_H));
    } else {
      // Fallback: mouse-based placement (apps that expose no UIA/caret geometry).
      const refPoint = _selectionAnchor || cursor;
      const wa = screen.getDisplayNearestPoint(refPoint).workArea;
      const { leftX = 0, rightX = refPoint.x, bottomY = refPoint.y } = _selectionBounds || {};
      x = rightX + 8;
      if (x + DOT_W > wa.x + wa.width) { x = leftX - DOT_W - 8; flipx = true; }
      x = Math.max(wa.x, Math.min(x, wa.x + wa.width - DOT_W));
      const candidateY = bottomY + 4;
      flip = candidateY + DOT_H > wa.y + wa.height;
      y = flip ? Math.max(wa.y, bottomY - DOT_H + 8) : Math.min(candidateY, wa.y + wa.height - DOT_H);
    }

    return { x, y, flip, flipx };
  }

  function _showDot(text, opts) {
    const _offscreenGuard = !!(opts && opts.offscreenGuard);
    const pos = _computeDotPosition(_offscreenGuard);
    if (!pos) {
      _dismissDot();
      _scrollWatch = true;
      return;
    }
    const { x, y, flip, flipx } = pos;

    _dotCorner = { flipx, flip };

    if (_offscreenGuard && state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      const existing = state.magicDotWindow;
      try {
        const b = existing.getBounds();
        existing.setBounds({ x, y, width: b.width, height: b.height });
        existing.webContents.send('magic-dot:reposition', { flip, flipx });
        existing.setIgnoreMouseEvents(true, { forward: true });
      } catch {}
      if (_dotHoverWatch) _dotHoverWatch.restart();
      _scrollWatch = true;
      _fadeIn(existing);
      return;
    }

    _dismissDot();

    _sourceIsOwnWindow = !!BrowserWindow.getFocusedWindow();

    const win = new BrowserWindow({
      width: DOT_W,
      height: DOT_H,
      x, y,
      minWidth: 220,
      minHeight: 72,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      fullscreenable: false,
      focusable: false,
      minimizable: false,
      maximizable: false,
      ...(process.platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
      show: false,
      hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload-magic-dot.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    require('../lib/windowList').keepOutOfWindowList(win);
    state.magicDotWindow = win;
    _scrollWatch = true;

    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setIgnoreMouseEvents(true, { forward: true });
    try { win.showInactive(); } catch {}
    if (_isMac) { try { win.setFocusable(true); } catch {} }
    win.loadFile(path.join(__dirname, '..', 'magic-dot.html'));
    if (process.platform === 'win32') _watchDotHover(win);

    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send('magic-dot:text', text);
        if (flip)  win.webContents.send('magic-dot:flip');
        if (flipx) win.webContents.send('magic-dot:flipx');
      }
    });

    win.on('closed', () => {
      if (state.magicDotWindow === win) state.magicDotWindow = null;
      state.magicDotClosedAt = Date.now();
    });

    win.on('moved', () => {
      if (win.isDestroyed()) return;
      const bounds = win.getBounds();
      const display = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
      const wa = display.workArea;
      const nx = Math.max(wa.x, Math.min(bounds.x, wa.x + wa.width - bounds.width));
      const ny = Math.max(wa.y, Math.min(bounds.y, wa.y + wa.height - bounds.height));
      if (nx !== bounds.x || ny !== bounds.y) win.setPosition(nx, ny);
    });
  }

  function _watchDotHover(win) {
    if (_dotHoverWatch) _dotHoverWatch.stop();
    _dotHoverWatch = watchDotHover({
      getWindow: () => (state.magicDotWindow === win ? win : null),
      getCorner: () => _dotCorner,
      getCursor: () => screen.getCursorScreenPoint(),
      paused: () => _dotExpanded || _dotRunning || !!_scrollRetrackTimer || !!_fadeOutTimer || win.getOpacity() === 0,
      send: (w, over) => { try { w.webContents.send('magic-dot:hover', over); } catch {} },
    });
  }

  function _dismissDot(force) {
    if (_dotRunning && !force) return;
    if (_fadeOutTimer) { clearInterval(_fadeOutTimer); _fadeOutTimer = null; }
    if (_fadeInTimer)  { clearInterval(_fadeInTimer);  _fadeInTimer  = null; }
    if (_scrollRetrackTimer) { clearTimeout(_scrollRetrackTimer); _scrollRetrackTimer = null; }
    _scrollWatch = false;
    _dotExpanded = false;
    _dotHovered = false;
    _dotRunning = false;
    _dotCorner = null;
    if (_dotHoverWatch) { _dotHoverWatch.stop(); _dotHoverWatch = null; }
    _lastSelectionText = '';
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      if (_isMac) { try { backdrop.detach(state.magicDotWindow); } catch {} }
      state.magicDotWindow.close();
      state.magicDotWindow = null;
    }
  }

  function _handBackFocus() {
    if (!_isMac || _sourceIsOwnWindow) return;
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed() || !win.isFocused()) return;
    const r = backdrop.deactivateApp();
    console.log(`[magic-dot] closing: focus back to the app under the selection${r && r.ok ? '' : ` — not possible (${r && r.reason})`}`);
  }

  function _fadeOutAndClose() {
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed()) return;
    if (_dotRunning) return;
    if (_fadeOutTimer) return;
    _handBackFocus();
    const duration = 220;
    const t0 = Date.now();
    _fadeOutTimer = setInterval(() => {
      if (!state.magicDotWindow || state.magicDotWindow.isDestroyed()) {
        clearInterval(_fadeOutTimer); _fadeOutTimer = null; return;
      }
      const t = Math.min(1, (Date.now() - t0) / duration);
      if (t >= 1) {
        clearInterval(_fadeOutTimer); _fadeOutTimer = null;
        _dismissDot();
      } else {
        try { state.magicDotWindow.setOpacity(1 - t); } catch {}
      }
    }, 16);
  }


  ipcMain.on('magic-dot:expanded', () => {
    _dotExpanded = true;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.setIgnoreMouseEvents(false);
      _setMagicDotGlass(true);
    }
  });

  ipcMain.on('magic-dot:collapsed', () => {
    _dotExpanded = false;
    _dotHovered = false;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.setIgnoreMouseEvents(true, { forward: true });
      _setMagicDotGlass(false);
    }
  });

  ipcMain.on('magic-dot:set-running', (_, val) => {
    _dotRunning = !!val;
  });

  ipcMain.handle('magic-dot:defocus-for-render', () => {
    if (!_isMac) return false;
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed()) return false;
    if (!win.isFocused()) return true;
    const r = backdrop.deactivateApp();
    if (r && r.ok) return true;
    try { win.hide(); win.showInactive(); } catch {}
    return true;
  });

  ipcMain.handle('magic-dot:cursor-inside', () => {
    try {
      const win = state.magicDotWindow;
      if (!win || win.isDestroyed()) return false;
      const b = win.getBounds();
      const c = screen.getCursorScreenPoint();
      const M = 8;
      return c.x >= b.x - M && c.x <= b.x + b.width + M &&
             c.y >= b.y - M && c.y <= b.y + b.height + M;
    } catch { return false; }
  });

  ipcMain.on('magic-dot:set-interactive', (_, val) => {
    _dotHovered = !!val;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.setIgnoreMouseEvents(!val, { forward: !val });
    }
  });

  ipcMain.on('magic-dot:drag-start', () => {
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      const win = state.magicDotWindow;
      const { screen: electronScreen } = require('electron');
      const startCursor = electronScreen.getCursorScreenPoint();
      const startBounds = win.getBounds();

      const moveHandler = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(moveHandler); return; }
        const cursor = electronScreen.getCursorScreenPoint();
        const dx = cursor.x - startCursor.x;
        const dy = cursor.y - startCursor.y;
        win.setPosition(startBounds.x + dx, startBounds.y + dy);
      }, 16);

      const { uIOhook } = require('uiohook-napi');
      const stopDrag = () => {
        clearInterval(moveHandler);
        uIOhook.off('mouseup', stopDrag);
      };
      uIOhook.on('mouseup', stopDrag);
    }
  });

  ipcMain.on('magic-dot:resize-start', (_, dir = 'br') => {
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      if (_resizeAnim) { clearInterval(_resizeAnim); _resizeAnim = null; }
      const win = state.magicDotWindow;
      const { screen: electronScreen } = require('electron');
      const sc = electronScreen.getCursorScreenPoint();
      const sb = win.getBounds();

      const resizeHandler = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(resizeHandler); return; }
        const c = electronScreen.getCursorScreenPoint();
        const dx = c.x - sc.x, dy = c.y - sc.y;
        let nx = sb.x, ny = sb.y, nw = sb.width, nh = sb.height;
        if (dir === 'br') { nw = sb.width + dx; nh = sb.height + dy; }
        else if (dir === 'bl') { nx = sb.x + dx; nw = sb.width - dx; nh = sb.height + dy; }
        else if (dir === 'tr') { ny = sb.y + dy; nw = sb.width + dx; nh = sb.height - dy; }
        else if (dir === 'tl') { nx = sb.x + dx; ny = sb.y + dy; nw = sb.width - dx; nh = sb.height - dy; }
        nw = Math.max(220, nw); nh = Math.max(72, nh);
        win.setBounds({ x: Math.round(nx), y: Math.round(ny), width: Math.round(nw), height: Math.round(nh) });
        _reshapeDotGlass();
      }, 16);

      const { uIOhook } = require('uiohook-napi');
      const stopResize = () => { clearInterval(resizeHandler); uIOhook.off('mouseup', stopResize); };
      uIOhook.on('mouseup', stopResize);
    }
  });

  ipcMain.on('magic-dot:set-height', (_, { h, flip, instant } = {}) => {
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      const win = state.magicDotWindow;
      const bounds = win.getBounds();
      const newH = Math.max(72, Math.min(800, Math.round(h || 280)));
      const newY = flip ? bounds.y + bounds.height - newH : bounds.y;
      if (instant) {
        if (_resizeAnim) { clearInterval(_resizeAnim); _resizeAnim = null; }
        try { win.setBounds({ x: bounds.x, y: Math.round(newY), width: bounds.width, height: newH }); } catch {}
        _reshapeDotGlass();
      } else {
        _animateResize(win, Math.round(newY), newH);
      }
    }
  });

  ipcMain.on('magic-dot:dismiss', () => {
    _handBackFocus();
    _dismissDot();
  });

  ipcMain.on('magic-dot:dismiss-animated', () => {
    _fadeOutAndClose();
  });

  ipcMain.handle('magic-dot:command', async (_, command) => {
    console.log(`[magic-dot] Command: "${command.slice(0, 50)}" | Selection: "${(_activeSelectionText || '').slice(0, 50)}"`);
    if (!_activeSelectionText) {
      console.warn('[magic-dot] No selection text available');
      return 'No text was selected. Please highlight text and try again.';
    }

    try {
      let fullResult = '';
      let intent = 'general';
      const stream = streamAICommand({
        command,
        screenContext: _activeSelectionText,
        conversationHistory: [],
        skipSave: true,
      });

      for await (const event of stream) {
        if (event.type === 'intent') intent = event.intent;
        else if (event.type === 'chunk') fullResult += event.content;
        else if (event.type === 'error') {
          console.error('[magic-dot] Stream error:', event.error || event.message);
          try { if (require('./pill').notifyPlanLimit(event.code)) return event.error || 'You\u2019ve reached today\u2019s limit.'; } catch {}
          if (typeof event.code === 'string' && event.code.startsWith('byok_')) return event.error || event.message;
          return 'Something went wrong. Please try again.';
        }
      }

      fullResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
      console.log(`[magic-dot] Response (${intent}): "${fullResult.slice(0, 80)}"`);
      return fullResult || 'No response generated.';
    } catch (err) {
      console.error('[magic-dot] Command failed:', err.message);
      return 'Something went wrong. Please try again.';
    }
  });

  ipcMain.on('magic-dot:type', (_, text) => {
    if (!text) return;
    const savedClipboard = clipboard.readText() || '';
    const hwnd = _targetHwnd;
    _dotRunning = false;
    _fadeOutAndClose();
    console.log(`[magic-dot:type] pasting as ${_writeResultToClipboard(text)} text`);
    if (hwnd) {
      try { require('../lib/winFocus').focusWindow(hwnd); } catch {}
    }
    require('../lib/pasteWhenFocused').whenFocusIsBack({
      targetHasFocus: () => _targetHasFocus(hwnd),
      log: (line) => console.log(`[magic-dot:type] ${line}`),
    }, () => {
      if (process.platform === 'darwin') {
        console.log('[magic-dot:type] sending Cmd+V (osascript) on macOS');
        require('child_process').exec(
          `osascript -e 'tell application "System Events" to keystroke "v" using command down'`,
          { timeout: 1500 },
          (err) => {
            if (err) console.error('[magic-dot:type] Cmd+V error:', err.message);
            setTimeout(() => { clipboard.writeText(savedClipboard); }, 500);
          }
        );
        return;
      }
      console.log(`[magic-dot:type] sending Ctrl+V (native) to hwnd=${hwnd}`);
      try { require('../lib/winFocus').sendCtrlV(); }
      catch (e) { console.error('[magic-dot:type] sendCtrlV error:', e.message); }
      setTimeout(() => { clipboard.writeText(savedClipboard); }, 500);
    });
  });

  function _targetHasFocus(hwnd) {
    try {
      if (process.platform === 'darwin') {
        const pid = require('../lib/macSelection').frontmostPid();
        return pid == null ? null : pid !== process.pid;
      }
      if (process.platform === 'win32' && hwnd) {
        return Number(require('../lib/winFocus').getForegroundWindow()) === Number(hwnd);
      }
    } catch {}
    return null;
  }

  ipcMain.on('magic-dot:copy', (_, text) => {
    if (text) { console.log(`[clipboard] magic-dot:copy — writing "${text.slice(0, 40)}..." (${_writeResultToClipboard(text)})`); }
  });

  ipcMain.on('magic-dot:open-chat', (_, { highlighted, response }) => {
    const { expandStrip } = require('../lib/windowManager');
    expandStrip(store, { screenContext: highlighted || '', mode: 'command' });

    if (highlighted && response) {
      state.lastConversation = [
        { role: 'user', content: highlighted },
        { role: 'assistant', content: response },
      ];
    }
  });


  ipcMain.handle('quickdot:get-prompts-filtered', async () => {
    try {
      if (_editablePromise) {
        await Promise.race([_editablePromise, new Promise((r) => setTimeout(r, 250))]);
      }
    } catch {}
    const cached = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    syncPromptsFromServer().then((fresh) => {
      try {
        if (fresh && JSON.stringify(fresh) !== JSON.stringify(cached)
            && state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
          state.magicDotWindow.webContents.send('magic-dot:prompts-updated', { prompts: fresh, editable: _isEditable });
        }
      } catch {}
    }).catch(() => {});
    return { prompts: cached, editable: _isEditable };
  });

  // ── QuickDot: run a prompt on the active selection ───────────────────────

  ipcMain.handle('quickdot:run-prompt', async (_, { promptId }) => {
    const prompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    const prompt = prompts.find(p => p.id === promptId);
    if (!prompt) return { error: 'Prompt not found' };
    const _tRun = Date.now();
    if (_pendingSelectionRead || !_activeSelectionText) {
      const t = await _readSelectedText({ deliberate: true });
      if (t) _activeSelectionText = t;
      _pendingSelectionRead = false;
    }
    const _tRead = Date.now() - _tRun;
    if (!_activeSelectionText) return { error: 'No text selected', noSelection: true };
    try {
      let fullResult = '';
      const sel = _selectionForModel();
      _lastResultRich = sel.rich;
      const fullCommand = buildTransformCommand({ instruction: prompt.prompt, text: sel.text, rich: sel.rich });
      const stream = _runStream({ command: fullCommand });
      for await (const event of stream) {
        if (event.type === 'chunk') fullResult += event.content;
        else if (event.type === 'error') return { error: event.error || event.message || 'Something went wrong', code: event.code || null };
      }
      const read = readTransformResult(fullResult);
      console.log(`[quickdot] "${prompt.name || prompt.id}" answered in ${Date.now() - _tRun} ms (selection read ${_tRead} ms, ${sel.rich ? 'formatted' : 'plain'}, ${fullResult.length} chars)`);
      if (read.declined) {
        return { result: read.reason, kind: prompt.kind || 'replace', editable: _isEditable, fulfilled: false };
      }
      fullResult = read.text;
      return { result: fullResult || '', kind: prompt.kind || 'replace', editable: _isEditable, fulfilled: true };
    } catch (err) {
      console.error('[quickdot] run-prompt error:', err.message);
      return { error: err.message };
    }
  });

  function _showDotAndAutoRun(prompt, text, via) {
    _showDot(text);
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed()) { console.log(`[quickdot] ${via}: dot window missing after show — aborting`); return false; }

    const sendAutoRun = () => {
      if (!win.isDestroyed()) {
        win.webContents.send('magic-dot:auto-run', {
          promptId: prompt.id,
          promptName: prompt.name,
        });
        console.log(`[quickdot] Auto-run sent: ${prompt.name} (${via})`);
      }
    };

    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', sendAutoRun);
    } else {
      sendAutoRun();
    }
    return true;
  }

  state.listQuickDotPresets = () => store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);

  state.runQuickDotPreset = (promptId, { text, editable = false, anchor = null, targetHwnd = null } = {}) => {
    const prompt = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS).find((p) => p.id === promptId);
    if (!prompt) { console.warn(`[quickdot] Context menu: preset ${promptId} not found`); return false; }
    const t = String(text == null ? '' : text);
    if (!t.trim()) return false;
    _activeSelectionText = t;
    _activeSelectionHtml = '';
    _pendingSelectionRead = false;
    _isEditable = !!editable;
    _editablePromise = Promise.resolve(_isEditable);
    _targetHwnd = targetHwnd || null;
    _selectionEndPoint = null;
    _selectionBounds = null;
    _selectionAnchor = anchor || (() => { const c = screen.getCursorScreenPoint(); return { x: c.x + 8, y: c.y + 4 }; })();
    return _showDotAndAutoRun(prompt, t, 'Context menu');
  };

  // ── QuickDot: dynamic global shortcuts ───────────────────────────────────

  const { app } = require('electron');
  let _registeredQdShortcuts = [];
  let _hotkeyFiring = false;

  function _registerQuickDotShortcuts() {
    for (const sc of _registeredQdShortcuts) {
      try { globalShortcut.unregister(sc); } catch {}
    }
    _registeredQdShortcuts = [];

    if (state.isOnboarding()) return;

    const prompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    const _refused = [];
    for (const prompt of prompts) {
      const sc = prompt.shortcut;
      if (!sc) continue;
      try {
        const _ok = globalShortcut.register(sc, async () => {
          if (state.floatingPillRecording || state.meetingRecording) return;
          _hotkeyFiring = true;
          try {
            const currentPrompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
            const currentPrompt = currentPrompts.find(p => p.shortcut === sc);
            if (!currentPrompt) return;
            _targetHwnd = null;
            try {
              if (process.platform === 'win32') {
                const _focus = require('../lib/winFocus').captureFocus();
                if (_focus && _focus.hwnd) _targetHwnd = _focus.hwnd;
              }
            } catch {}
            if (!_targetHwnd) _targetHwnd = state.lastFocusedApp?.hwnd || null;
            let text = await _readSelectedText({ deliberate: true });
            if (!text && _activeSelectionText &&
                state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
              console.log(`[quickdot] Hotkey ${sc}: re-read empty but the dot is up — reusing the captured selection`);
              text = _activeSelectionText;
            }
            if (!text) { console.log(`[quickdot] Hotkey ${sc}: no selected text — aborting`); return; }
            _activeSelectionText = text;

            _isEditable = false;
            try {
              if (process.platform === 'win32') {
                const wf = require('../lib/winFocus');
                _isEditable = wf.isFocusedControlEditable ? wf.isFocusedControlEditable() : false;
                if (!_isEditable && wf.isFocusedControlEditableUIA) {
                  const uia = await wf.isFocusedControlEditableUIA();
                  if (uia === true) _isEditable = true;
                }
              } else if (process.platform === 'darwin') {
                _checkMacEditable();
              }
            } catch {}

            _selectionEndPoint = null;
            try {
              const _wf = require('../lib/winFocus');
              const rect = _wf.getSelectionEndRect ? await _wf.getSelectionEndRect() : null;
              if (rect) {
                const dip = (typeof screen.screenToDipPoint === 'function')
                  ? screen.screenToDipPoint({ x: rect.endX, y: rect.centerY })
                  : { x: rect.endX, y: rect.centerY };
                _selectionEndPoint = { x: Math.round(dip.x), centerY: Math.round(dip.y) };
              } else {
                const c = screen.getCursorScreenPoint();
                _selectionBounds = null;
                _selectionAnchor = { x: c.x + 8, y: c.y + 4 };
              }
            } catch {}

            _showDotAndAutoRun(currentPrompt, text, `Hotkey ${sc}`);
          } catch (err) {
            console.error(`[quickdot] Hotkey ${sc} error:`, err.message);
          } finally {
            _hotkeyFiring = false;
          }
        });
        if (_ok) {
          _registeredQdShortcuts.push(sc);
          console.log(`[quickdot] Registered shortcut: ${sc} → "${prompt.name}"`);
        } else {
          console.warn(`[quickdot] FAILED to register ${sc} → "${prompt.name}" — already taken by the OS or another app?`);
          _refused.push({ sc, name: prompt.name });
        }
      } catch (err) {
        console.warn(`[quickdot] Could not register shortcut ${sc}:`, err.message);
        _refused.push({ sc, name: prompt.name });
      }
    }

    if (_refused.length) {
      const _what = _refused.map(r => `${_prettyAccel(r.sc)} (${r.name})`).join(', ');
      try {
        require('./pill').notify({
          tier: 'informational',
          key: 'quickdot-hotkey-refused',
          icon: 'alert',
          title: _refused.length === 1 ? 'A shortcut could not be claimed' : `${_refused.length} shortcuts could not be claimed`,
          sub: `${_what} — the OS or another app already owns ${_refused.length === 1 ? 'it' : 'them'}. Pick a different combo in Settings.`,
        });
      } catch { }
    }
  }

  function _prettyAccel(sc) {
    const mac = process.platform === 'darwin';
    return String(sc || '')
      .replace(/\bCommandOrControl\b/g, mac ? 'Cmd' : 'Ctrl')
      .replace(/\bMeta\b|\bSuper\b/g, mac ? 'Cmd' : 'Win')
      .replace(/\bControl\b/g, 'Ctrl')
      .replace(/\bAlt\b/g, mac ? 'Option' : 'Alt');
  }

  state.registerQuickDotShortcuts = _registerQuickDotShortcuts;

  _policy.onChange(({ changed }) => {
    if (!changed.includes('magicDot')) return;
    const on = _policy.isOn('magicDot');
    if (!on) { try { _dismissDot(true); } catch {} }
    try { _registerQuickDotShortcuts(); } catch (e) { console.warn('[quickdot] re-register after a policy change failed:', e.message); }
    state.sendToWindow(state.miniStripWindow, 'settings:magic-dot-changed', on);
    state.sendToWindow(state.mainWindow, 'settings:magic-dot-changed', on);
  });

  app.whenReady().then(() => _registerQuickDotShortcuts());
}

module.exports = { register };
