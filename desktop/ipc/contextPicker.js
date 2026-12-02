const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

const { PICKER_W, DEFAULT_H } = require('../lib/contextPickerWindow');
const PICKER_GLASS_RADIUS = 16;
const MIN_H = 160;
const MIN_USABLE_H = 400;
const OWNER_MARGIN = 24;
const OVERLAY_MAX_H = 420;
const GAP = 20;
const HEADER_GAP = 8;

let _anchor = null;
let _anchorRel = null;
let _headerBottomRel = 0;
let _bottomY = null;
let _followHandlers = null;
let _openedAt = 0;
let _lastLoggedZoom = null;
let _ownerWin = null;
let _pointerInside = false;
let _raiseTimer = null;
let _revealTimer = null;
let _openState = false;
let _lastHeight = 0;
let _acrylicApplied = false;

function _ownerContents() {
  const w = _ownerWin;
  return (w && !w.isDestroyed()) ? w.webContents : null;
}

function _isOpen() {
  return _openState && !!state.contextPickerWindow && !state.contextPickerWindow.isDestroyed();
}

function _recomputeAnchor() {
  const sw = _ownerWin;
  if (!_anchorRel || !sw || sw.isDestroyed()) return false;
  const sb = sw.getContentBounds();
  let z = 1;
  try { const v = sw.webContents.getZoomFactor(); if (Number.isFinite(v) && v > 0) z = v; } catch { z = 1; }
  _anchor = {
    x: sb.x + _anchorRel.x * z,
    y: sb.y + _anchorRel.y * z,
    width:  _anchorRel.width  * z,
    height: _anchorRel.height * z,
  };
  if (z !== _lastLoggedZoom) {
    _lastLoggedZoom = z;
    console.log(`[ctxpicker] anchor — zoom=${z} rel=(${Math.round(_anchorRel.x)},${Math.round(_anchorRel.y)})`
      + ` content=(${sb.x},${sb.y}) → screen=(${Math.round(_anchor.x)},${Math.round(_anchor.y)})`);
  }
  return true;
}

function _detachStripFollow() {
  const sw = _ownerWin;
  if (sw && !sw.isDestroyed() && _followHandlers) {
    sw.removeListener('move',     _followHandlers.move);
    sw.removeListener('moved',    _followHandlers.move);
    sw.removeListener('resize',   _followHandlers.move);
    sw.removeListener('hide',     _followHandlers.hide);
    sw.removeListener('minimize', _followHandlers.hide);
  }
  _followHandlers = null;
}

const FOLLOW_GRACE_MS = 250;

function _attachStripFollow() {
  const sw = _ownerWin;
  if (!sw || sw.isDestroyed()) return;
  _detachStripFollow();
  const move = (e) => {
    if (!_isOpen()) return;
    if (Date.now() - _openedAt < FOLLOW_GRACE_MS) return;
    console.log(`[ctxpicker] strip "${e?.type || 'move'}" — closing rather than chasing it`);
    _close('strip-' + (e?.type || 'move'));
  };
  const hide = (e) => { console.log(`[ctxpicker] strip "${e?.type || 'hide/minimize'}" event → closing picker`); _close('strip-' + (e?.type || 'hide')); };
  sw.on('move', move);
  sw.on('moved', move);
  sw.on('resize', move);
  sw.on('hide', hide);
  sw.on('minimize', hide);
  _followHandlers = { move, hide };
}

function _close(reason) {
  console.log(`[ctxpicker] _close called — reason=${reason || 'unknown'} wasOpen=${_isOpen()} sinceOpen=${Date.now() - _openedAt}ms`);
  _detachStripFollow();
  if (_raiseTimer) { clearInterval(_raiseTimer); _raiseTimer = null; }
  if (_revealTimer) { clearTimeout(_revealTimer); _revealTimer = null; }
  const win = state.contextPickerWindow;
  _openState = false;
  _anchor = null; _anchorRel = null; _headerBottomRel = 0; _bottomY = null; _pointerInside = false;
  try { const sc = _ownerContents(); if (sc) sc.send('context-picker:closed'); } catch {}
  _ownerWin = null;
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('ctx:closing'); } catch {}
    setTimeout(() => {
      try { if (!win.isDestroyed() && !_openState) win.hide(); } catch {}
    }, 130);
  }
}

function _capHeight(h) {
  let cap = 0;

  if (_anchor && _headerBottomRel > 0 && _ownerWin && !_ownerWin.isDestroyed()) {
    const ob = _ownerWin.getBounds();
    cap = (_anchor.y - GAP) - (ob.y + _headerBottomRel + HEADER_GAP);
  }

  if (!(cap > 0)) {
    const ownerH = (_ownerWin && !_ownerWin.isDestroyed()) ? _ownerWin.getBounds().height : 0;
    cap = Math.min(ownerH - OWNER_MARGIN, OVERLAY_MAX_H);
  }
  if (!(cap > 0) && _anchor) {
    try { cap = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y }).workArea.height - 80; } catch { cap = 0; }
  }
  if (_ownerWin && _ownerWin === state.mainWindow) cap = Math.min(cap, OVERLAY_MAX_H);

  cap = Math.max(MIN_USABLE_H, cap || DEFAULT_H);

  if (_anchor) {
    try {
      const wa = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y }).workArea;
      const room = Math.floor(_anchor.y - GAP - wa.y);
      if (room >= MIN_H) cap = Math.min(cap, room);
    } catch { }
  }

  return Math.max(MIN_H, Math.min(cap, Math.round(h) || DEFAULT_H));
}

function _place(win, h) {
  if (!_anchor) return;
  const refTop = _anchor.y;
  _bottomY = refTop - GAP;
  const disp = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y });
  const wa = disp.workArea;
  let x = Math.round(_anchor.x);
  let y = Math.round(_bottomY - h);
  x = Math.max(wa.x, Math.min(x, wa.x + wa.width - PICKER_W));
  if (y < wa.y) y = Math.round(_anchor.y + _anchor.height + GAP);
  y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
  try { win.setBounds({ x, y, width: PICKER_W, height: h }); } catch {}
}

function _seed(win, payload) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('ctx:init', {
    selectedApps: (payload && payload.selectedApps) || [],
    selectedMeetings: (payload && payload.selectedMeetings) || [],
  });
  clearTimeout(_revealTimer);
  _revealTimer = setTimeout(() => _reveal(win, 'timeout'), 250);
}

function _reveal(win, why) {
  clearTimeout(_revealTimer); _revealTimer = null;
  if (!win || win.isDestroyed() || win.isVisible()) return;
  win.showInactive();
  win.moveTop();
  if (process.platform === 'darwin') {
    try { win.setAlwaysOnTop(true, 'screen-saver', 2); win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
  }
  console.log(`[ctxpicker] revealed (${why}) — visible=${win.isVisible()} bounds=${JSON.stringify(win.getBounds())}`);
  if (!_acrylicApplied) {
    _acrylicApplied = true;
    setTimeout(() => { if (!win.isDestroyed()) windowManager.applyAcrylic(win); }, 40);
  }
}

function _open(payload, ownerWin) {
  console.log(`[ctxpicker] _open called — isOpen=${_isOpen()} sinceOpen=${Date.now() - _openedAt}ms anchorRel=${JSON.stringify(payload && payload.anchorRel)}`);
  if (_isOpen()) {
    if (Date.now() - _openedAt < 350) { console.log('[ctxpicker] duplicate open within grace — ignoring'); return; }
    _close('toggle');
    return;
  }

  _openedAt = Date.now();
  _openState = true;
  _pointerInside = false;
  if (ownerWin && !ownerWin.isDestroyed()) _ownerWin = ownerWin;

  const rel = payload && payload.anchorRel;
  const sw = _ownerWin;
  if (!rel || !sw || sw.isDestroyed()) { console.log(`[ctxpicker] _open aborted — rel=${!!rel} strip=${!!sw}`); return; }
  _anchorRel = { x: rel.x, y: rel.y, width: rel.width || 0, height: rel.height || 0 };
  _headerBottomRel = Number(payload && payload.headerBottomRel) || 0;
  _recomputeAnchor();

  let win = state.contextPickerWindow;
  const reusing = !!(win && !win.isDestroyed());
  if (!reusing) {
  const liquidGlass = require('../lib/liquidGlass');
  win = new BrowserWindow(require('../lib/contextPickerWindow').options({ material: liquidGlass.popupMaterialOptions() }));
  require('../lib/windowList').keepOutOfWindowList(win);
  state.contextPickerWindow = win;
  const onGlass = liquidGlass.applyToPopup(win, { radius: PICKER_GLASS_RADIUS });

  win.setAlwaysOnTop(true, 'screen-saver', 2);
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.loadFile(path.join(__dirname, '..', 'context-picker.html'));

  console.log(`[ctxpicker] window created, loading… bounds=${JSON.stringify(win.getBounds())}`);
  win.webContents.once('did-finish-load', async () => {
    if (win.isDestroyed()) { console.log('[ctxpicker] did-finish-load but window already destroyed'); return; }
    if (onGlass) {
      try { await win.webContents.insertCSS(liquidGlass.popupCss('#ctxRoot.ctx-popover', { radius: PICKER_GLASS_RADIUS })); } catch { }
      if (win.isDestroyed()) return;
    }
    _seed(win, payload);
    setTimeout(() => {
      if (win.isDestroyed()) return;
      const backdrop = require('../lib/backdrop');
      if (onGlass) {
        try { win.webContents.send('glass:tint-css', { vars: liquidGlass.popupVars(backdrop.getGlassTint().a) }); } catch { }
        return;
      }
      const native = backdrop.applyNativeTint(win);
      try {
        win.webContents.send('glass:tint-css', { vars: { '--qm-glass-shade': native ? 'transparent' : backdrop.macStripShadeCss() } });
      } catch {}
    }, 90);
  });

  win.on('blur',   () => console.log('[ctxpicker] window blur event'));
  win.on('hide',   () => console.log('[ctxpicker] window hide event'));
  win.on('closed', () => {
    console.log('[ctxpicker] window "closed" event');
    if (state.contextPickerWindow === win) state.contextPickerWindow = null;
    _acrylicApplied = false;
  });
  }

  _attachStripFollow();

  _raiseTimer = setInterval(() => {
    if (!_isOpen()) { clearInterval(_raiseTimer); _raiseTimer = null; return; }
    if (Date.now() < (state._spaceTransitionUntil || 0)) return;
    try {
      if (!win.isAlwaysOnTop()) {
        win.setAlwaysOnTop(true, 'screen-saver', 2);
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
      win.moveTop();
    } catch {}
  }, 1000);

  _place(win, _capHeight(_lastHeight || DEFAULT_H));

  if (reusing) _seed(win, payload);
}

function register(opts = {}) {
  const store = opts.store || null;
  const _policy = require('../lib/companyPolicy');
  if (state.screenContextEnabled === undefined) {
    try { state.screenContextEnabled = _policy.active() ? _policy.isOn('screenContext') : (store ? store.get('screenContextEnabled', true) !== false : true); }
    catch { state.screenContextEnabled = true; }
  }

  ipcMain.on('context-picker:open', (_e, payload) => {
    try { _open(payload, BrowserWindow.fromWebContents(_e.sender)); } catch {}
  });

  const _broadcastScreenContext = () => {
    const enabled = state.screenContextEnabled !== false;
    for (const w of [state.miniStripWindow, state.mainWindow]) {
      if (w && !w.isDestroyed()) { try { w.webContents.send('screen-context:changed', enabled); } catch {} }
    }
  };
  ipcMain.handle('screen-context:get', () => state.screenContextEnabled !== false);
  ipcMain.on('screen-context:set', (_e, enabled) => setScreenContext(enabled));
  _setScreenContext = (enabled) => {
    if (_policy.active()) {
      const r = _policy.setMine('screenContext', enabled !== false);
      state.screenContextEnabled = _policy.isOn('screenContext');
      _broadcastScreenContext();
      return r;
    }
    state.screenContextEnabled = enabled !== false;
    try { if (store) store.set('screenContextEnabled', state.screenContextEnabled); } catch {}
    _broadcastScreenContext();
    return { ok: true, on: state.screenContextEnabled, locked: false };
  };
  _policy.onChange(({ changed }) => {
    if (!changed.includes('screenContext')) return;
    state.screenContextEnabled = _policy.isOn('screenContext');
    _broadcastScreenContext();
  });

  ipcMain.on('ctx:select', (_e, payload) => {
    const sc = _ownerContents();
    if (sc) sc.send('context-picker:apply', payload || { apps: [], meetings: [] });
  });

  ipcMain.on('ctx:set-height', (_e, h) => {
    if (!_isOpen()) return;
    const win = state.contextPickerWindow;
    _lastHeight = _capHeight(h);
    _place(win, _lastHeight);
    _reveal(win, 'first-height');
  });

  ipcMain.on('ctx:dismiss', () => { console.log('[ctxpicker] ctx:dismiss IPC from picker window'); _close('ipc-dismiss'); });

  ipcMain.on('ctx:pointer-inside', (_e, inside) => { _pointerInside = !!inside; });

  ipcMain.handle('ctx:pick-file', async () => {
    const sc = _ownerContents();
    if (sc) sc.send('context-picker:upload-file');
    return true;
  });

  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('mouseup', (ev) => {
      if (!_isOpen()) return;
      const _dt = Date.now() - _openedAt;
      if (_dt < 350) { console.log(`[ctxpicker] mouseup within grace (${_dt}ms) — ignored`); return; }
      if (_pointerInside) return;
      try {
        const b = state.contextPickerWindow.getBounds();
        const p = (ev && Number.isFinite(ev.x) && typeof screen.screenToDipPoint === 'function')
          ? screen.screenToDipPoint({ x: ev.x, y: ev.y })
          : screen.getCursorScreenPoint();
        const inWin = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
        if (inWin) return;
        if (_anchor) {
          const PAD = 6;
          const onAnchor = p.x >= _anchor.x - PAD && p.x <= _anchor.x + _anchor.width + PAD
                        && p.y >= _anchor.y - PAD && p.y <= _anchor.y + _anchor.height + PAD;
          if (onAnchor) return;
        }
        console.log(`[ctxpicker] outside-click → closing (cursor=(${p.x},${p.y}) win=${JSON.stringify(b)})`);
        _close('outside-click');
      } catch { }
    });
  } catch {}
}

let _setScreenContext = null;
function setScreenContext(enabled) { return _setScreenContext ? _setScreenContext(enabled) : null; }

module.exports = { register, close: _close, setScreenContext };
