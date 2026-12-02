'use strict';

const { BrowserWindow, Tray, Menu, nativeImage, screen, app, shell, ipcMain } = require('electron');
const path = require('path');
const state = require('./appState');
const backdrop = require('./backdrop');
const surfaceGeometry = require('./surfaceGeometry');
const contextMenu = require('./contextMenu');
const { startStripCursorTracking, stopStripCursorTracking, captureLastFocusedApp, startAppTracking, pushAppContextToStrip } = require('./focusTracker');
const { getSelectedText } = require('./clipboard');
const liquidGlass = require('./liquidGlass');
const { keepOutOfWindowList } = require('./windowList');

const wcaTint = () => backdrop.wcaGradientColor();
const WIN11_MAIN_RADIUS = 8;

function _lockWindowOpen(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
}

function attachContextMenu(win, store, surface) {
  if (!win || win.isDestroyed()) return;
  win.webContents.on('context-menu', (_e, params) => {
    try { _popContextMenu(win, store, surface, params || {}); }
    catch (e) { console.warn(`[context-menu] ${surface}: ${e && e.message}`); }
  });
}

function _popContextMenu(win, store, surface, params) {
  if (win.isDestroyed()) return;
  if (surface === 'strip' && state.pillViewMode !== 'expanded') return;

  const presets = typeof state.listQuickDotPresets === 'function' ? (state.listQuickDotPresets() || []) : [];
  const template = contextMenu.buildContextMenuTemplate({
    selectionText: params.selectionText,
    isEditable: params.isEditable,
    editFlags: params.editFlags,
    presets,
  });
  if (!template.length) return;

  const selection = String(params.selectionText || '');
  const wc = win.webContents;
  const anchor = (() => {
    try {
      const cb = win.getContentBounds();
      const x = Number.isFinite(params.x) ? params.x : 0, y = Number.isFinite(params.y) ? params.y : 0;
      return { x: cb.x + x + 8, y: cb.y + y + 4 };
    } catch { return null; }
  })();

  const act = (item) => {
    const M = contextMenu.MENU_IDS;
    switch (item.id) {
      case M.CUT:        return wc.cut();
      case M.COPY:       return wc.copy();
      case M.PASTE:      return wc.paste();
      case M.SELECT_ALL: return wc.selectAll();
      case M.PRESET: {
        if (typeof state.runQuickDotPreset !== 'function') return;
        let hwnd = null;
        if (process.platform === 'win32') {
          try { hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0)); } catch {}
        }
        return state.runQuickDotPreset(item.presetId, {
          text: selection, editable: !!params.isEditable, anchor, targetHwnd: hwnd,
        });
      }
      case M.ADD_TO_DICTIONARY: {
        if (typeof state.addDictionaryEntry !== 'function') return;
        const word = selection.trim();
        return Promise.resolve(state.addDictionaryEntry(word)).then((entry) => {
          if (!entry) return;
          try { if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.webContents.send('dictionary-changed'); } catch {}
          try { require('../ipc/pill').notify({ tier: 'informational', key: 'dictionary-menu-add', title: `“${contextMenu.truncateForLabel(word)}” is in your dictionary` }); } catch {}
        }).catch((e) => console.warn('[context-menu] add to dictionary failed:', e && e.message));
      }
      case M.ASK: {
        try { state.startNewStripChat?.('Ask QuickMind on a selection'); } catch { }
        state._pendingStripUserMessage = { transcript: selection.trim(), run: true };
        return expandStrip(store, { mode: 'command' });
      }
      default: return undefined;
    }
  };
  const wire = (items) => items.map((it) => {
    if (it.type === 'separator') return { type: 'separator' };
    if (it.submenu) return { label: it.label, submenu: wire(it.submenu) };
    const out = { label: it.label, click: () => act(it) };
    if (it.enabled === false) out.enabled = false;
    if (it.accelerator) { out.accelerator = it.accelerator; out.registerAccelerator = false; }
    return out;
  });
  const menu = Menu.buildFromTemplate(wire(template));

  let restoreFocusable = null;
  if (surface === 'strip') {
    try {
      if (typeof win.isFocusable === 'function' && !win.isFocusable()) {
        win.setFocusable(true);
        restoreFocusable = () => {
          restoreFocusable = null;
          try { if (!win.isDestroyed() && state.pillViewMode !== 'expanded') win.setFocusable(false); } catch {}
        };
      }
    } catch {}
  }
  const onClosed = () => { if (restoreFocusable) restoreFocusable(); };
  menu.once('menu-will-close', onClosed);
  const pos = {};
  if (Number.isFinite(params.x) && Number.isFinite(params.y)) { pos.x = params.x; pos.y = params.y; }
  menu.popup({ window: win, ...pos, callback: onClosed });
}

// ── UI SCALE ────────────────────────────────────────────────────────────────
const _uiScale = require('./uiScale');

function applyUiScale(win, store) {
  if (!win || win.isDestroyed()) return 1;
  let zoom = 1;
  try {
    const { screen } = require('electron');
    const b = win.getBounds();
    const display = screen.getDisplayMatching(b);
    zoom = _uiScale.resolveZoom(store ? store.get('uiScaleMode', _uiScale.UI_SCALE_AUTO) : _uiScale.UI_SCALE_AUTO, display);
  } catch { zoom = 1; }
  try {
    if (win.webContents.getZoomFactor() !== zoom) {
      win.webContents.setZoomFactor(zoom);
      console.log(`[uiscale] zoom → ${zoom}`);
    }
  } catch {}
  return zoom;
}

function _wireUiScale(win, store) {
  const apply = () => applyUiScale(win, store);
  win.webContents.on('did-finish-load', apply);
  let moveTimer = null;
  win.on('moved', () => { clearTimeout(moveTimer); moveTimer = setTimeout(apply, 250); });
  let onMetrics = null;
  try {
    const { screen } = require('electron');
    onMetrics = () => apply();
    screen.on('display-metrics-changed', onMetrics);
    win.on('closed', () => {
      clearTimeout(moveTimer);
      try { screen.removeListener('display-metrics-changed', onMetrics); } catch {}
    });
  } catch {}
}

function setUiScaleMode(store, mode) {
  const m = (mode === _uiScale.UI_SCALE_AUTO || mode === 'auto') ? _uiScale.UI_SCALE_AUTO : Number(mode);
  try { store.set('uiScaleMode', Number.isFinite(m) ? m : _uiScale.UI_SCALE_AUTO); } catch {}
  return applyUiScale(state.mainWindow, store);
}

function _keepContextPickerAboveStrip() {
  const cp = state.contextPickerWindow;
  if (cp && !cp.isDestroyed() && cp.isVisible()) {
    try {
      if (!cp.isAlwaysOnTop()) {
        cp.setAlwaysOnTop(true, 'screen-saver', 2);
        if (process.platform === 'darwin') cp.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
      cp.moveTop();
    } catch {}
  }
}

let _dockIconImg;
function _brandedDockIcon() {
  if (_dockIconImg === undefined) {
    try {
      const own = require('./brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
      const img = own ? nativeImage.createFromPath(own) : null;
      _dockIconImg = (img && !img.isEmpty()) ? img : null;
    } catch { _dockIconImg = null; }
  }
  return _dockIconImg;
}

function reassertAnchorOverlaySpace() {
  if (process.platform !== 'darwin' || !state.anchorOverlays) return;
  for (const w of state.anchorOverlays.values()) {
    if (!w || w.isDestroyed()) continue;
    try {
      w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      w.setAlwaysOnTop(true, 'screen-saver', 0);
    } catch { }
  }
}

function ensureDockIcon() {
  if (process.platform !== 'darwin' || !app.dock) return;
  try {
    if (app.dock.isVisible()) return;
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    reassertAnchorOverlaySpace();
    const img = _brandedDockIcon();
    if (img) { try { app.dock.setIcon(img); } catch {} }
    console.log('[winmgr] dock icon restored by poll (event path missed a demotion)');
  } catch {}
}

function assertRegularPolicy(reason = 'unknown') {
  if (process.platform !== 'darwin') return;
  try {
    if (app.dock && app.dock.isVisible()) return;
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    reassertAnchorOverlaySpace();
    if (app.dock) {
      const img = _brandedDockIcon();
      if (img) { try { app.dock.setIcon(img); } catch {} }
    }
    console.log(`[winmgr] activation policy restored (was accessory) — trigger: ${reason}`);
    if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.isVisible() &&
        !state.mainWindow.isMinimized() && !state._overlayUserHidden) {
      state.mainWindow.showInactive();
      console.log('[winmgr] re-promoted: restored overlay window');
    }
  } catch {}
}

function _forceMacOverlayVisible() {
  if (process.platform !== 'darwin') return;
  const win = state.miniStripWindow;
  if (state.stripMorphing) return;
  if (Date.now() < (state._spaceTransitionUntil || 0)) return;
  if (win && !win.isDestroyed() && win.isFocused()) return;
  if (win && !win.isDestroyed() && win.isVisible()) {
    win.moveTop();
  }
  _keepContextPickerAboveStrip();
}
function _applyNativeMacOverlay() { _forceMacOverlayVisible(); }
function _makeNonActivatingPanel() {}

let _lastStripVib = null;
let _vibDirty = false;
function _setStripVib(win, val, force) {
  if (backdrop.isNativeShape(win)) return;
  if (!force && val === _lastStripVib) return;
  _lastStripVib = val;
  try { win.setVibrancy(val); } catch {}
}

let _lastWinAssert = 0;
function _forceWinOverlayVisible(force = false) {
  if (process.platform !== 'win32') return;
  const now = Date.now();
  if (!force && now - _lastWinAssert < 3000) return;
  _lastWinAssert = now;
  for (const w of [state.miniStripWindow, state.magicDotWindow, state.notifWindow, state.transformsWindow, state.accountWindow]) {
    if (w && !w.isDestroyed() && w.isVisible()) {
      try { w.setAlwaysOnTop(true, 'screen-saver', 1); w.moveTop(); } catch {}
    }
  }
  _keepContextPickerAboveStrip();
}

const WIN_ICON_PATH      = path.join(__dirname, '..', 'icons', 'icon-win.ico');
const WIN_TRAY_ICON_PATH = path.join(__dirname, '..', 'icons', 'tray-win-rounded.ico');

let _winRgn = null;
if (process.platform === 'win32') {
  try {
    const _k = require('koffi');
    const _u = _k.load('user32.dll');

    const _AP = _k.struct('_AP_QM_WM', {
      AccentState:   'uint32',
      AccentFlags:   'uint32',
      GradientColor: 'uint32',
      AnimationId:   'uint32',
    });

    const _WCA = _k.struct('_WCA_QM_WM', {
      Attribute: 'uint32',
      pvData:    _k.pointer(_AP),
      cbData:    'uint64',
    });

    const _gdi = _k.load('gdi32.dll');
    const _dwm = _k.load('dwmapi.dll');

    const _BB = _k.struct('_BB_QM_WM', {
      dwFlags:                'uint32',
      fEnable:                'int32',
      hrgnBlur:               'intptr',
      fTransitionOnMaximized: 'int32',
    });

    _winRgn = {
      setWca:             _u.func('__stdcall', 'SetWindowCompositionAttribute', 'int', ['intptr', _k.pointer(_WCA)]),
      getWindowLong:      _u.func('__stdcall', 'GetWindowLongW', 'int', ['intptr', 'int']),
      setWindowLong:      _u.func('__stdcall', 'SetWindowLongW', 'int', ['intptr', 'int', 'int']),
      setWindowPos:       _u.func('__stdcall', 'SetWindowPos', 'int', ['intptr', 'intptr', 'int', 'int', 'int', 'int', 'uint32']),
      createRoundRectRgn: _gdi.func('__stdcall', 'CreateRoundRectRgn', 'intptr', ['int','int','int','int','int','int']),
      deleteObject:       _gdi.func('__stdcall', 'DeleteObject', 'int', ['intptr']),
      setWindowRgn:       _u.func('__stdcall', 'SetWindowRgn', 'int', ['intptr','intptr','int']),
      redrawWindow:       _u.func('__stdcall', 'RedrawWindow', 'int', ['intptr','intptr','intptr','uint32']),
      dwmSetAttr:         _dwm.func('__stdcall', 'DwmSetWindowAttribute', 'int', ['intptr', 'uint32', _k.pointer('uint32'), 'uint32']),
      dwmBlurBehind:      _dwm.func('__stdcall', 'DwmEnableBlurBehindWindow', 'int', ['intptr', _k.pointer(_BB)]),
    };
    console.log('[wca] koffi loaded OK');
  } catch (_e) { console.error('[wca] koffi load FAILED:', _e.message); _winRgn = null; }
}

let _glassDisabled = process.env.QM_NO_NATIVE_GLASS === '1';
function setGlassDisabled(v) { _glassDisabled = !!v; if (v) console.log('[wca] native glass DISABLED (safe mode)'); }
function isGlassDisabled() { return _glassDisabled; }

function _applyWcaAccentPolicy(win) {
  if (_glassDisabled) return;
  if (!_winRgn || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const ap  = { AccentState: 4, AccentFlags: 0, GradientColor: wcaTint(), AnimationId: 0 };
    const res = _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
    _killSystemBackdrop(win);
  } catch (_e) { console.error('[wca] error:', _e.message); }
}

function _killSystemBackdrop(win) {
  if (_glassDisabled) return;
  if (!_winRgn?.dwmSetAttr || !win || win.isDestroyed()) return;
  if (process.platform !== 'win32') return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    _winRgn.dwmSetAttr(hwnd, 38, [1], 4);
  } catch (_e) { console.error('[dwm] backdrop-none error:', _e.message); }
}

function _clearWcaAccentPolicy(win) {
  if (_glassDisabled) return;
  if (!_winRgn || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const ap = { AccentState: 0, AccentFlags: 0, GradientColor: 0, AnimationId: 0 };
    _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
    _killSystemBackdrop(win);
  } catch (_e) { console.error('[wca] clear error:', _e.message); }
}

function _applyBlurBehindRegion(win) {
  if (_glassDisabled) return;
  if (!_winRgn?.dwmBlurBehind || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const [w, h] = win.getSize();
    const diam = 48;
    const hRgn = _winRgn.createRoundRectRgn(0, 0, w + 1, h + 1, diam, diam);
    const res = _winRgn.dwmBlurBehind(hwnd, [{ dwFlags: 3, fEnable: 1, hrgnBlur: hRgn, fTransitionOnMaximized: 0 }]);
    console.log(`[blur] DwmEnableBlurBehindWindow result=${res} (0=ok)`);
    _winRgn.deleteObject(hRgn);
  } catch (_e) { console.error('[blur] error:', _e.message); }
}

function _applyDwmRoundedCorners(win, round = true) {
  if (_glassDisabled) return;
  if (!_winRgn?.dwmSetAttr || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const DWMWCP = round ? 2 : 1;
    const res = _winRgn.dwmSetAttr(hwnd, 33, [DWMWCP], 4);
  } catch (_e) { console.error('[dwm] error:', _e.message); }
}

function _applyWindowClipRegion(win) {
  if (_glassDisabled) return;
  if (!_winRgn?.setWindowRgn || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const sf = display.scaleFactor;
    const pw = Math.round(bounds.width * sf);
    const ph = Math.round(bounds.height * sf);
    const diam = Math.round(48 * sf);
    const hRgn = _winRgn.createRoundRectRgn(0, 0, pw + 1, ph + 1, diam, diam);
    _winRgn.setWindowRgn(hwnd, hRgn, 1);
    console.log(`[clip] SetWindowRgn applied: ${pw}x${ph} diam=${diam} sf=${sf}`);
  } catch (_e) { console.error('[clip] error:', _e.message); }
}

function _applyStripClipRegion(win) {
  if (backdrop.isNativeShape(win)) return;
  _applyWcaAccentPolicy(win);
  _applyDwmRoundedCorners(win);
}

function _applyRoundedRegion(win) {
  if (backdrop.isNativeShape(win)) return;
  _applyWcaAccentPolicy(win);
  _applyDwmRoundedCorners(win);
}

const { DEFAULT_WINDOW_BOUNDS, defaultMainWindowSize, centeredWithin, grownMainWindowBounds } = require('./mainWindowSize');

function placeMainWindowAfterSignIn(store, signInBounds, hadSavedBounds) {
  const win = state.mainWindow;
  if (!win || win.isDestroyed() || hadSavedBounds || !signInBounds) return;
  const workArea = screen.getDisplayMatching(signInBounds).workArea;
  const b = centeredWithin(signInBounds, defaultMainWindowSize(workArea), workArea);
  win.setBounds(b);
  store.set('windowBounds', b);
  store.set('mainWindowGrown', true);
}

const PILL_W = 300, PILL_H = 130;
function _pillWinSize() {
  return { w: PILL_W, h: PILL_W };
}
const PANEL_RADIUS = 24;

const PANEL_W = 430;
const PANEL_H = 470;

const STRIP_SCALE_MIN = 0.8;
const STRIP_SCALE_MAX = 1.358;
const STRIP_SCALE_DEFAULT = 1;

function _clampScale(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return STRIP_SCALE_DEFAULT;
  return Math.min(STRIP_SCALE_MAX, Math.max(STRIP_SCALE_MIN, n));
}

function _panelSize(store, display, scaleOverride) {
  let scale = STRIP_SCALE_DEFAULT;
  if (Number.isFinite(scaleOverride)) scale = _clampScale(scaleOverride);
  else { try { scale = _clampScale(store && store.get('stripScale', STRIP_SCALE_DEFAULT)); } catch {} }
  const wa = ((display || _pillDisplay()).workArea) || { width: 1e4, height: 1e4 };
  return {
    w: Math.round(Math.min(PANEL_W * scale, Math.max(PANEL_W * STRIP_SCALE_MIN, wa.width - 32))),
    h: Math.round(Math.min(PANEL_H * scale, Math.max(PANEL_H * STRIP_SCALE_MIN, wa.height - 32))),
  };
}

const STRIP_MIN_W = 380;
const STRIP_MIN_H = 280;


function _pillDisplay() {
  try {
    if (state.floatingPillLastDisplayId != null) {
      const d = screen.getAllDisplays().find(d => d.id === state.floatingPillLastDisplayId);
      if (d) return d;
    }
  } catch {}
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); } catch {}
  return screen.getPrimaryDisplay();
}

function _sendWhenLoaded(win, channel, payload) {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        try { if (!win.isDestroyed()) win.webContents.send(channel, payload); } catch {}
      });
    } else {
      win.webContents.send(channel, payload);
    }
  } catch {}
}

function _fullPillRect() {
  const display = _pillDisplay();
  const { x, y } = pillPositionFor(display);
  const s = _pillWinSize();
  return { x, y, width: s.w, height: s.h };
}


const LADDER_MS = 300;
const LADDER_EASE = [0.33, 0.66, 0.4, 1];

function _ladderAt(a, b, u) {
  const w = a.w + (b.w - a.w) * u;
  const h = a.h + (b.h - a.h) * u;
  return {
    x: a.x + (b.x - a.x) * u,
    y: a.y + (b.y - a.y) * u,
    w, h,
    radius: Math.max(0, Math.min(a.radius + (b.radius - a.radius) * u, w / 2, h / 2)),
  };
}
function _ladderFrames(a, b) {
  const N = 8;
  const frames = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    frames.push({ at: t, ..._ladderAt(a, b, surfaceGeometry.bezierY(LADDER_EASE, t)) });
  }
  return frames;
}

function _ladderStep(win, a, b, ms) {
  clearInterval(state._ladderStepTimer);
  const dur = Number.isFinite(ms) && ms > 0 ? ms : LADDER_MS;
  const steps = Math.max(2, Math.round(dur / 16));
  let i = 0;
  state._ladderStepTimer = setInterval(() => {
    if (win.isDestroyed() || state.stripMorphing) { clearInterval(state._ladderStepTimer); return; }
    i++;
    const u = surfaceGeometry.bezierY(LADDER_EASE, i / steps);
    try { backdrop.setShape(win, _ladderAt(a, b, u)); } catch {}
    if (i >= steps) clearInterval(state._ladderStepTimer);
  }, 16);
  return { ok: true, wroteTo: 'ladder-stepper' };
}


function _ladderLiveWanted() {
  try { return !(backdrop.capabilities() || {}).animatesCornerRadius; } catch { return true; }
}

function _collapsedGlassShape(bounds, opts) {
  const r = state.pillRung;
  const known = !!(r && r.rung && surfaceGeometry.RUNGS[r.rung]);
  const rung = known ? r.rung : 'bar';
  const boxW = Number.isFinite(bounds && bounds.width) ? bounds.width : Number(bounds && bounds.w) || 0;
  const capW = Math.max(0, Math.round(boxW) - 8);
  const boxH = Number.isFinite(bounds && bounds.height) ? bounds.height : Number(bounds && bounds.h) || 0;
  const capH = Math.max(0, Math.round(boxH) - 8);
  const measured = known && surfaceGeometry.isMeasuredRung(rung);
  const declaredH = (surfaceGeometry.RUNGS[rung] || {}).h || 46;
  const useH = measured && surfaceGeometry.measuresHeight(rung);
  const tooTall = measured && r.h > declaredH * 3;
  const plausibleH = !useH || (r.h >= declaredH / 2 && r.h <= declaredH * 3);
  if (tooTall) {
    console.warn(`[winmgr] discarding ${rung} measurement ${r.w}x${r.h} — a collapsed rung is ~${declaredH} tall, so this was read mid-morph; falling back to the ladder`);
  }
  const minW = (surfaceGeometry.RUNGS.bar || {}).w || 46;
  const wantW = (measured && !tooTall && r.w >= minW) ? Math.min(Math.round(r.w), capW) : undefined;
  const wantH = (useH && !tooTall && plausibleH && r.h > 0) ? Math.min(Math.round(r.h), capH) : undefined;

  if (!(opts && opts.live) && r && r.rung !== state._liveRung) {
    const g = state._lastGlassShape;
    state._liveFrom = g ? { w: Math.max(0, g.w - 2), h: Math.max(0, g.h - 2) } : null;
    state._liveRung = r.rung;
  }

  let liveW, liveH;
  if (opts && opts.live && known && !measured && r.live) {
    const decl = surfaceGeometry.shapeForRung(rung, bounds, { anchor: _pillAnchor() });
    const box = surfaceGeometry.liveBox({ w: r.w, h: r.h }, state._liveFrom || decl, decl, { w: capW, h: capH });
    if (box) { liveW = box.w; liveH = box.h; }
  }

  const screenRect = surfaceGeometry.shapeForRung(rung, bounds, {
    w: liveW !== undefined ? liveW : wantW,
    h: liveH !== undefined ? liveH : wantH,
    anchor: _pillAnchor(),
  });
  const shape = surfaceGeometry.toWindowSpace(surfaceGeometry.inflate(screenRect, 1), bounds);
  return {
    ...shape,
    radius: surfaceGeometry.radiusFor(rung, shape.w, shape.h),
  };
}

// ── THE STRIP'S EDGE, DRAWN BY THE GLASS ─────────────────────────────────────
const STRIP_EDGE = Object.freeze({
  bar: 1,
  pill: 1,
  notify: 1,
  dictation: 1,
  panel: 1,
  fadeOutMs: 120,
  fadeInMs: 400,
  openMs: 180,
  closeMs: 200,
  style: Object.freeze({
    light: 0.36,
    dark: 0.22,
    glow: 0.9,
    glowRadius: 6,
    glowOffset: 1,
  }),
});

function _stripEdgeTarget(view, rung, mode) {
  if (view === 'expanded') return STRIP_EDGE.panel;
  if (rung === 'bar') return STRIP_EDGE.bar;
  if (rung === 'pill') return STRIP_EDGE.pill;
  if (rung === 'notify') return STRIP_EDGE.notify;
  if (rung === 'dictation') return STRIP_EDGE.dictation;
  if (rung === 'processing') return mode === 'command' ? 0 : STRIP_EDGE.dictation;
  return 0;
}

/**
 * Set the glass's own edge on the strip window.
 *
 * Remembers the target, so the 3s guard tick and a run of identical rung
 * reports cost nothing — except with `from`, which always restarts (the morphs
 * use it to start from a known value). The FIRST call after an attach lands at
 * once: a fresh glass has no line, and fading one in at boot is noise. Each
 * success tells the page the glass draws the line, and it drops its own.
 * Returns false where the glass cannot draw it (older binary, no native glass);
 * the page then keeps its CSS line, exactly as before.
 */
function _setStripEdge(win, target, ms, extra) {
  if (!win || win.isDestroyed() || !backdrop.isNativeShape(win)) return false;
  const restart = !!(extra && Number.isFinite(extra.from));
  const first = state._stripEdge == null;
  if (!first && !restart && state._stripEdge === target) return true;
  const ok = backdrop.setEdge(win, {
    opacity: target, ms: first ? 0 : ms, style: STRIP_EDGE.style, ...(extra || {}),
  });
  if (!ok) return false;
  state._stripEdge = target;
  state._stripEdgeCss = true;
  _sendWhenLoaded(win, 'glass:tint-css', { vars: { '--qm-css-edge': '0' } });
  return true;
}

/**
 * Put acrylic on the COLLAPSED pill, clipped to the pill's own capsule.
 *
 * Returns true only when the composition engine owns this window and the glass
 * was actually (re)applied. Every caller that also owns the renderer-facing
 * glass flag must treat `false` as "there is no glass here" and let the pill
 * fall back to its opaque chrome — on Windows 10, with QM_BACKDROP=0, with the
 * addon absent, on macOS, or under the kill switch, a translucent pill is an
 * INVISIBLE pill on a light desktop.
 *
 * The verdict comes from `backdrop.isNativeShape(win)` and nothing else; this
 * file never re-derives it from `process.platform`.
 *
 * NO MID-MORPH GUARD HERE — see `_applyCollapsedGlass` below, which is what
 * every caller outside the morph itself uses. The morph's own settle is the one
 * caller that legitimately runs while `state.stripMorphing` is still set: the
 * flag is now held until AFTER the settling setBounds (so the settle's resizes
 * stay invisible to the resize/moved/set-height handlers), and the capsule has
 * to be applied inside that window.
 */
function _setCollapsedGlass(win, boundsOverride, opts) {
  if (!win || win.isDestroyed()) return false;
  if (!backdrop.isNativeShape(win)) return false;
  if (state.pillViewMode === 'expanded') return false;

  let shape;
  try {
    shape = _collapsedGlassShape(boundsOverride || win.getBounds(), { live: !!(opts && opts.snapLive) });
  } catch { return false; }
  if (!(shape.w > 0) || !(shape.h > 0)) return false;

  const _matRes = backdrop.setMaterial(win, 'acrylic');
  if (!state._matLogged) {
    state._matLogged = true;
    console.log('[winmgr] mac/win material result', JSON.stringify(_matRes || null));
  }
  if (!state._nativeTintSeeded) {
    state._nativeTintSeeded = true;
    setTimeout(() => { try { applyGlassTint(backdrop.GLASS_TINT.a); } catch {} }, 0);
  }

  {
    const _edge = _stripEdgeTarget('collapsed', state.pillRung && state.pillRung.rung, state.pillRung && state.pillRung.mode);
    _setStripEdge(win, _edge, _edge > (state._stripEdge || 0) ? STRIP_EDGE.fadeInMs : STRIP_EDGE.fadeOutMs);
  }

  if (opts && opts.snapLive) {
    clearInterval(state._ladderStepTimer);
    let liveRes;
    try { liveRes = backdrop.setShape(win, shape); } catch { return false; }
    state._glassAnim = null;
    state._lastGlassShape = { x: shape.x, y: shape.y, w: shape.w, h: shape.h, radius: shape.radius };
    state._lastGlassSig = `${shape.w}x${shape.h}r${shape.radius}@${shape.x},${shape.y}`;
    return !!(liveRes && liveRes.ok);
  }

  const _prev = state._lastGlassShape;
  const _flip = _prev
    && ((_prev.w < _prev.h) !== (shape.w < shape.h))
    && Math.abs(_prev.w - shape.w) > 8
    && Math.abs(_prev.h - shape.h) > 8;
  const _rendererCut = !!(state.pillRung && state.pillRung.cut);
  const _moved = (k) => Math.abs(_prev[k] - shape[k]) > 1;
  const _canEase = _prev && !boundsOverride && !_flip && !_rendererCut
    && (_moved('w') || _moved('h') || _moved('x') || _moved('y'));
  const _radiusAnimates = (() => {
    try { return !!(backdrop.capabilities() || {}).animatesCornerRadius; } catch { return false; }
  })();
  clearInterval(state._ladderStepTimer);
  const _nowMs = Date.now();
  let _from = _prev;
  const _ga = state._glassAnim;
  if (_canEase && _ga && _nowMs - _ga.t0 < _ga.ms) {
    const u = surfaceGeometry.bezierY(LADDER_EASE, (_nowMs - _ga.t0) / _ga.ms);
    _from = _ladderAt(_ga.a, _ga.b, u);
  }
  const _rungMs = (() => {
    const rr = state.pillRung;
    const m = rr && Number.isFinite(rr.ms) ? Math.round(rr.ms) : 0;
    return m >= 80 && m <= 2000 ? m : LADDER_MS;
  })();
  state._glassAnim = _canEase ? { a: _from, b: shape, t0: _nowMs, ms: _rungMs } : null;
  const _res = _canEase
    ? (!_radiusAnimates
      ? _ladderStep(win, _from, shape, _rungMs)
      : backdrop.animateShape(win, { frames: _ladderFrames(_from, shape), ms: _rungMs, easing: 'linear' }))
    : backdrop.setShape(win, shape);
  state._lastGlassShape = { x: shape.x, y: shape.y, w: shape.w, h: shape.h, radius: shape.radius };

  const _sig = `${shape.w}x${shape.h}r${shape.radius}@${shape.x},${shape.y}`;
  if (_sig !== state._lastGlassSig) {
    state._lastGlassSig = _sig;
    console.log('[winmgr] collapsed glass shaped ' + JSON.stringify({
      rung: (state.pillRung && state.pillRung.rung) || '(none reported)',
      reported: state.pillRung ? [state.pillRung.w, state.pillRung.h] : null,
      window: (() => { const b = boundsOverride || win.getBounds(); return [b.width, b.height]; })(),
      shape: [shape.x, shape.y, shape.w, shape.h],
      radius: shape.radius,
      ok: !!(_res && _res.ok),
      wroteTo: _res && _res.wroteTo,
      reason: _res && _res.reason,
      eased: !!_canEase,
      ms: _canEase ? _rungMs : 0,
      cut: !!_rendererCut,
      from: _from ? [Math.round(_from.w), Math.round(_from.h)] : null,
    }));
    try {
      const _b = boundsOverride || win.getBounds();
      const _r = state.pillRung;
      if (_r && surfaceGeometry.isMeasuredRung(_r.rung) && _r.w > _b.width - 8) {
        console.warn(`[winmgr] ${_r.rung} rung is ${_r.w}px wide in a ${_b.width}px window — clipped by ${_r.w - (_b.width - 8)}px`);
      }
    } catch {}
    if (process.env.QM_DEVTOOLS === '1') try {
      const _rung = (state.pillRung && state.pillRung.rung) || '';
      if (/^(dictation|command|processing)$/.test(_rung)) {
        state._paintProbed = state._paintProbed || {};
        if (!state._paintProbed[_rung]) {
          state._paintProbed[_rung] = true;
          const js = `(() => {
            const p = document.querySelector('.pill');
            const cs = p ? getComputedStyle(p) : null;
            return JSON.stringify({
              body: document.body.className,
              pill: p ? p.className : '(no .pill)',
              bg: cs ? cs.backgroundColor : null,
              shadow: cs ? String(cs.boxShadow).slice(0, 120) : null,
              opacity: cs ? cs.opacity : null,
            });
          })()`;
          win.webContents.executeJavaScript(js)
            .then((r) => console.log(`[winmgr] paint probe (${_rung})`, r, '| native:', JSON.stringify({
              ok: !!(_res && _res.ok), wroteTo: _res && _res.wroteTo,
            })))
            .catch(() => {});
        }
      }
    } catch {}
  }

  if (!state.stripGlass) {
    state.stripGlass = true;
    _sendWhenLoaded(win, 'strip-glass', true);
    _sendWhenLoaded(win, 'glass:ladder-live', _ladderLiveWanted());
  }
  return true;
}

function _applyCollapsedGlass(win, boundsOverride, opts) {
  if (state.stripMorphing) return false;
  return _setCollapsedGlass(win, boundsOverride, opts);
}

function _clearGlassFlag(win) {
  if (state._stripEdgeCss) {
    state._stripEdgeCss = false;
    _sendWhenLoaded(win, 'glass:tint-css', { vars: { '--qm-css-edge': '1' } });
  }
  state._stripEdge = null;
  if (!state.stripGlass) return;
  state.stripGlass = false;
  _sendWhenLoaded(win, 'strip-glass', false);
  _sendWhenLoaded(win, 'glass:ladder-live', false);
}

function refreshPillGlass(snapLive) {
  try { _applyCollapsedGlass(state.miniStripWindow, null, snapLive ? { snapLive: true } : undefined); } catch {}
}

function _restoreExpandedChrome(win, store) {
  const _p = _panelSize(store || state.stripStore);
  try { win.setResizable(false); } catch {}
  try { win.setMinimumSize(_p.w, _p.h); } catch {}
  try { win.setMaximumSize(_p.w, _p.h); } catch {}
  try { win.setIgnoreMouseEvents(false); } catch {}
}

function _restoreCollapsedChrome(win) {
  try { win.setResizable(false); } catch {}
  try { const s = _pillWinSize(); win.setMinimumSize(s.w, s.h); win.setMaximumSize(s.w, s.h); } catch {}
  try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
}

function pillPositionFor(display, w) {
  const { x: dx, y: dy, width: dw, height: dh } = _placementArea(display);
  const s = _pillWinSize();
  const winW = Number.isFinite(w) && w > 0 ? w : s.w;
  const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());
  return {
    x: dx + Math.round(fx * (dw - winW)),
    y: dy + Math.round(fy * (dh - s.h)),
  };
}

function _placementArea(display, anchor) {
  const wa = display.workArea;
  const a = anchor || _pillAnchor();
  if (process.platform !== 'darwin' || !a || a.v !== 'bottom') return wa;
  let inset = null;
  try {
    const probe = require('./macDockProbe');
    inset = probe.dockBottomInset(display, probe.current());
  } catch { inset = null; }
  if (inset == null) return wa;
  const bottom = display.bounds.y + display.bounds.height - inset;
  return { x: wa.x, y: wa.y, width: wa.width, height: Math.max(0, bottom - wa.y) };
}

let _dockGlide = null;
function _followDock() {
  if (process.platform !== 'darwin') return;
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  try { if (!win.isVisible()) return; } catch { return; }
  if (_pillAnchor().v !== 'bottom') return;
  if (state.stripMorphing || state.pillDragging || state._stripDragLive || state._stripResizing || state._budLifting) return;
  let cur, toY;
  try {
    cur = win.getBounds();
    if (state.pillViewMode === 'collapsed') {
      toY = pillPositionFor(_pillDisplay(), cur.width).y;
    } else if (state.pillViewMode === 'expanded') {
      const bar = _barRect();
      const area = _placementArea(_pillDisplay());
      toY = Math.round(Math.max(area.y, Math.min(bar.y + bar.height - cur.height, area.y + area.height - cur.height)));
    } else return;
  } catch { return; }
  if (Math.abs(toY - cur.y) < 2) return;
  if (_dockGlide) clearInterval(_dockGlide);
  state._dockFollowing = true;
  const fromY = cur.y, x = cur.x, steps = 12;
  let i = 0;
  _dockGlide = setInterval(() => {
    if (win.isDestroyed() || state.stripMorphing || state.pillDragging || state._stripDragLive) {
      clearInterval(_dockGlide); _dockGlide = null; state._dockFollowing = false; return;
    }
    i++;
    const e = 1 - Math.pow(1 - i / steps, 3);
    try { win.setPosition(x, Math.round(fromY + (toY - fromY) * e)); } catch {}
    if (i >= steps) {
      clearInterval(_dockGlide); _dockGlide = null;
      state._dockFollowing = false;
      state._pillHoverRect = null;
    }
  }, 16);
}

function _startDockFollow() {
  if (process.platform !== 'darwin' || state._dockFollowHooked) return;
  state._dockFollowHooked = true;
  try {
    const probe = require('./macDockProbe');
    probe.onChange(() => _followDock());
    probe.start();
    try { app.on('will-quit', () => probe.stop()); } catch {}
  } catch (e) { console.warn('[winmgr] dock follow unavailable:', e.message); }
}

function _pillAnchor() {
  const a = state.pillAnchor;
  return a && typeof a === 'object' ? a : surfaceGeometry.DEFAULT_ANCHOR;
}

function startPillDrag(store) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  if (state.pillViewMode !== 'collapsed' || state.stripMorphing || state.pillDragging) {
    console.log(`[winmgr] pill drag REFUSED (view=${state.pillViewMode} morphing=${!!state.stripMorphing} dragging=${!!state.pillDragging})`);
    return;
  }
  state.pillDragging = true;
  const startCursor = screen.getCursorScreenPoint();
  const startBounds = win.getBounds();
  let overlayDisplay = null;
  try {
    overlayDisplay = screen.getDisplayNearestPoint(startCursor);
    _showAnchorOverlay(overlayDisplay, win.getBounds());
  } catch {}
  let lastHot = -1;
  let _ovTick = 0;
  const mover = setInterval(() => {
    if (win.isDestroyed()) { clearInterval(mover); state.pillDragging = false; _hideAnchorOverlay(); return; }
    try {
      const c = screen.getCursorScreenPoint();
      win.setPosition(startBounds.x + (c.x - startCursor.x), startBounds.y + (c.y - startCursor.y));
      const d = screen.getDisplayNearestPoint(c);
      if (d && overlayDisplay && d.id !== overlayDisplay.id) {
        overlayDisplay = d;
        lastHot = -1;
        _showAnchorOverlay(d, win.getBounds());
      }
      if (overlayDisplay) {
        const { nearest } = _anchorSpotsFor(overlayDisplay, win.getBounds());
        if (nearest !== lastHot) { lastHot = nearest; _hotAnchorOverlay(nearest); }
      }
      if ((++_ovTick % 3) === 0) {
        const ov = state._anchorOverlayActive;
        if (ov && !ov.isDestroyed()) {
          try {
            if (process.platform === 'darwin') ov.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
            if (!ov.isVisible()) ov.showInactive();
            ov.moveTop();
            win.moveTop();
          } catch {}
        }
      }
    } catch {}
  }, 16);
  let stopped = false;
  let fuse = null;
  const stopDrag = () => {
    if (stopped) return; stopped = true;
    state._pillDragStop = null;
    clearInterval(mover);
    clearTimeout(fuse);
    try { const { uIOhook } = require('uiohook-napi'); uIOhook.off('mouseup', stopDrag); } catch {}
    _hideAnchorOverlay();
    _snapPillToNearestAnchor(store, win);
  };
  state._pillDragStop = stopDrag;
  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('mouseup', stopDrag);
  } catch { }
  fuse = setTimeout(stopDrag, 10000);
  console.log('[winmgr] pill drag started');
}

function endPillDrag() {
  try { if (typeof state._pillDragStop === 'function') state._pillDragStop(); } catch {}
}

function _ensureAnchorOverlay(display) {
  if (!state.anchorOverlays) state.anchorOverlays = new Map();
  _hookAnchorOverlayDisplayEvents();
  const d = display || screen.getPrimaryDisplay();
  let w = state.anchorOverlays.get(d.id);
  if (w && !w.isDestroyed()) return w;
  const wa = d.workArea;
  w = new BrowserWindow({
    x: wa.x, y: wa.y, width: wa.width, height: wa.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    focusable: false,
    hasShadow: false,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  keepOutOfWindowList(w);
  try { w.setIgnoreMouseEvents(true); } catch {}
  try { w.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
  if (process.platform === 'darwin') {
    try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
  }
  try { w.loadFile(path.join(__dirname, '..', 'anchor-overlay.html')); } catch {}
  if (process.env.QM_GRID_DEBUG === '1') {
    w.webContents.once('did-finish-load', () => {
      try { w.webContents.executeJavaScript('window.__qmGridDebug(); undefined').catch(() => {}); } catch {}
    });
    console.log('[winmgr] anchor grid: PROOF MODE — the overlay will paint solid red while dragging');
  }
  w.webContents.once('did-finish-load', () => {
    try {
      if (w.isDestroyed()) return;
      w.showInactive();
      w.setAlwaysOnTop(true, 'screen-saver', 0);
      if (process.platform === 'darwin') {
        w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        console.log(`[winmgr] anchor grid up — allWorkspaces=${w.isVisibleOnAllWorkspaces()} onTop=${w.isAlwaysOnTop()}`);
      }
    } catch (e) { console.warn('[winmgr] anchor grid boot-show failed:', e.message); }
  });
  state.anchorOverlays.set(d.id, w);
  return w;
}

let _anchorDisplayHooked = false;
function _hookAnchorOverlayDisplayEvents() {
  if (_anchorDisplayHooked) return;
  _anchorDisplayHooked = true;
  try {
    screen.on('display-added', (_e, d) => { try { _ensureAnchorOverlay(d); } catch {} });
    screen.on('display-removed', (_e, d) => {
      try {
        const w = state.anchorOverlays && state.anchorOverlays.get(d.id);
        if (w) {
          state.anchorOverlays.delete(d.id);
          if (state._anchorOverlayActive === w) state._anchorOverlayActive = null;
          if (!w.isDestroyed()) w.destroy();
        }
      } catch {}
    });
  } catch {}
}

function _showAnchorOverlay(display, pillBounds) {
  try {
    clearTimeout(state._anchorOverlayHideTimer);
    state._anchorOverlayHideTimer = null;
    const w = _ensureAnchorOverlay(display);
    state._anchorOverlayActive = w;
    state._anchorHotLast = null;
    for (const [, other] of state.anchorOverlays) {
      if (other !== w && !other.isDestroyed() && other.isVisible()) {
        try { other.webContents.executeJavaScript(`document.body.classList.remove('on'); undefined`).catch(() => {}); } catch {}
        try { other.hide(); } catch {}
      }
    }
    const wa = display.workArea;
    const { spots } = _anchorSpotsFor(display, pillBounds);
    const chips = spots.map((s) => {
      const rung = surfaceGeometry.shapeForRung('pill', { x: s.x, y: s.y, width: s.w, height: s.hh }, { anchor: { h: s.h, v: s.v } });
      return {
        x: Math.round(rung.x - wa.x), y: Math.round(rung.y - wa.y),
        w: Math.round(rung.w), h: Math.round(rung.h), r: 999,
      };
    });
    const push = () => {
      try {
        if (!state.pillDragging) { console.log('[winmgr] anchor grid: drag already over — push skipped'); return; }
        w.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
        try { w.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
        if (process.platform === 'darwin') {
          try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
        }
        if (!w.isVisible()) w.showInactive();
        try { w.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
        if (process.platform === 'darwin') {
          try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
        }
        try { w.moveTop(); } catch {}
        try {
          const p = state.miniStripWindow;
          if (p && !p.isDestroyed() && p.isVisible() && !p.isFocused()) p.moveTop();
        } catch {}
        w.webContents.executeJavaScript(`window.__qmSlots(${JSON.stringify(chips)}); undefined`).catch((e) => {
          console.warn('[winmgr] anchor grid: __qmSlots failed —', e.message);
        });
        const b = w.getBounds();
        let spaces = 'n/a';
        try { if (process.platform === 'darwin') spaces = String(w.isVisibleOnAllWorkspaces()); } catch {}
        console.log(`[winmgr] anchor grid shown — display=${display.id} chips=${chips.length} visible=${w.isVisible()} onTop=${w.isAlwaysOnTop()} allWorkspaces=${spaces} bounds=${b.x},${b.y} ${b.width}x${b.height}`);
      } catch (e) { console.warn('[winmgr] anchor grid push failed:', e.message); }
    };
    if (w.webContents.isLoading()) {
      console.log('[winmgr] anchor grid: page still loading — push deferred');
      w.webContents.once('did-finish-load', push);
    } else push();
  } catch (e) { console.warn('[winmgr] anchor overlay failed:', e.message); }
}

function _hotAnchorOverlay(i) {
  const w = state._anchorOverlayActive;
  if (!w || w.isDestroyed()) return;
  if (state._anchorHotLast === i) return;
  state._anchorHotLast = i;
  try { w.webContents.executeJavaScript(`window.__qmHot(${Number(i)}); undefined`).catch(() => {}); } catch {}
}

function _hideAnchorOverlay() {
  state._anchorHotLast = null;
  if (!state.anchorOverlays) return;
  const wins = [...state.anchorOverlays.values()].filter((w) => !w.isDestroyed() && w.isVisible());
  if (!wins.length) return;
  for (const w of wins) {
    try { w.webContents.executeJavaScript(`document.body.classList.remove('on'); undefined`).catch(() => {}); } catch {}
  }
  clearTimeout(state._anchorOverlayHideTimer);
  state._anchorOverlayHideTimer = setTimeout(() => {
    state._anchorOverlayHideTimer = null;
  }, 220);
}

function _anchorSpotsFor(display, b) {
  const spots = [];
  let nearest = 0, bestD = Infinity;
  for (const h of Object.keys(surfaceGeometry.ANCHOR_H)) {
    for (const v of Object.keys(surfaceGeometry.ANCHOR_V)) {
      if (h === 'center' && v === 'middle') continue;
      const { fx, fy } = surfaceGeometry.anchorFrac({ h, v });
      const wa = _placementArea(display, { h, v });
      const vertical = surfaceGeometry.anchorOrientation({ h, v }) === 'vertical';
      const size = { w: PILL_W, h: PILL_W };
      const spot = {
        h, v, vertical,
        x: wa.x + Math.round(fx * (wa.width - size.w)),
        y: wa.y + Math.round(fy * (wa.height - size.h)),
        w: size.w, hh: size.h,
        px: wa.x + fx * wa.width,
        py: wa.y + fy * wa.height,
      };
      const tx = wa.x + fx * Math.max(0, wa.width - b.width);
      const ty = wa.y + fy * Math.max(0, wa.height - b.height);
      const d = (tx - b.x) ** 2 + (ty - b.y) ** 2;
      if (d < bestD) { bestD = d; nearest = spots.length; }
      spots.push(spot);
    }
  }
  return { spots, nearest };
}

function _nearestAnchorTo(display, b) {
  const { spots, nearest } = _anchorSpotsFor(display, b);
  return spots[nearest];
}

function _snapPillToNearestAnchor(store, win) {
  try {
    const b = win.getBounds();
    const display = screen.getDisplayNearestPoint({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    }) || screen.getPrimaryDisplay();
    state.floatingPillLastDisplayId = display.id;
    const best = _nearestAnchorTo(display, b);
    const _settleDrop = () => {
      state.pillDragging = false;
      state.pillHoverOpen = false;
      state.pillHoverSince = 0;
      state.pillHoverBlockedUntilLeave = true;
      try { win.webContents.send('pill-drag-ended'); } catch {}
      console.log(`[winmgr] pill snapped to anchor ${best.h}-${best.v}`);
    };
    setPillAnchor(store, { h: best.h, v: best.v });
    const fromX = b.x, fromY = b.y;
    const steps = 10;
    let i = 0;
    const glide = setInterval(() => {
      if (win.isDestroyed()) { clearInterval(glide); state.pillDragging = false; return; }
      i++;
      const t = i / steps;
      const e = 1 - Math.pow(1 - t, 3);
      try {
        win.setPosition(
          Math.round(fromX + (best.x - fromX) * e),
          Math.round(fromY + (best.y - fromY) * e),
        );
      } catch {}
      if (i >= steps) {
        clearInterval(glide);
        _settleDrop();
      }
    }, 16);
  } catch (e) {
    state.pillDragging = false;
    console.warn('[winmgr] pill snap failed:', e.message);
  }
}

function setPillAnchor(store, anchor) {
  const h = anchor && surfaceGeometry.ANCHOR_H[anchor.h] !== undefined ? anchor.h : 'center';
  const v = anchor && surfaceGeometry.ANCHOR_V[anchor.v] !== undefined ? anchor.v : 'bottom';
  state.pillAnchor = { h, v };
  try { if (store) store.set('pillAnchor', state.pillAnchor); } catch {}
  const win = state.miniStripWindow;
  if (win && !win.isDestroyed()) {
    _sendWhenLoaded(win, 'pill-anchor', state.pillAnchor);
    if (state.pillViewMode === 'collapsed' && !state.stripMorphing) {
      try {
        if (state.pillDragging) {
          _applyCollapsedGlass(win);
        } else {
          const s = _pillWinSize();
          const { x, y } = pillPositionFor(_pillDisplay(), s.w);
          const b = { x, y, width: s.w, height: s.h };
          win.setMinimumSize(1, 1); win.setMaximumSize(0, 0);
          _applyCollapsedGlass(win, b);
          win.setBounds(b);
          win.setMinimumSize(s.w, s.h); win.setMaximumSize(s.w, s.h);
        }
      } catch {}
    }
  }
  console.log(`[winmgr] pill anchor: ${h}-${v}`);
}

const PILL_BUSY_MAX_W = 560;

let _deferredBusyW = null;
let _deferredBusyTimer = null;
function _deferBusyWidth(width) {
  _deferredBusyW = Math.max(0, Math.round(width || 0));
  if (_deferredBusyTimer) return;
  let tries = 0;
  const replay = () => {
    _deferredBusyTimer = null;
    const w = _deferredBusyW;
    if (w == null) return;
    if (state.stripMorphing) {
      if (++tries < 12) _deferredBusyTimer = setTimeout(replay, 150);
      else _deferredBusyW = null;
      return;
    }
    _deferredBusyW = null;
    if (w > 0) setPillBusyWidth(w); else resetPillWidth();
  };
  _deferredBusyTimer = setTimeout(replay, 150);
}

function setPillBusyWidth(width) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  if (state.pillViewMode !== 'collapsed') { _deferredBusyW = null; return; }
  if (state.stripMorphing) return _deferBusyWidth(width);
  _deferredBusyW = null;
  try {
    const display = _pillDisplay();
    const rest = _pillWinSize().w;
    const cap = Math.min(PILL_BUSY_MAX_W, Math.max(rest, display.workArea.width - 40));
    const w = Math.max(rest, Math.min(Math.round(width || 0), cap));
    const cur = win.getBounds();
    if (Math.abs(cur.width - w) < 2) {
      _applyCollapsedGlass(win);
      return;
    }
    const sz = _pillWinSize();
    try { win.setMinimumSize(w, sz.h); } catch {}
    try { win.setMaximumSize(w, sz.h); } catch {}
    const { x, y } = pillPositionFor(display, w);
    _applyCollapsedGlass(win, { x, y, width: w, height: sz.h });
    win.setBounds({ x, y, width: w, height: sz.h });
  } catch (e) { console.warn('[pill] busy width failed:', e.message); }
}
const SCALE_GESTURE_IDLE_MS = 260;
let _scaleAnchor = null;
let _scaleCommit = null;
let _scaleIdleTimer = null;
let _scaleRelaxed = null;
let _scaleBase = null;
let _scaleDisplay = null;

function _sendScaleGesture(win, payload) {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('strip-scale-gesture', payload);
  } catch {}
}

const SCALE_FOLLOW_MS = 16;
const SCALE_FOLLOW_EASE = 0.22;
const SCALE_SETTLED = 0.002;

let _scaleTarget = null;
let _scaleCurrent = null;
let _scaleFollowTimer = null;
let _scaleWantsCommit = false;

function _stopScaleFollow() {
  if (_scaleFollowTimer) { clearInterval(_scaleFollowTimer); _scaleFollowTimer = null; }
}

function _scaleFollowTick() {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed() || _scaleTarget == null || _scaleCurrent == null) {
    _stopScaleFollow();
    return;
  }
  if (state.stripMorphing) return;

  const gap = _scaleTarget - _scaleCurrent;
  const done = Math.abs(gap) <= SCALE_SETTLED;
  _scaleCurrent = done ? _scaleTarget : _scaleCurrent + gap * SCALE_FOLLOW_EASE;
  _applyScaleRect(win, _scaleCurrent);

  if (!done) return;
  _stopScaleFollow();
  if (_scaleWantsCommit) {
    _scaleWantsCommit = false;
    if (_scaleIdleTimer) { clearTimeout(_scaleIdleTimer); _scaleIdleTimer = null; }
    _endScaleGesture();
  }
}

function _startScaleFollow() {
  if (_scaleFollowTimer) return;
  _scaleFollowTimer = setInterval(_scaleFollowTick, SCALE_FOLLOW_MS);
}

function _endScaleGesture() {
  _scaleIdleTimer = null;
  _scaleAnchor = null;
  const relaxed = _scaleRelaxed;
  _scaleRelaxed = null;
  _scaleBase = null;
  _scaleDisplay = null;
  _scaleCurrent = null;
  _scaleTarget = null;
  _stopScaleFollow();
  if (relaxed && !relaxed.isDestroyed()) {
    try {
      const b = relaxed.getBounds();
      relaxed.setMinimumSize(b.width, b.height);
      relaxed.setMaximumSize(b.width, b.height);
    } catch {}
    _sendScaleGesture(relaxed, { phase: 'end' });
  }
  const c = _scaleCommit;
  _scaleCommit = null;
  if (!c) return;
  try { c.store.set('stripScale', c.s); } catch {}
  if (Number.isFinite(c.x)) { try { c.store.set('stripPosition', { x: c.x, y: c.y }); } catch {} }
}

function setStripScale(store, scale, opts) {
  const s = _clampScale(scale);
  state.stripStore = store;

  const wantsCommit = !!(opts && opts.commit);
  if (_scaleIdleTimer) clearTimeout(_scaleIdleTimer);
  _scaleCommit = { store, s, x: (_scaleCommit && _scaleCommit.x), y: (_scaleCommit && _scaleCommit.y) };
  _scaleIdleTimer = setTimeout(_endScaleGesture, SCALE_GESTURE_IDLE_MS);

  const win = state.miniStripWindow;
  const wantsPreview = !!(opts && opts.preview);

  if (!win || win.isDestroyed()) return s;
  if (state.pillViewMode !== 'expanded') {
    if (wantsPreview && !state.stripMorphing) {
      try { store.set('stripScale', s); } catch {}
      try { expandStrip(store, { screenContext: '', mode: 'command' }); } catch {}
    }
    return s;
  }
  if (state.stripMorphing) return s;

  _scaleTarget = s;
  if (_scaleCurrent == null) {
    let from = s;
    try { from = _clampScale(store.get('stripScale', STRIP_SCALE_DEFAULT)); } catch {}
    _scaleCurrent = from;
  }
  if (wantsCommit) _scaleWantsCommit = true;
  _startScaleFollow();
  _scaleFollowTick();
  return s;
}

function _applyScaleRect(win, s) {
  const store = state.stripStore;
  if (!win || win.isDestroyed() || !store) return;
  try {
    const b = win.getBounds();
    if (!_scaleDisplay) {
      _scaleDisplay = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    }
    const display = _scaleDisplay;
    const { w, h } = _panelSize(store, display, s);
    const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());

    if (!_scaleAnchor) {
      _scaleAnchor = { x: b.x + b.width * fx, y: b.y + b.height * fy };
    }

    if (_scaleRelaxed !== win) {
      try { win.setMinimumSize(1, 1); win.setMaximumSize(0, 0); } catch {}
      _scaleRelaxed = win;
      _scaleBase = { w: b.width, h: b.height };
      _sendScaleGesture(win, { phase: 'begin', w: b.width, h: b.height });
    }

    if (Math.abs(w - b.width) < 1 && Math.abs(h - b.height) < 1) return;

    let x = Math.round(_scaleAnchor.x - w * fx);
    let y = Math.round(_scaleAnchor.y - h * fy);
    const wa = display.workArea;
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - w));
    y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
    win.setBounds({ x, y, width: w, height: h });
    if (_scaleBase && _scaleBase.w > 0 && _scaleBase.h > 0) {
      _sendScaleGesture(win, { phase: 'live', kx: w / _scaleBase.w, ky: h / _scaleBase.h });
    }
    if (_scaleCommit) { _scaleCommit.x = x; _scaleCommit.y = y; }
  } catch (e) {
    console.warn('[winmgr] strip scale failed:', e.message);
  }
}


function resetPillWidth() {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  if (state.pillViewMode !== 'collapsed') { _deferredBusyW = null; return; }
  if (state.stripMorphing) return _deferBusyWidth(0);
  _deferredBusyW = null;
  try {
    const sz = _pillWinSize();
    if (win.getBounds().width === sz.w) { _applyCollapsedGlass(win); return; }
    win.setMinimumSize(sz.w, sz.h);
    win.setMaximumSize(sz.w, sz.h);
    const { x, y } = pillPositionFor(_pillDisplay(), sz.w);
    _applyCollapsedGlass(win, { x, y, width: sz.w, height: sz.h });
    win.setBounds({ x, y, width: sz.w, height: sz.h });
  } catch (e) { console.warn('[pill] width reset failed:', e.message); }
}

let _lastDisplaySig = null;
function _displaySig() {
  try {
    return screen.getAllDisplays()
      .map(d => `${d.id}:${d.bounds.x},${d.bounds.y},${d.bounds.width},${d.bounds.height}@${d.scaleFactor}`)
      .sort().join('|');
  } catch { return null; }
}

function _cursorOverCollapsedPill(bounds) {
  if (!bounds) return false;
  const z = _anchorZone(bounds, 80, 34);
  let cur;
  try { cur = screen.getCursorScreenPoint(); } catch { return false; }
  return cur.x >= z.x && cur.x <= z.x + z.w && cur.y >= z.y && cur.y <= z.y + z.h;
}

function _anchorZone(bounds, zoneW, zoneH, rotate = true) {
  const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());
  const vertical = rotate && surfaceGeometry.anchorOrientation(_pillAnchor()) === 'vertical';
  const zw = vertical ? zoneH : zoneW;
  const zh = vertical ? zoneW : zoneH;
  return {
    x: bounds.x + fx * (bounds.width - zw),
    y: bounds.y + fy * (bounds.height - zh),
    w: zw, h: zh,
  };
}


const PILL_HOVER_POLL_MS = 20;
const PILL_HOVER_INTENT_MS = 100;

function _pushPillHover(win, open) {
  const next = !!open;
  if (state.pillHoverSent === next) return;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('pill-hover', next);
    state.pillHoverSent = next;
  } catch { }
}

function _stripHoverTick(win) {
  let b;
  try { b = win.getBounds(); } catch { return; }
  let c;
  try { c = screen.getCursorScreenPoint(); } catch { return; }
  const over = c.x >= b.x && c.x < b.x + b.width && c.y >= b.y && c.y < b.y + b.height - 8;
  if (state.stripHoverSent === over) return;
  try {
    win.webContents.send('strip-hover', over);
    state.stripHoverSent = over;
  } catch { }
}

function _pillHoverTick() {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  if (state.stripMorphing || state.pillDragging) return;
  if (state.pillViewMode === 'expanded') { _stripHoverTick(win); return; }
  state.stripHoverSent = null;
  if (state.pillViewMode !== 'collapsed') return;

  const nowRect = Date.now();
  let b = state._pillHoverRect;
  if (!b || nowRect - (state._pillHoverRectAt || 0) > 250) {
    try {
      b = win.getBounds();
      state._pillHoverRect = b;
      state._pillHoverRectAt = nowRect;
    } catch { if (!b) return; }
  }

  let cursor;
  try { cursor = screen.getCursorScreenPoint(); } catch { return; }

  let overPill;
  if (state.pillHoverOpen) {
    const z = _anchorZone(b, 180, 100, false);
    overPill = cursor.x >= z.x && cursor.x <= z.x + z.w &&
               cursor.y >= z.y && cursor.y <= z.y + z.h;
  } else {
    overPill = _cursorOverCollapsedPill(b);
  }

  const nowTs = Date.now();
  if (overPill && state.pillHoverBlockedUntilLeave) {
  } else if (overPill) {
    if (!state.pillHoverSince) state.pillHoverSince = nowTs;
    if (!state.pillHoverOpen && nowTs - state.pillHoverSince >= PILL_HOVER_INTENT_MS) {
      state.pillHoverOpen = true;
      _pushPillHover(win, true);
    }
  } else {
    state.pillHoverBlockedUntilLeave = false;
    state.pillHoverSince = 0;
    state.pillHoverOpen = false;
    _pushPillHover(win, false);
  }
}

function startFloatingPillDisplayTracking() {
  if (state.floatingPillTrackInterval) return;
  _startDockFollow();
  state.pillHoverOpen = false;
  state.pillHoverSince = 0;
  if (!state._displayChangeHooked) {
    state._displayChangeHooked = true;
    _lastDisplaySig = _displaySig();
    const resnap = () => setTimeout(() => {
      try {
        if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
        if (state.pillViewMode !== 'collapsed') return;
        _applyCollapsedGlass(state.miniStripWindow);
        const sig = _displaySig();
        if (sig === _lastDisplaySig) return;
        _lastDisplaySig = sig;
        const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || screen.getPrimaryDisplay();
        state.floatingPillLastDisplayId = display.id;
        const cur = state.miniStripWindow.getBounds();
        const { x, y } = pillPositionFor(display, cur.width);
        if (Math.abs(cur.x - x) < 2 && Math.abs(cur.y - y) < 2) return;
        state.miniStripWindow.setPosition(x, y);
        console.log(`[winmgr] move reason=resnap -> ${x},${y} display=${display.id}`);
      } catch { }
    }, 500);
    try {
      screen.on('display-removed', () => { _vibDirty = true; resnap(); });
      screen.on('display-added',   () => { _vibDirty = true; resnap(); });
      screen.on('display-metrics-changed', resnap);
    } catch {}
  }
  if (process.platform === 'win32' && !state._overlayPowerHooked) {
    state._overlayPowerHooked = true;
    try {
      const { powerMonitor } = require('electron');
      powerMonitor.on('resume',        () => _forceWinOverlayVisible(true));
      powerMonitor.on('unlock-screen', () => _forceWinOverlayVisible(true));
    } catch {}
  }
  if (!state.pillHoverPollInterval) {
    state.pillHoverPollInterval = setInterval(_pillHoverTick, PILL_HOVER_POLL_MS);
  }
  state.floatingPillTrackInterval = setInterval(() => {
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
      clearInterval(state.floatingPillTrackInterval);
      state.floatingPillTrackInterval = null;
      if (state.pillHoverPollInterval) {
        clearInterval(state.pillHoverPollInterval);
        state.pillHoverPollInterval = null;
      }
      state._pillHoverRect = null;
      return;
    }
    if (state.stripMorphing) return;
    if (state.pillDragging) return;
    const collapsed = state.pillViewMode === 'collapsed';
    const cursor = screen.getCursorScreenPoint();
    if (collapsed && screen.getAllDisplays().length > 1) {
      const display = screen.getDisplayNearestPoint(cursor);
      if (display.id !== state.floatingPillLastDisplayId) {
        state.floatingPillLastDisplayId = display.id;
        const { x, y } = pillPositionFor(display, state.miniStripWindow.getBounds().width);
        state.miniStripWindow.setPosition(x, y);
        console.log(`[winmgr] move reason=cursor-hop -> ${x},${y} display=${display.id}`);
      }
    }
    if (process.platform === 'darwin') {
      _forceMacOverlayVisible();
    }
    _forceWinOverlayVisible();
    if (!collapsed) return;

    {
      const cur = state.miniStripWindow.getBounds();
      const want = pillPositionFor(_pillDisplay(), cur.width);
      const overWin = cursor.x >= cur.x && cursor.x < cur.x + cur.width &&
                      cursor.y >= cur.y && cursor.y < cur.y + cur.height;
      if (!overWin && (Math.abs(cur.x - want.x) > 2 || Math.abs(cur.y - want.y) > 2)) {
        const now = Date.now();
        const same = state._rehomeLast && state._rehomeLast.x === want.x && state._rehomeLast.y === want.y;
        if (!same || now - state._rehomeLast.at > 600) {
          state._rehomeLast = { x: want.x, y: want.y, at: now };
          try {
            state.miniStripWindow.setPosition(want.x, want.y);
            console.log(`[winmgr] move reason=off-anchor-rehome from ${cur.x},${cur.y} -> ${want.x},${want.y}`);
          } catch {}
        }
      }
    }

    const b = state.miniStripWindow.getBounds();
    const inside = cursor.x >= b.x && cursor.x < b.x + b.width &&
                   cursor.y >= b.y && cursor.y < b.y + b.height;
    if (!inside && state.floatingPillWasInside) state.miniStripWindow.webContents.send('pill-cursor-outside');
    state.floatingPillWasInside = inside;

    if (state._pillHoverRectAt && state._pillHoverRect &&
        (state._pillHoverRect.x !== b.x || state._pillHoverRect.y !== b.y)) {
      state._pillHoverRectAt = 0;
    }
  }, 150);
}

function createPillWindow(store) {
  state.stripStore = store;
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) return;
  if (state.isOnboarding()) return;

  try {
    const savedAnchor = store.get('pillAnchor');
    if (savedAnchor && typeof savedAnchor === 'object') {
      state.pillAnchor = {
        h: surfaceGeometry.ANCHOR_H[savedAnchor.h] !== undefined ? savedAnchor.h : 'center',
        v: surfaceGeometry.ANCHOR_V[savedAnchor.v] !== undefined ? savedAnchor.v : 'bottom',
      };
    }
  } catch { }

  let display = screen.getPrimaryDisplay();
  try { display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || display; } catch { }
  try { store.delete('pillDisplayId'); } catch { }
  const { x, y } = pillPositionFor(display);
  state.floatingPillLastDisplayId = display.id;

  setTimeout(() => { try { for (const d of screen.getAllDisplays()) _ensureAnchorOverlay(d); } catch {} }, 3000);

  const isMac = process.platform === 'darwin';
  const startVisible = store.get('floatingBtnEnabled', true) !== false;
  state.pillHiddenWhenIdle = !startVisible;
  state.pillViewMode = 'collapsed';

  const _bootSize = _pillWinSize();
  state.miniStripWindow = new BrowserWindow({
    width:  _bootSize.w,
    height: _bootSize.h,
    x,
    y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    show: startVisible,
    hasShadow: false,
    thickFrame: false,
    minWidth: _bootSize.w, minHeight: _bootSize.h,
    maxWidth: _bootSize.w, maxHeight: _bootSize.h,
    ...(isMac ? { type: 'panel', visualEffectState: 'active' } : {}),
    webPreferences: {
      preload:              path.join(__dirname, '..', 'preload-strip.js'),
      contextIsolation:     true,
      nodeIntegration:      false,
      backgroundThrottling: false,
    },
  });
  const win = state.miniStripWindow;
  keepOutOfWindowList(win);
  _restoreCollapsedChrome(win);
  _lastStripVib = null;
  _vibDirty = false;

  win.webContents.on('will-navigate', (e) => e.preventDefault());
  attachContextMenu(win, store, 'strip');

  win.webContents.on('console-message', ({ level, message, lineNumber: line, sourceId }) => {
    const m = typeof message === 'string' ? message : String(message == null ? '' : message);
    if (level === 'warning' || level === 'error') {
      const file = sourceId ? String(sourceId).split('/').pop() : '';
      const where = file ? ` (${file}:${line})` : '';
      console.log(`[strip:${level === 'error' ? 'error' : 'warn'}]`, m + where);
      return;
    }
    if (m.includes('[tts]') || m.includes('[status]') || m.includes('[qn]') || m.includes('[meetings]')) console.log('[strip]', m);
  });

  const _hardResetStripVibrancy = () => {
    if (!isMac || win.isDestroyed()) return;
    if (state.pillViewMode !== 'expanded') { _setStripVib(win, null); return; }
    _setStripVib(win, null, true); _setStripVib(win, 'hud', true);
  };
  const _applyStripMacOverlay = () => {
    if (!isMac || win.isDestroyed()) return;
    if (!win.isAlwaysOnTop()) {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setAlwaysOnTop(true, 'screen-saver', 1);
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      console.log('[winmgr] deferred overlay re-assert: alwaysOnTop re-applied');
    }
  };
  const _reassertStripSpace = () => {
    if (!isMac || win.isDestroyed()) return;
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    if (state.pillViewMode !== 'expanded') { _setStripVib(win, null); return; }
    _setStripVib(win, 'hud');
  };
  const _scheduleDeferredStripOverlay = () => {
    if (state._stripOverlayRestoreTimer) return;
    let retried = false;
    const fire = () => {
      state._stripOverlayRestoreTimer = null;
      if (win.isFocused()) {
        win.once('blur', () => { if (!win.isDestroyed()) _scheduleDeferredStripOverlay(); });
        return;
      }
      if (_isMainActivationInFlight() || Date.now() < (state._spaceTransitionUntil || 0)) {
        if (!retried) {
          retried = true;
          state._stripOverlayRestoreTimer = setTimeout(fire, 300);
        }
        return;
      }
      if (isMac) _applyStripMacOverlay();
    };
    state._stripOverlayRestoreTimer = setTimeout(fire, 900);
  };
  win.once('closed', () => {
    if (state._stripOverlayRestoreTimer) { clearTimeout(state._stripOverlayRestoreTimer); state._stripOverlayRestoreTimer = null; }
  });

  if (isMac) {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } else win.setAlwaysOnTop(true, 'screen-saver', 1);

  win.on('always-on-top-changed', (_, isOnTop) => {
    if (isOnTop || win.isDestroyed()) return;
    if (isMac) {
      state._spaceTransitionUntil = Date.now() + 1000;
      _vibDirty = true;
      _reassertStripSpace();
      _scheduleDeferredStripOverlay();
      return;
    }
    win.setAlwaysOnTop(true, 'screen-saver', 1);
  });

  if (isMac) {
    win.on('show', () => { assertRegularPolicy('show'); _reassertStripSpace(); _vibDirty = true; _hardResetStripVibrancy(); });
    win.on('focus', () => {
      assertRegularPolicy('focus');
      setTimeout(() => assertRegularPolicy('focus-recheck'), 250);
    });
    if (!state._stripVibrancyPowerHooked) {
      state._stripVibrancyPowerHooked = true;
      try {
        const { powerMonitor } = require('electron');
        powerMonitor.on('resume',        () => { _vibDirty = true; _hardResetStripVibrancy(); });
        powerMonitor.on('unlock-screen', () => { _vibDirty = true; _hardResetStripVibrancy(); });
      } catch {}
    }
    const _vibrancyGuard = setInterval(() => {
      if (win.isDestroyed()) { clearInterval(_vibrancyGuard); return; }
      if (!win.isVisible()) return;
      if (state.stripMorphing) return;
      if (state.pillViewMode !== 'expanded') { _setStripVib(win, null); return; }
      if (_vibDirty) {
        _vibDirty = false;
        if (backdrop.isNativeShape(win)) {
          console.log('[winmgr] vibrancy dirty flag cleared — native path owns the glass, nothing rebuilt');
          return;
        }
        _hardResetStripVibrancy();
        console.log('[winmgr] vibrancy rebuilt (dirty after Space/display/wake event)');
      }
    }, 2000);
    win.once('closed', () => clearInterval(_vibrancyGuard));
  }

  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    if (isMac) { _applyStripMacOverlay(); _makeNonActivatingPanel(win); }
    _forceMacOverlayVisible();
    setTimeout(() => {
      if (win.isDestroyed()) return;
      const stripSettings = { ...STRIP_DEFAULTS, ...store.get("stripSettings", {}) };
      win.webContents.send("strip-settings-updated", stripSettings);
      win.webContents.send("strip-theme-changed", state.currentAppTheme);
      win.webContents.send("pill-anchor", _pillAnchor());
      if (state.recentApps && state.recentApps.length) {
        const ctx = { apps: state.recentApps, currentFocusedExe: state.currentFocusedExe || null };
        win.webContents.send("pill-app-context", ctx);
        win.webContents.send("strip-app-context", ctx);
      }
      if (state.lastImportedConversationMeta && Array.isArray(state.lastConversation) && state.lastConversation.length) {
        win.webContents.send("conversation-loaded", {
          id: state.lastImportedConversationMeta.id,
          title: state.lastImportedConversationMeta.title || "",
          source: state.lastImportedConversationMeta.source || "",
          messageCount: Math.floor(state.lastConversation.length / 2),
          conversationHistory: state.lastConversation,
        });
      }
    }, 200);
  });

  const _applyNativeGlassForViewMode = () => {
    if (win.isDestroyed() || !backdrop.isNativeShape(win)) return false;
    if (state.stripMorphing) return true;
    try {
      if (state.pillViewMode === 'expanded') backdrop.setMaterial(win, 'acrylic');
      else _applyCollapsedGlass(win);
    } catch {}
    return true;
  };

  const IS_WIN_GLASS = process.platform === "win32";
  let _applyWcaForViewMode = () => {};
  if (IS_WIN_GLASS) {
    _applyWcaForViewMode = () => {
      if (_applyNativeGlassForViewMode()) return;
      if (state.stripMorphing) return;
      const expanded = state.pillViewMode === 'expanded';
      if (expanded) _applyWcaAccentPolicy(win);
      else {
        _clearWcaAccentPolicy(win);
        _clearGlassFlag(win);
      }
      _applyDwmRoundedCorners(win, expanded);
    };
  }

  {
    const _attachBackdrop = () => {
      if (win.isDestroyed()) return false;
      const res = backdrop.attach(win, {
        material: 'acrylic',
        killSystemBackdrop: true,
        disableDwmRounding: true,
        shape: { x: 0, y: 0, radius: PANEL_RADIUS },
      });
      const native = backdrop.isNativeShape(win);
      state._stripEdge = null;
      if (native) {
        backdrop.setMaterial(win, 'acrylic');
        const _diag = {};
        for (const k of ['hwnd', 'osBuild', 'hostBackdropFallback',
                         'contentViewClass', 'contentViewIsVisualEffect',
                         'subviewIndex', 'subviewCount', 'hasMask', 'maskOnContainer',
                         'materialLive', 'reduceTransparency', 'geometry']) {
          if (res && res[k] !== undefined) _diag[k] = res[k];
        }
        console.log('[backdrop] strip window on the composition engine', JSON.stringify(_diag));
        if (res && res.contentViewIsVisualEffect) {
          console.warn('[backdrop] WARNING: contentView IS an NSVisualEffectView — our masked view is nested inside an UNMASKED full-rect material. Expect a doubled/unclipped glass look.');
        }
      } else if (res && res.reason && res.reason !== 'unsupported-platform') {
        console.log(`[backdrop] not attached to strip window (${res.reason}) — falling back to WCA glass`);
      }
      return native;
    };
    win.once("ready-to-show", () => {
      const _native = _attachBackdrop();
      _applyNativeGlassForViewMode();
      if (!process.platform.startsWith('win')) {
        if (_native) {
          const _nativeGuard = setInterval(() => {
            if (win.isDestroyed()) { clearInterval(_nativeGuard); return; }
            if (win.isVisible()) { try { _applyNativeGlassForViewMode(); } catch {} }
          }, 3000);
          win.once('closed', () => clearInterval(_nativeGuard));
          win.on('show', () => { try { _applyNativeGlassForViewMode(); } catch {} });
        }
        return;
      }
      if (!_native) _killSystemBackdrop(win);
      _applyWcaForViewMode();
      const _wcaGuard = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(_wcaGuard); return; }
        if (win.isVisible()) { try { _applyWcaForViewMode(); } catch {} }
      }, 3000);
      win.once('closed', () => clearInterval(_wcaGuard));
      win.on('show', () => { try { _applyWcaForViewMode(); } catch {} });
    });
  }

  win._targetOpacity = 1;
  win.setOpacity(1);
  win.once("ready-to-show", () => win.setOpacity(1));
  win.webContents.once("did-finish-load", () => {
    win.setOpacity(1);
    win.webContents.send("strip-opacity-mode", "solid");
  });

  win.loadFile(path.join(__dirname, '..', 'mini-strip.html'));
  _lockWindowOpen(win);

  let _stripResizing = false;
  win.on('will-resize', () => { _stripResizing = true; state._stripResizing = true; });

  win.on('resize', () => {
    if (state.stripMorphing) return;
    if (state._budLifting) return;
    if (_scaleRelaxed === win) return;
    if (win.isDestroyed()) return;
    const [w, h] = win.getSize();
    console.log(`[strip-resize] ${w} × ${h}`);
    if (state.pillViewMode !== 'expanded') {
      try { _applyCollapsedGlass(win); } catch {}
    }
  });

  win.on('moved', () => {
    if (_stripResizing) return;
    if (state.stripMorphing) return;
    if (state.pillViewMode !== 'expanded') return;
    if (win.isDestroyed()) return;
    if (_stripDragLive || state._stripSnapApplying || state._budLifting || state._dockFollowing) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
    const { x: wx, y: wy, width: ww, height: wh } = display.workArea;
    const newX = Math.max(wx, Math.min(bounds.x, wx + ww - bounds.width));
    const newY = Math.max(wy, Math.min(bounds.y, wy + wh - bounds.height));
    if (Math.abs(newX - bounds.x) > 2 || Math.abs(newY - bounds.y) > 2) win.setPosition(newX, newY);
    store.set('stripPosition', { x: bounds.x, y: bounds.y });
  });

  let _stripDragTimer = null;
  let _stripOvTick = 0;
  let _stripDragLive = false;
  let _stripDragDisplayId = null;
  let _stripGlide = null;
  let _stripHookArmed = false;
  const _stripDrop = () => {
    if (!_stripDragLive) return;
    _stripDragLive = false; state._stripDragLive = false;
    clearTimeout(_stripDragTimer);
    try { const { uIOhook } = require('uiohook-napi'); uIOhook.off('mouseup', _stripDrop); } catch {}
    _hideAnchorOverlay();
    try {
      if (win.isDestroyed() || state.pillViewMode !== 'expanded' || state.stripMorphing) { state.pillDragging = false; return; }
      const b2 = win.getBounds();
      const d2 = screen.getDisplayNearestPoint({ x: b2.x + b2.width / 2, y: b2.y + b2.height / 2 });
      state.floatingPillLastDisplayId = d2.id;
      const best = _nearestAnchorTo(d2, b2);
      setPillAnchor(store, { h: best.h, v: best.v });
      const to = _panelBoundsFromPill(store);
      state._stripSnapApplying = true;
      clearInterval(_stripGlide);
      const steps = 11;
      let i = 0;
      _stripGlide = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(_stripGlide); state._stripSnapApplying = false; state.pillDragging = false; return; }
        i++;
        const e = 1 - Math.pow(1 - i / steps, 3);
        try { win.setPosition(Math.round(b2.x + (to.x - b2.x) * e), Math.round(b2.y + (to.y - b2.y) * e)); } catch {}
        if (i >= steps) {
          clearInterval(_stripGlide);
          setTimeout(() => { state._stripSnapApplying = false; }, 80);
          state.pillDragging = false;
          try { store.set('stripPosition', { x: to.x, y: to.y }); } catch {}
          console.log(`[winmgr] strip snapped to anchor ${best.h}-${best.v}`);
        }
      }, 16);
    } catch (e) {
      state.pillDragging = false;
      console.warn('[winmgr] strip snap failed:', e.message);
    }
  };
  win.on('move', () => {
    if (state.stripMorphing || state.pillViewMode !== 'expanded') return;
    if (state._stripSnapApplying || win.isDestroyed()) return;
    const b = win.getBounds();
    const display = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    if (!_stripDragLive) {
      _stripDragLive = true; state._stripDragLive = true;
      _stripDragDisplayId = display.id;
      state.pillDragging = true;
      _showAnchorOverlay(display, b);
      _stripHookArmed = false;
      try { const { uIOhook } = require('uiohook-napi'); uIOhook.on('mouseup', _stripDrop); _stripHookArmed = true; } catch {}
    } else if (display.id !== _stripDragDisplayId) {
      _stripDragDisplayId = display.id;
      _showAnchorOverlay(display, b);
    }
    const { nearest } = _anchorSpotsFor(display, b);
    _hotAnchorOverlay(nearest);
    if ((++_stripOvTick % 3) === 0) {
      const ov = state._anchorOverlayActive;
      if (ov && !ov.isDestroyed()) {
        try {
          if (process.platform === 'darwin') ov.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
          ov.moveTop();
        } catch {}
      }
    }
    clearTimeout(_stripDragTimer);
    _stripDragTimer = setTimeout(_stripDrop, _stripHookArmed ? 1500 : 400);
  });

  win.on('resized', () => {
    _stripResizing = false; state._stripResizing = false;
    if (state.stripMorphing) return;
    if (state._budLifting) return;
    if (state.pillViewMode !== 'expanded') return;
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
    const { x: wx, y: wy, width: ww, height: wh } = display.workArea;
    const newX = Math.max(wx, Math.min(bounds.x, wx + ww - bounds.width));
    const newY = Math.max(wy, Math.min(bounds.y, wy + wh - bounds.height));
    if (newX !== bounds.x || newY !== bounds.y) win.setPosition(newX, newY);
    store.set('stripPosition', { x: newX, y: newY });
    if (process.platform === 'win32') _applyStripClipRegion(win);
  });

  win.on('closed', () => {
    try { backdrop.detach(win); } catch {}
    state.miniStripWindow = null;
    state.stripUserHeight = null;
    state.pillViewMode = 'collapsed';
    state.stripGlass = false;
    clearInterval(state.floatingPillTrackInterval);
    state.floatingPillTrackInterval = null;
    if (state.pillHoverPollInterval) {
      clearInterval(state.pillHoverPollInterval);
      state.pillHoverPollInterval = null;
    }
    state._pillHoverRect = null;
    state.pillHoverSent = false;
    stopStripCursorTracking();
  });

  startFloatingPillDisplayTracking();
  startStripCursorTracking();
}

function destroyPillWindow() {
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
    try { backdrop.detach(state.miniStripWindow); } catch {}
    state.miniStripWindow.close();
  }
}

function setPillVisible(visible, store) {
  state.pillHiddenWhenIdle = !visible;
  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
    if (visible && store) createPillWindow(store);
    return;
  }
  if (state.pillViewMode !== 'collapsed') return;
  if (visible) state.miniStripWindow.show();
  else state.miniStripWindow.hide();
}

function notifyFloatingBtn(btnState) {
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
    state.miniStripWindow.webContents.send('floating-btn-state', { state: btnState });
  }
}

function createTray(store) {
  if (state.tray) {
    try { state.tray.destroy(); } catch {}
    state.tray = null;
  }
  const isWin = process.platform === 'win32';
  if (isWin) {
    const _brand = require('./brand');
    if (_brand.isEnterprise()) {
      const ico = _brand.appIco();
      const own = ico ? null : _brand.appImage(null);
      const img = own ? nativeImage.createFromPath(own) : null;
      state.tray = new Tray(ico || (img && !img.isEmpty() ? img.resize({ width: 32, height: 32, quality: 'best' }) : nativeImage.createEmpty()));
    } else {
      state.tray = new Tray(WIN_TRAY_ICON_PATH);
    }
  } else {
    const _companyLogo = require('./brand').logoFile();
    const _quickmindGlyph = require('./brand').isEnterprise() ? null : path.join(__dirname, '..', 'icons', 'icon-black-transparent.png');
    const _src = _companyLogo || _quickmindGlyph;
    const icon = _src ? nativeImage.createFromPath(_src).resize({ width: _companyLogo ? 18 : 22, height: _companyLogo ? 18 : 22 }) : nativeImage.createEmpty();
    if (process.platform === "darwin" && !_companyLogo && _src) icon.setTemplateImage(true);
    state.tray = new Tray(icon);
  }

  require('./trayController').attach(state.tray, store, {
    activateOverlay: () => activateOverlay(),
    expandStrip: () => expandStrip(store, { screenContext: "", mode: "command" }),
    setGlass: (on) => {
      store.set("disableNativeGlass", !on);
      setGlassDisabled(!on);
      try { backdrop.setDisabled(!on); } catch {}
      require('./relaunch').relaunchApp();
    },
    quit: () => {
      try { require('./crashLog').breadcrumb('tray Quit clicked → app.quit()'); } catch {}
      state.isQuitting = true;
      app.quit();
    },
  });
}


function activateOverlay() {
  if (!activateMainWindow()) return;
  state.mainWindow.webContents.send("overlay-activated", {});
}

function createOnboardingWindow(store) {
  if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
    state.onboardingWindow.show();
    state.onboardingWindow.focus();
    return;
  }
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workAreaSize;

  const CANVAS_W = 1320;
  const CANVAS_H = 920;
  const MARGIN = 120;
  const scale = Math.min((sw - MARGIN) / CANVAS_W, (sh - MARGIN) / CANVAS_H, 1);
  let onboardingWidth = Math.max(640, Math.round(CANVAS_W * scale));
  let onboardingHeight = Math.max(440, Math.round(CANVAS_H * scale));
  onboardingWidth &= ~1;
  onboardingHeight &= ~1;

  const isMac = process.platform === 'darwin';
  const uiScale = Math.min(onboardingWidth / CANVAS_W, onboardingHeight / CANVAS_H);

  const _lg = (isMac && store) ? liquidGlass.decide(store) : { use: false };
  let useLiquidGlass = !!_lg.use;

  state.onboardingWindow = new BrowserWindow({
    width: onboardingWidth,
    height: onboardingHeight,
    x: Math.round((sw - onboardingWidth) / 2),
    y: Math.round((sh - onboardingHeight) / 2),
    frame: false,
    transparent: !isMac || useLiquidGlass,
    backgroundColor: '#00000000',
    resizable: false,
    show: false,
    hasShadow: true,
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', ...(useLiquidGlass ? {} : { vibrancy: 'hud', visualEffectState: 'active' }) }
      : { titleBarStyle: 'hidden', ...(require('./brand').isEnterprise() ? {} : { icon: WIN_ICON_PATH }) }),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (isMac) { try { state.onboardingWindow.setWindowButtonVisibility(false); } catch {} }

  if (useLiquidGlass && liquidGlass.apply(state.onboardingWindow) < 0) {
    useLiquidGlass = false;
    try { state.onboardingWindow.setVibrancy('hud'); } catch { }
    liquidGlass.blockAuto(store, 'the glass failed to attach');
    console.warn('[liquid-glass] onboarding: failed to attach — using the standard material');
  }
  if (isMac && store) { try { store.set('liquidGlassInUse', useLiquidGlass); } catch { } }
  if (isMac) console.log(`[liquid-glass] onboarding ${useLiquidGlass ? 'ON' : 'off'} (${_lg.mode || 'n/a'}: ${_lg.reason || 'no store'})`);

  const _applyOnboardingGlass = () => {
    if (process.platform !== 'win32' || _glassDisabled || !_winRgn) return;
    _applyWcaAccentPolicy(state.onboardingWindow);
    _applyDwmRoundedCorners(state.onboardingWindow);
    try {
      const hwnd = Number(state.onboardingWindow.getNativeWindowHandle().readBigInt64LE(0));
      _winRgn.setWindowPos(hwnd, 0, 0, 0, 0, 0, 0x37);
    } catch {}
  };

  state.onboardingWindow.webContents.once("did-finish-load", async () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      state.onboardingWindow.webContents.setZoomFactor(uiScale);
      if (isMac) {
        let _t = backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT;
        if (store) { try { _t = require('../ipc/settings').glassTintFor(store); } catch { } }
        try { await state.onboardingWindow.webContents.insertCSS(liquidGlass.onboardingCardCss(_t, { liquid: useLiquidGlass })); } catch { }
        if (!state.onboardingWindow || state.onboardingWindow.isDestroyed()) return;
      }
      _applyOnboardingGlass();
      state.onboardingWindow.show();
      state.onboardingWindow.focus();
      setTimeout(_applyOnboardingGlass, 120);
      if (isMac && !useLiquidGlass) try { state.onboardingWindow.setVibrancy('hud'); } catch {}
    }
  });

  state.onboardingWindow.loadFile(path.join(__dirname, "..", "onboarding.html"));
  _lockWindowOpen(state.onboardingWindow);
}

function createOverlayWindow(store) {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    state.mainWindow.show();
    state.mainWindow.focus();
    return;
  }
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workAreaSize;

  const saved = store.get("windowBounds");
  const { width: defaultW, height: defaultH } = defaultMainWindowSize(display.workArea);
  let winW, winH, winX, winY;
  if (saved && saved.width && saved.height) {
    winW = Math.min(Math.max(saved.width,  720), sw);
    winH = Math.min(Math.max(saved.height, 500), sh);
    winX = Math.max(0, Math.min(saved.x, sw - 100));
    winY = Math.max(0, Math.min(saved.y, sh - 100));
    if (!store.get('mainWindowGrown')) {
      const grown = grownMainWindowBounds({ x: winX, y: winY, width: winW, height: winH }, display.workArea);
      if (grown) {
        ({ x: winX, y: winY, width: winW, height: winH } = grown);
        store.set('windowBounds', grown);
      }
      store.set('mainWindowGrown', true);
    }
  } else {
    winW = defaultW;
    winH = defaultH;
    winX = Math.round((sw - winW) / 2);
    winY = Math.round((sh - winH) / 2);
  }

  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  const isWin11 = isWin && (() => {
    try { return parseInt(require('os').release().split('.')[2] || '0', 10) >= 22000; }
    catch { return false; }
  })();
  const useNativeWindow = isMac || isWin11;
  const _lg = isMac ? liquidGlass.decide(store) : { use: false };
  let useLiquidGlass = !!_lg.use;
  state.mainWindowLiquidGlass = useLiquidGlass;
  try { backdrop.setMacLiquidGlass(useLiquidGlass); } catch {}
  if (isMac) console.log(`[liquid-glass] ${useLiquidGlass ? 'ON' : 'off'} (${_lg.mode}: ${_lg.reason})`);

  if (isMac) { try { store.set('liquidGlassInUse', useLiquidGlass); } catch {} }
  const _revealAtReady = isMac && useLiquidGlass;
  const _winGlassMode = isWin11 ? require('./winMainGlass').winMainGlassMode() : null;
  state.mainWindow = new BrowserWindow({
    width:     winW,
    height:    winH,
    x:         winX,
    y:         winY,
    minWidth:  720,
    minHeight: 500,
    frame: false,
    transparent: !useNativeWindow || useLiquidGlass,
    backgroundColor: '#00000000',
    hasShadow: isWin11 ? true : (isWin ? false : true),
    thickFrame: isWin,
    alwaysOnTop: store.get("alwaysOnTop"),
    skipTaskbar: false,
    resizable: true,
    minimizable: true,
    maximizable: true,
    show: !isWin11 && !_revealAtReady,
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 13, y: 16 },
          ...(useLiquidGlass ? {} : { vibrancy: 'hud', visualEffectState: 'active' }),
          maximizable: false,
        }
      : (require('./brand').isEnterprise() ? {} : { icon: WIN_ICON_PATH })),
    ...(isWin11 ? { backgroundMaterial: 'acrylic' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      ...(useLiquidGlass ? { additionalArguments: ['--qm-liquid-glass'] } : {}),
      ...(_winGlassMode === 'composition' ? { additionalArguments: ['--qm-win-glass'] } : {}),
    },
  });

  const opacity = Math.min(1, Math.max(0.1, store.get("opacity", 1.0)));
  state.mainWindow.setOpacity(opacity);
  if (useLiquidGlass) {
    try { state.mainWindow.setWindowButtonVisibility(true); } catch {}
    if (liquidGlass.apply(state.mainWindow) < 0) {
      useLiquidGlass = false;
      state.mainWindowLiquidGlass = false;
      try { store.set('liquidGlassInUse', false); } catch {}
      try { state.mainWindow.setVibrancy('hud'); } catch {}
      try { backdrop.setMacLiquidGlass(false); } catch {}
      liquidGlass.blockAuto(store, 'the glass failed to attach');
      state.mainWindow.webContents.once('dom-ready', () => {
        try { state.mainWindow.webContents.executeJavaScript("document.documentElement.classList.remove('qm-liquid-glass')"); } catch {}
      });
      console.warn('[liquid-glass] failed to attach — this launch uses the standard material');
    }
  }
  if (_revealAtReady) {
    const _mw = state.mainWindow;
    let _revealed = false;
    const _reveal = () => {
      if (_revealed) return;
      _revealed = true;
      try { if (!_mw.isDestroyed() && !_mw.isVisible()) _mw.show(); } catch {}
    };
    _mw.once('ready-to-show', _reveal);
    setTimeout(_reveal, 1500);
  }
  state.mainWindow.loadFile(path.join(__dirname, '..', 'overlay.html'));
  _lockWindowOpen(state.mainWindow);
  _wireUiScale(state.mainWindow, store);
  attachContextMenu(state.mainWindow, store, 'overlay');

  let _suppressBoundsSave = false;

  if (isWin11) {
    const DWMWA_SYSTEMBACKDROP_TYPE = 38;
    const DWMSBT_NONE = 1;

    let _mainGlass = _winGlassMode;
    if (_mainGlass === 'composition' && !_glassDisabled) {
      let attached = false;
      try {
        backdrop.attach(state.mainWindow, {
          material: 'acrylic',
          killSystemBackdrop: true,
          disableDwmRounding: false,
          shape: { x: 0, y: 0, radius: WIN11_MAIN_RADIUS },
        });
        attached = backdrop.isNativeShape(state.mainWindow);
        if (attached) backdrop.setMaterial(state.mainWindow, 'acrylic');
      } catch (e) { console.warn('[acrylic] composition attach failed:', e.message); }
      if (attached) {
        const _shapeForState = () => {
          try {
            if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
            backdrop.setShape(state.mainWindow, { x: 0, y: 0, radius: state.mainWindow.isMaximized() ? 0 : WIN11_MAIN_RADIUS });
          } catch { }
        };
        state.mainWindow.on('maximize', _shapeForState);
        state.mainWindow.on('unmaximize', _shapeForState);
      } else {
        _mainGlass = 'system';
      }
    } else if (_mainGlass === 'composition') {
      _mainGlass = 'system';
    }
    if (_winGlassMode === 'composition' && _mainGlass !== 'composition') {
      try { state.mainWindow.webContents.executeJavaScript("document.documentElement.classList.remove('qm-win-glass')"); } catch { }
    }
    state.mainWindowGlassMode = _mainGlass;
    console.log(`[acrylic] main window glass: ${_mainGlass}`);

    const _applyGlass = (label = '') => {
      if (_mainGlass !== 'wca') return;
      try {
        if (_glassDisabled) return;
        if (!_winRgn || !state.mainWindow || state.mainWindow.isDestroyed()) return;
        const hwnd = Number(state.mainWindow.getNativeWindowHandle().readBigInt64LE(0));
        const rDwm = _winRgn.dwmSetAttr(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, [DWMSBT_NONE], 4);
        const ap = { AccentState: 4, AccentFlags: 0, GradientColor: wcaTint(), AnimationId: 0 };
        const rWca = _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
        _applyDwmRoundedCorners(state.mainWindow);
        const rSwp = _winRgn.setWindowPos(hwnd, 0, 0, 0, 0, 0, 0x37);
        if (label) console.log(`[acrylic] apply(${label}) dwm=${rDwm}(0=ok) wca=${rWca}(1=ok) swp=${rSwp}(1=ok)`);
      } catch (e) { console.error('[acrylic] WCA glass apply failed:', e.message); }
    };
    const _reapplyGlass = () => {
      setTimeout(_applyGlass, 60);
      setTimeout(_applyGlass, 350);
    };
    const MAX_ANIM_MS = 300;
    const _reapplyGlassAfterAnim = () => {
      setTimeout(_applyGlass, MAX_ANIM_MS + 20);
      setTimeout(_applyGlass, MAX_ANIM_MS + 400);
    };

    let _shieldToken = 0;
    const _setBg = (bg, fade) => {
      try {
        const wc = state.mainWindow.webContents;
        return wc.executeJavaScript(`
          (() => {
            const el = document.documentElement;
            el.style.transition = ${fade ? "'background 240ms cubic-bezier(0.4, 0, 0.2, 1)'" : "'none'"};
            el.style.background = '${bg}';
          })();`, true);
      } catch { return Promise.resolve(); }
    };
    const SHIELD_HOLD_MS = MAX_ANIM_MS + 80;
    const _shieldTransition = () => {
      const token = ++_shieldToken;
      _setBg('rgb(17, 17, 22)', false);
      setTimeout(() => {
        if (token !== _shieldToken) return;
        _setBg('transparent', true);
      }, SHIELD_HOLD_MS);
    };
    state._shieldMainWindowSolid = () => {
      _shieldToken++;
      try {
        return state.mainWindow.webContents.executeJavaScript(`
          new Promise((resolve) => {
            const el = document.documentElement;
            el.style.transition = 'none';
            el.style.background = 'rgb(17, 17, 22)';
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          });`, true).catch(() => {});
      } catch { return Promise.resolve(); }
    };
    const _onStateChange = () => { _shieldTransition(); _reapplyGlassAfterAnim(); };

    _applyGlass('pre-show');
    state.mainWindow.once('ready-to-show', () => {
      _applyGlass('ready-to-show');
      const targetOpacity = Math.min(1, Math.max(0.1, store.get("opacity", 1.0)));
      if (_mainGlass !== 'wca') {
        try {
          if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
          state.mainWindow.setOpacity(targetOpacity);
          state.mainWindow.show();
        } catch { }
        return;
      }
      state.mainWindow.setOpacity(0);
      try { state.mainWindow.show(); } catch {}
      _reapplyGlass();

      let _revealed = false;
      const _reveal = () => {
        if (_revealed) return;
        _revealed = true;
        try {
          if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
          _applyGlass('reveal');
          state.mainWindow.setOpacity(targetOpacity);
        } catch {}
      };

      // Wake the WCA acrylic with the maximize→restore cycle — the ONLY trigger
      setTimeout(() => {
        try {
          if (!state.mainWindow || state.mainWindow.isDestroyed() || !state.mainWindow.isVisible() || state.mainWindow.isMaximized()) { _reveal(); return; }
          state.mainWindow.maximize();
          setTimeout(() => {
            try {
              if (!state.mainWindow || state.mainWindow.isDestroyed()) { _reveal(); return; }
              state.mainWindow.unmaximize();
              setTimeout(_reveal, 320);
            } catch { _reveal(); }
          }, 320);
        } catch (e) {
          console.error('[acrylic] invisible max-cycle failed:', e.message);
          _reveal();
        }
      }, 60);
      setTimeout(() => {
        try {
          if (state.mainWindow && !state.mainWindow.isDestroyed() && state.mainWindow.getOpacity() < 0.1) {
            _reveal();
          }
        } catch {}
      }, 1400);
      setTimeout(() => _applyGlass('t+1600'), 1600);
      setTimeout(() => _applyGlass('t+3000'), 3000);
    });
    setTimeout(() => {
      try {
        if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.isVisible()) {
          _applyGlass('failsafe-show');
          state.mainWindow.show();
        }
      } catch {}
    }, 3000);
    state.mainWindow.webContents.on('console-message', ({ level, message, lineNumber: line, sourceId }) => {
      const m = typeof message === 'string' ? message : String(message == null ? '' : message);
      if (level === 'warning' || level === 'error') {
        const file = sourceId ? String(sourceId).split('/').pop() : '';
        const where = file ? ` (${file}:${line})` : '';
        console.log(`[overlay:${level === 'error' ? 'error' : 'warn'}]`, m + where);
        return;
      }
      if (m.includes('[meetings]')) console.log('[overlay]', m);
    });
    state.mainWindow.webContents.on('did-finish-load', _reapplyGlass);
    state.mainWindow.on('show', _reapplyGlass);
    state.mainWindow.on('focus', () => _applyGlass());
    state.mainWindow.on('maximize',   _onStateChange);
    state.mainWindow.on('unmaximize', _onStateChange);
    state.mainWindow.on('restore',    _onStateChange);
    state.mainWindow.on('minimize',   () => state._shieldMainWindowSolid && state._shieldMainWindowSolid());
    state.mainWindow.on('show', () => {
      if (!state._mainShieldedForHide) return;
      state._mainShieldedForHide = false;
      _onStateChange();
    });
    state.mainWindow.once('closed',   () => { state._shieldMainWindowSolid = null; });
  }

  if (isWin && !isWin11) {
    state.mainWindow.once("ready-to-show", () => {
      if (_winRgn && !_glassDisabled && state.mainWindow && !state.mainWindow.isDestroyed()) {
        try {
          const hwnd = Number(state.mainWindow.getNativeWindowHandle().readBigInt64LE(0));
          const ap = { AccentState: 4, AccentFlags: 0, GradientColor: wcaTint(), AnimationId: 0 };
          _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
        } catch (e) { console.error('[wca-overlay]', e.message); }
      }
      _applyDwmRoundedCorners(state.mainWindow);
    });
  }

  const saveBounds = () => {
    if (_suppressBoundsSave) return;
    if (!state.mainWindow || state.mainWindow.isDestroyed() || state.mainWindow.isMaximized() || state.mainWindow.isMinimized()) return;
    try { if (state.mainWindow.isFullScreen()) return; } catch {}
    store.set("windowBounds", state.mainWindow.getBounds());
  };
  state.mainWindow.on("resized", saveBounds);
  state.mainWindow.on("moved",   saveBounds);

  const _boundsFillKind = () => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return null;
    try {
      const wb = w.getBounds();
      const d = screen.getDisplayMatching(wb);
      const near = (r) => wb.width >= r.width - 6 && wb.height >= r.height - 6;
      if (near(d.bounds)) return 'fullscreen';
      if (near(d.workArea)) return 'maximized';
    } catch {}
    return null;
  };
  const _fillKind = () => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return null;
    try {
      if (w.isFullScreen()) return 'fullscreen';
      if (w.isMaximized()) return 'maximized';
    } catch {}
    return _boundsFillKind();
  };
  let _lastFilled = null;
  let _lastFsKind = null;
  const _updateFilledClass = (why) => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return;
    const kind = _fillKind();
    const filled = kind !== null;
    if (filled !== _lastFilled) {
      _lastFilled = filled;
      console.log(`[winmgr] filled=${filled} (${kind || 'windowed'}, ${why})`);
      w.webContents.executeJavaScript(
        `try{document.documentElement.classList.toggle('qm-fullscreen', ${filled ? 'true' : 'false'});}catch(e){}`, true
      ).catch(() => {});
    }
    return kind;
  };
  state.mainWindow.on('resize',            () => _updateFilledClass('resize'));
  state.mainWindow.on('maximize',          () => _updateFilledClass('maximize'));
  state.mainWindow.on('unmaximize',        () => _updateFilledClass('unmaximize'));
  state.mainWindow.on('enter-full-screen', () => _updateFilledClass('enter-full-screen'));
  state.mainWindow.on('leave-full-screen', () => _updateFilledClass('leave-full-screen'));
  state.mainWindow.webContents.on('did-finish-load', () => { _lastFilled = null; _updateFilledClass('load'); });

  const _rebuildMainGlass = (w) => {
    if (!w || w.isDestroyed()) return;
    if (state.mainWindowLiquidGlass) {
      liquidGlass.apply(w, { radius: _fillKind() ? 0 : liquidGlass.LIQUID_GLASS_RADIUS });
      return;
    }
    try { w.setVibrancy(null); w.setVibrancy('hud'); } catch {}
  };

  // ── macOS FULLSCREEN TRANSITION SHIELD ────────────────────────────────────
  let _fsShieldUp = false;
  let _vibrancyResetPending = false;
  if (isMac) {
    let _shieldTok = 0;
    const _setGround = (bg, fadeMs) => {
      const w = state.mainWindow;
      if (!w || w.isDestroyed()) return;
      try {
        w.webContents.executeJavaScript(
          `(() => { const el = document.documentElement;
             el.style.transition = ${fadeMs ? `'background ${fadeMs}ms ease'` : "'none'"};
             el.style.background = '${bg}'; })();`, true
        ).catch(() => {});
      } catch {}
    };
    const _shieldOn = (why) => {
      const tok = ++_shieldTok;
      _fsShieldUp = true;
      console.log(`[winmgr] fullscreen shield ON (${why})`);
      _setGround('rgb(18,18,18)', 0);
      setTimeout(() => { if (tok === _shieldTok) _shieldOff('failsafe'); }, 1800);
    };
    const _shieldOff = (why) => {
      if (!_fsShieldUp) return;
      const tok = ++_shieldTok;
      setTimeout(() => {
        if (tok !== _shieldTok) return;
        _fsShieldUp = false;
        console.log(`[winmgr] fullscreen shield off (${why})`);
        if (_vibrancyResetPending) {
          _vibrancyResetPending = false;
          const w = state.mainWindow;
          if (w && !w.isDestroyed()) {
            console.log('[winmgr] deferred vibrancy rebuild');
            _rebuildMainGlass(w);
          }
        } else if (state.mainWindowLiquidGlass) {
          _rebuildMainGlass(state.mainWindow);
        }
        _setGround('transparent', 220);
      }, 200);
    };
    let _lastBounds = (() => { try { return state.mainWindow.getBounds(); } catch { return null; } })();
    _lastFsKind = _boundsFillKind();
    state.mainWindow.on('resize', () => {
      const kind = _boundsFillKind();
      const wasFilled = _lastFsKind !== null;
      const isFilled  = kind !== null;
      _lastFsKind = kind;
      let bounds = null;
      try { bounds = state.mainWindow.getBounds(); } catch {}
      const prev = _lastBounds;
      _lastBounds = bounds;
      if (wasFilled === isFilled) return;
      if (prev && bounds) {
        const jumped = Math.abs(bounds.width - prev.width) > 64
                    && Math.abs(bounds.height - prev.height) > 64;
        if (!jumped) return;
      }
      _shieldOn(isFilled ? 'entering' : 'exiting');
    });
    state.mainWindow.on('enter-full-screen', () => { _lastFsKind = _boundsFillKind() || 'fullscreen'; _shieldOff('entered'); });
    state.mainWindow.on('leave-full-screen', () => { _lastFsKind = _boundsFillKind(); _shieldOff('left'); });
  }

  if (isMac) {
    state.mainWindow.on('minimize', () => {
      ensureDockIcon();
    });

    let _rebuildQueued = false;
    let _rebuildTok = 0;
    const _paintGround = (bg, fadeMs) => {
      const w = state.mainWindow;
      if (!w || w.isDestroyed()) return Promise.resolve();
      try {
        return w.webContents.executeJavaScript(`new Promise((resolve) => {
          const el = document.documentElement;
          el.style.transition = ${fadeMs ? `'background ${fadeMs}ms cubic-bezier(0.4, 0, 0.2, 1)'` : "'none'"};
          el.style.background = '${bg}';
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })`, true).catch(() => {});
      } catch { return Promise.resolve(); }
    };
    const _hardResetVibrancy = () => {
      const w = state.mainWindow;
      if (!w || w.isDestroyed()) return;
      if (state.mainWindowLiquidGlass) return;
      if (_fsShieldUp) { _vibrancyResetPending = true; return; }
      if (_rebuildQueued) return;
      _rebuildQueued = true;
      const tok = ++_rebuildTok;
      setTimeout(async () => {
        _rebuildQueued = false;
        const win = state.mainWindow;
        if (!win || win.isDestroyed()) return;
        if (_fsShieldUp) { _vibrancyResetPending = true; return; }
        let visible = false;
        try { visible = win.isVisible() && !win.isMinimized(); } catch {}
        if (visible) await _paintGround('rgb(18,18,18)', 0);
        _rebuildMainGlass(win);
        if (!visible) return;
        setTimeout(() => {
          if (tok !== _rebuildTok || _fsShieldUp) return;
          _paintGround('transparent', 240);
        }, 120);
      }, 80);
    };
    state.mainWindow.on('restore', _hardResetVibrancy);
    state.mainWindow.on('show',    _hardResetVibrancy);
    state.mainWindow.on('show', () => { state._overlayUserHidden = false; });
    if (!state._mainVibrancyPowerHooked) {
      state._mainVibrancyPowerHooked = true;
      try {
        const { powerMonitor } = require('electron');
        powerMonitor.on('resume',        _hardResetVibrancy);
        powerMonitor.on('unlock-screen', _hardResetVibrancy);
      } catch {}
    }
  }

  state.mainWindow.on("close", (e) => {
    if (!state.isQuitting) {
      e.preventDefault();
      if (process.platform === "win32") {
        hideMainToTray(store);
      } else {
        state._overlayUserHidden = true;
        state.mainWindow.hide();
      }
    }
  });

}

const STRIP_DEFAULTS = {
  autoDismiss:   true,
  dismissDelay:  5,
  autoReplace:   false,
  autoCopy:      false,
  alwaysShow:    false,
  opacity:       96,
  stripHotkey:   "",
  modeHotkey:    "",
  aiVoiceMode:   false,
  chips: ["Summarize","Explain","Rewrite professionally","Fix grammar","Make it shorter","Draft a reply"],
};

function _stripRestingBounds(store) {
  const cursorPoint = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const { x: dx, y: dy, width: sw, height: sh } = display.workArea;

  try { if (store.get('stripSize')) store.delete('stripSize'); } catch {}
  const _panel = _panelSize(store, display);
  const stripWidth  = _panel.w;
  const stripHeight = _panel.h;
  state.stripUserHeight = null;
  const MARGIN = 16;
  const savedPos = store.get('stripPosition');
  let x, y;
  if (savedPos && typeof savedPos.x === 'number' && typeof savedPos.y === 'number') {
    const disp = screen.getDisplayNearestPoint({ x: savedPos.x + stripWidth / 2, y: savedPos.y + stripHeight / 2 });
    const { x: wx, y: wy, width: ww, height: wh } = disp.workArea;
    x = Math.max(wx, Math.min(savedPos.x, wx + ww - stripWidth));
    y = Math.max(wy, Math.min(savedPos.y, wy + wh - stripHeight));
  } else {
    const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());
    x = dx + Math.round(fx * (sw - stripWidth));
    y = dy + Math.round(fy * (sh - stripHeight));
  }
  return { x, y, width: stripWidth, height: stripHeight };
}

function _barRect() {
  const p = _fullPillRect();
  const s = surfaceGeometry.shapeForRung('bar', p, { anchor: _pillAnchor() });
  return { x: s.x, y: s.y, width: s.w, height: s.h };
}

function _surfaceRect() {
  const r = state.pillRung;
  if (!r || !(r.w > 0) || !(r.h > 0) || r.rung === 'bar' || r.rung === 'panel') return _barRect();
  const p = _fullPillRect();
  const s = surfaceGeometry.shapeForRung(r.rung, p, { w: r.w, h: r.h, anchor: _pillAnchor() });
  return { x: s.x, y: s.y, width: s.w, height: s.h };
}


function _panelBoundsFromPill(store) {
  const _panel = _panelSize(store, _pillDisplay());
  const w = _panel.w;
  const h = _panel.h;
  const wa = _placementArea(_pillDisplay());
  const anchor = _pillAnchor();
  const { fx, fy } = surfaceGeometry.anchorFrac(anchor);
  const bar = _barRect();
  const ax = bar.x + fx * bar.width;
  const ay = bar.y + fy * bar.height;
  return {
    x: Math.round(Math.max(wa.x, Math.min(ax - fx * w, wa.x + wa.width - w))),
    y: Math.round(Math.max(wa.y, Math.min(ay - fy * h, wa.y + wa.height - h))),
    width: w,
    height: h,
  };
}


const MERCURY_STAGE_MAX = 4;

let _loggedMorphChar = null;
function _morphCharacter() {
  const want = String(process.env.QM_MORPH || '').trim().toLowerCase();
  const name = surfaceGeometry.CHARACTER_NAMES.includes(want) ? want : surfaceGeometry.DEFAULT_CHARACTER;
  if (name !== _loggedMorphChar) {
    _loggedMorphChar = name;
    try { console.log(`[winmgr] morph character: ${name}${want && want !== name ? ` (QM_MORPH="${want}" not recognised)` : ''}`); } catch {}
  }
  return name;
}

/**
 * Resolve Mercury for one morph, or null to fall back to the window tween.
 *
 * Null on every non-composition path, and on geometry that cannot be animated
 * (a zero-sized endpoint, a display that could not be read) — the caller then
 * SNAPS the window to the target (there is no clip to animate without glass).
 */
function _mercurySpec(win, from, to, mode, opts) {
  const _bail = (why, extra) => {
    try { console.log(`[winmgr] mercury declined (${mode}) — ${why}` + (extra ? ' ' + JSON.stringify(extra) : '')); } catch {}
    return null;
  };
  if (!backdrop.isNativeShape(win)) return _bail('not on the composition engine');
  const o = opts && typeof opts === 'object' ? opts : {};
  const f = { x: from.x, y: from.y, w: from.width, h: from.height };
  const t = { x: to.x, y: to.y, w: to.width, h: to.height };
  if (!(f.w > 0) || !(f.h > 0) || !(t.w > 0) || !(t.h > 0)) return _bail('zero-sized endpoint', { f, t });
  const character = o.character || _morphCharacter();
  let stage = o.stage || null;
  if (!stage) {
    let workArea = null;
    try { workArea = _placementArea(_pillDisplay()); } catch { workArea = null; }
    try { stage = surfaceGeometry.morphStageRect(f, t, workArea, { character, anchor: _pillAnchor() }); } catch { return _bail('stage maths threw'); }
    if (!stage || !(stage.width > 0) || !(stage.height > 0)) return _bail('stage has no area');
    const endArea = Math.max(f.w * f.h, t.w * t.h);
    if (endArea > 0 && stage.width * stage.height > endArea * MERCURY_STAGE_MAX) {
      return _bail('stage too large — this is travel, not growth', {
        stage: [stage.width, stage.height],
        ratio: +(stage.width * stage.height / endArea).toFixed(2),
        max: MERCURY_STAGE_MAX,
        from: [f.x, f.y, f.w, f.h],
        to: [t.x, t.y, t.w, t.h],
      });
    }
  }
  if (!stage || !(stage.width > 0) || !(stage.height > 0)) return null;
  const content = o.content || (mode === 'expand' ? to : from);
  let k;
  try {
    k = surfaceGeometry.mercuryKeyframes(f, t, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode,
      fromRadius: Number.isFinite(o.fromRadius) ? o.fromRadius
        : (mode === 'expand' ? surfaceGeometry.radiusFor('pill', f.w, f.h) : PANEL_RADIUS),
      toRadius: Number.isFinite(o.toRadius) ? o.toRadius
        : (mode === 'expand' ? PANEL_RADIUS : surfaceGeometry.radiusFor('bar', t.w, t.h)),
      content: { w: content.width, h: content.height },
      skipApproach: !!o.skipApproach,
      ms: o.ms,
      anchor: _pillAnchor(),
      character,
    });
  } catch { return null; }
  if (!k || !Array.isArray(k.glass) || k.glass.length < 2) return null;
  return { ...k, stage, mode, content, resume: !!o.resume };
}

function _mercuryFor(win, from, to, mode) {
  const prev = state._morphSpec;
  if (!prev || !state.stripMorphing) return _mercurySpec(win, from, to, mode, null);
  const t = prev.ms > 0 ? Math.max(0, Math.min(1, (Date.now() - prev.t0) / prev.ms)) : 1;
  let live = null;
  try { live = surfaceGeometry.mercuryAt(prev.frames, t); } catch { live = null; }
  if (!live || !(live.w > 0) || !(live.h > 0)) return _mercurySpec(win, from, to, mode, null);
  const start = {
    x: prev.stage.x + live.x, y: prev.stage.y + live.y,
    width: live.w, height: live.h,
  };
  const restH = Math.min(from.height, to.height);
  const _char = _morphCharacter();
  return _mercurySpec(win, start, to, mode, {
    stage: prev.stage,
    content: prev.content,
    resume: true,
    skipApproach: live.h > restH * 1.5,
    fromRadius: live.radius,
    character: _char,
    ms: surfaceGeometry.characterFor(_char).resumeMs,
  });
}

function _mercuryPayload(spec, mode, w, h, restRung) {
  return {
    phase: 'begin',
    mode,
    engine: 'mercury',
    w, h,
    restRung,
    ms: spec.ms,
    easing: spec.cssEasing,
    stage: { w: spec.stage.width, h: spec.stage.height },
    lift: spec.stage.lift || { x: 0, y: 0 },
    frames: spec.css,
    fade: spec.fade,
    reveal: spec.reveal,
    resume: !!spec.resume,
  };
}

function _startMercuryStage(win, spec) {
  if (spec.resume) return;
  const s = spec.stage;
  try { win.setBounds({ x: s.x, y: s.y, width: s.width, height: s.height }); } catch {}
  const k0 = spec.glass[0];
  if (k0) {
    const shape = { x: k0.x, y: k0.y, w: k0.w, h: k0.h, radius: k0.radius };
    try { backdrop.setShape(win, shape); } catch {}
  }
}

function _supersedeMercury() {
  state._morphSeq = (state._morphSeq || 0) + 1;
  if (state._morphTimer) { clearTimeout(state._morphTimer); state._morphTimer = null; }
  if (state._surfTween) { clearTimeout(state._surfTween); state._surfTween = null; }
  state._morphSpec = null;
  return state._morphSeq;
}

function _runMercury(win, spec, onSettle) {
  const seq = _supersedeMercury();
  state._morphSpec = {
    frames: spec.frames, stage: spec.stage, content: spec.content,
    ms: spec.ms, mode: spec.mode, t0: Date.now(),
  };
  const _dropZero = spec.resume && !backdrop.capabilities().requiresFrameAtZero;
  const _frames = _dropZero ? spec.glass.slice(1) : spec.glass;
  try {
    const _radiusAnimates2 = (() => {
      try { return !!(backdrop.capabilities() || {}).animatesCornerRadius; } catch { return false; }
    })();
    let _box = _frames;
    let _corner;
    if (!_radiusAnimates2) {
      const _R = Math.max(spec.glass[0].radius, spec.glass[spec.glass.length - 1].radius);
      const _cc = surfaceGeometry.cornerClipFrames(spec.glass, _R);
      _box = _dropZero ? _cc.frames.slice(1) : _cc.frames;
      _corner = _dropZero ? _cc.corner.slice(1) : _cc.corner;
    }
    const _sendFrames = _radiusAnimates2 ? _frames : (() => {
      const safe = Math.max(0, Math.min(...spec.glass.map((f) => Math.min(f.w, f.h) / 2)));
      return _box.map((f) => ({ ...f, radius: Math.min(f.radius, safe) }));
    })();
    const r = backdrop.animateShape(win, {
      frames: _sendFrames,
      ...(_corner ? { cornerFrames: _corner } : {}),
      ms: spec.ms,
      easing: spec.easing,
    });
    if (!r || r.ok !== true) {
      console.log(`[winmgr] mercury glass REJECTED (${spec.mode})`, JSON.stringify({
        reason: (r && (r.reason || r.detail)) || 'no result',
        step: r && r.failedStep,
        hr: r && r.hr,
        settled: r && r.settledToLastFrame,
        refused: r && r.refusedProps,
        frames: _frames.length,
        first: _frames[0],
        land: _frames[1],
        ms: spec.ms,
      }));
    } else {
      const n = _frames[Math.min(1, _frames.length - 1)];
      console.log(`[winmgr] mercury glass ok (${spec.mode})`, JSON.stringify({
        frames: _frames.length, ms: spec.ms,
        land: n && [Math.round(n.w), Math.round(n.h)],
        stage: [spec.stage.width, spec.stage.height],
        ...(r.easingClamped ? { easingClamped: true } : {}),
        ...(r.easingLinearised ? { easingLinearised: true } : {}),
        ...(r.refusedProps ? { refused: r.refusedProps, animated: r.animatedProps } : {}),
        ...(_corner ? { cornerClip: !!r.cornerClip, ...(r.cornerFramesIgnored ? { cornerFramesIgnored: r.cornerFramesIgnored } : {}) } : {}),
      }));
      if (process.env.QM_MORPH_PROBE === '1' && typeof backdrop.probe === 'function') {
        const _lo = _frames[0], _hi = _frames[_frames.length - 1];
        const _lerpW = (t) => Math.round(_lo.w + (_hi.w - _lo.w) * t);
        for (const [label, t] of [['mid', 0.40], ['land', 0.80]]) {
          setTimeout(() => {
            try {
              const p = backdrop.probe(win);
              if (p && p.ok) {
                console.log(`[winmgr] morph probe ${spec.mode}@${t}`, JSON.stringify({
                  live: [Math.round(p.w), Math.round(p.h)], radius: Math.round(p.radius),
                  animating: p.animating, hasAnim: p.hasAnim,
                  ifLinear: _lerpW(t),
                }));
              } else {
                console.log(`[winmgr] morph probe ${spec.mode}@${t} — ${(p && p.reason) || 'no result'}`);
              }
            } catch { }
          }, Math.round(spec.ms * t));
        }
      }
    }
  } catch (e) {
    console.log(`[winmgr] mercury glass THREW (${spec.mode})`, e && e.message);
  }
  state._morphTimer = setTimeout(() => {
    state._morphTimer = null;
    if (seq !== state._morphSeq) return;
    state._morphSpec = null;
    try { onSettle(); } catch {}
  }, spec.ms);
}


const MORPH_SETTLE_HOLD_MS = 60;

function _runSurfaceMorph(win, mode, from, to, hooks) {
  const h = hooks || {};
  try { require('../ipc/notifyBud').abort('morph'); } catch { }
  const expand = mode === 'expand';
  const wantView = expand ? 'expanded' : 'collapsed';
  const mercury = _mercuryFor(win, from, to, mode);
  _supersedeMercury();
  console.log(`[winmgr] ${mode} start (${mercury ? 'mercury' : 'instant (no native glass)'})`);
  state.stripMorphing = true;
  try { backdrop.setGlassFit(win, false); } catch {}
  try {
    if (expand) {
      _setStripEdge(win, STRIP_EDGE.panel, STRIP_EDGE.openMs);
    } else {
      const _land = _stripEdgeTarget('collapsed', state.pillRung && state.pillRung.rung, state.pillRung && state.pillRung.mode);
      const _ms = _land > 0 && mercury ? mercury.ms : STRIP_EDGE.closeMs;
      _setStripEdge(win, _land, _ms, { from: STRIP_EDGE.panel });
    }
  } catch { }
  if (h.beforeBox) { try { h.beforeBox(mercury); } catch {} }
  try { win.setMinimumSize(1, 1); win.setMaximumSize(0, 0); } catch {}
  if (mercury) _startMercuryStage(win, mercury);
  else if (expand) { try { win.setBounds(from); } catch {} }
  if (h.afterBox) { try { h.afterBox(mercury); } catch {} }
  state.pillViewMode = wantView;
  const pin = mercury ? mercury.content : (expand ? to : from);
  const restRung = expand ? undefined : (state.pillRung && state.pillRung.rung);
  _sendWhenLoaded(win, 'surface-morph', mercury
    ? _mercuryPayload(mercury, mode, pin.width, pin.height, restRung)
    : { phase: 'begin', mode, w: pin.width, h: pin.height, restRung });
  _sendWhenLoaded(win, 'strip-view-mode', { mode: wantView, restRung });
  if (h.afterBegin) { try { h.afterBegin(mercury); } catch {} }

  const _settled = (engine) => {
    if (win.isDestroyed() || state.pillViewMode !== wantView) { state.stripMorphing = false; return; }
    const merc = engine === 'mercury';
    if (h.settle) { try { h.settle(merc); } catch (e) { console.warn(`[winmgr] ${mode} settle failed:`, e.message); } }
    if (expand) {
      let fitted = false;
      try { fitted = backdrop.setGlassFit(win, true); } catch {}
      try { win.webContents.send('glass:tint-css', { vars: { '--qm-panel-edge-on': fitted ? '0' : '1' } }); } catch {}
    }
    _sendWhenLoaded(win, 'surface-morph', { phase: 'end', mode });
    setTimeout(() => { state.stripMorphing = false; }, MORPH_SETTLE_HOLD_MS);
    console.log(`[winmgr] ${mode} settled (${engine})`);
    if (h.afterSettle) { try { h.afterSettle(merc); } catch {} }
  };

  if (mercury) {
    _runMercury(win, mercury, () => _settled('mercury'));
  } else {
    try { win.setBounds(to); } catch { }
    _settled('instant');
  }
  return mercury;
}

function _deliverPendingStripUserMessage(win) {
  if (!state._pendingStripUserMessage) return;
  const _raw = state._pendingStripUserMessage;
  state._pendingStripUserMessage = null;
  const payload = typeof _raw === 'string' ? { transcript: _raw } : { ..._raw };
  if (!payload.transcript) return;
  console.log(`[windowManager] delivering pending strip-user-message: "${String(payload.transcript).slice(0, 40)}"${payload.run ? ' (run)' : ''}`);
  const send = () => { if (!win.isDestroyed()) win.webContents.send('strip-user-message', payload); };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
}

// Replaces the on-demand createMiniStripWindow(...) — the singleton already
function expandStrip(store, { screenContext = "", mode = "command", hidden = false, noMorph = false } = {}) {
  if (!hidden) captureLastFocusedApp();

  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
    createPillWindow(store);
    if (!state.miniStripWindow) return;
  }
  const win = state.miniStripWindow;

  if (screenContext) win.webContents.send("strip-screen-context", screenContext);
  if (mode) win.webContents.send("strip-mode", mode);

  if (hidden) return;

  if (state.pillViewMode === 'expanded') {
    if (win.isMinimized()) win.restore();
    if (!win.isAlwaysOnTop()) {
      if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setAlwaysOnTop(true, "screen-saver", 1);
      if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    win.webContents.send("strip-state-changed", { open: true });
    _sendWhenLoaded(win, 'strip-glass', !!state.stripGlass);
    _sendWhenLoaded(win, 'glass:ladder-live', !!state.stripGlass && _ladderLiveWanted());
    pushAppContextToStrip();
    _deliverPendingStripUserMessage(win);
    return;
  }

  if (win.isMinimized()) win.restore();
  if (!win.isAlwaysOnTop()) {
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, "screen-saver", 1);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  const from = _surfaceRect();
  const to = _panelBoundsFromPill(store);
  _runSurfaceMorph(win, 'expand', from, to, {
    beforeBox: (mercury) => {
      if (!mercury && backdrop.isNativeShape(win)) {
        try { backdrop.setShape(win, { x: 0, y: 0, radius: PANEL_RADIUS }); } catch {}
      }
      try { win.setFocusable(true); } catch {}
      _restoreExpandedChrome(win);
    },
    afterBox: () => {
      try { win.setOpacity(win._targetOpacity ?? 1); } catch {}
      win.showInactive();
    },
    afterBegin: (mercury) => {
      if (process.platform === 'darwin') _setStripVib(win, 'hud');
      else if (process.platform === 'win32' && !backdrop.isNativeShape(win)) { try { _applyWcaAccentPolicy(win); _applyDwmRoundedCorners(win, true); } catch {} }
      else if (backdrop.isNativeShape(win)) {
        try {
          backdrop.setMaterial(win, 'acrylic');
          if (!mercury) backdrop.setShape(win, { x: 0, y: 0, radius: PANEL_RADIUS });
        } catch {}
      }
      state.stripGlass = true;
      _sendWhenLoaded(win, 'strip-glass', true);
      _sendWhenLoaded(win, 'glass:ladder-live', _ladderLiveWanted());
    },
    settle: (mercury) => {
      if (mercury) {
        try { backdrop.setShape(win, { x: 0, y: 0, radius: PANEL_RADIUS }); } catch {}
      }
      try { win.setBounds(to); } catch {}
    },
  });
  assertRegularPolicy('expand');
  win.webContents.send("strip-state-changed", { open: true });
  win.webContents.send("strip-animate-in");
  pushAppContextToStrip();
  _deliverPendingStripUserMessage(win);
}

function collapseStrip(store, { tidy = false, animateOut = false, onCollapsed } = {}) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) { if (onCollapsed) onCollapsed(); return; }
  if (state.pillViewMode !== 'expanded') { if (onCollapsed) onCollapsed(); return; }
  try { require('../ipc/notifyBud').abort('collapse'); } catch { }
  if (animateOut) win.webContents.send("strip-animate-out");
  const _fromNow = win.getBounds();
  try {
    const _c = _fromNow;
    const _d = screen.getDisplayNearestPoint({
      x: Math.round(_c.x + _c.width / 2),
      y: Math.round(_c.y + _c.height / 2),
    });
    if (_d) state.floatingPillLastDisplayId = _d.id;
  } catch { }

  try {
    const _dictating = !!(state.pillListening || state.floatingPillRecording || state.stripMicRecording);
    state.pillRung = _dictating
      ? { rung: 'dictation', ...surfaceGeometry.RUNGS.dictation }
      : { rung: 'bar', ...surfaceGeometry.RUNGS.bar };
    state.pillHoverOpen = false;
    state.pillHoverSince = 0;
    state.pillHoverBlockedUntilLeave = true;
  } catch { }
  const _pillTo = _surfaceRect();
  _runSurfaceMorph(win, 'collapse', _fromNow, _pillTo, {
    beforeBox: (mercury) => {
      try { win.setFocusable(false); } catch {}
      if (mercury) {
        try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
      }
    },
    settle: (mercury) => {
      const want = _fullPillRect();
      if (process.platform === 'darwin') _setStripVib(win, null);
      else if (process.platform === 'win32' && !backdrop.isNativeShape(win)) { try { _clearWcaAccentPolicy(win); _applyDwmRoundedCorners(win, false); } catch {} }
      if (mercury) {
        _restoreCollapsedChrome(win);
        try { win.setBounds(want); } catch {}
        if (!_setCollapsedGlass(win, want)) _clearGlassFlag(win);
      } else {
        if (!_setCollapsedGlass(win, want)) _clearGlassFlag(win);
        _restoreCollapsedChrome(win);
        try { win.setBounds(want); } catch {}
      }
      try { win.setOpacity(win._targetOpacity ?? 1); } catch {}
      if (process.platform === 'darwin') assertRegularPolicy('collapse-settle');
    },
    afterSettle: () => {
      if (tidy) { try { win.webContents.send('strip-closed'); } catch {} }
      try { win.webContents.send('strip-state-changed', { open: false }); } catch {}
      if (!state.pillHiddenWhenIdle && !win.isVisible()) { try { win.showInactive(); } catch {} }
      console.log('[winmgr] collapse landed ' + JSON.stringify({
        bounds: win.getBounds(),
        visible: win.isVisible(),
        opacity: win.getOpacity(),
        hiddenWhenIdle: !!state.pillHiddenWhenIdle,
      }));
      setTimeout(() => {
        if (win.isDestroyed() || state.pillViewMode !== 'collapsed') return;
        const want = _fullPillRect();
        const got = win.getBounds();
        if (got.width !== want.width || got.height !== want.height) {
          try { win.setBounds(want); } catch {}
          console.log(`[winmgr] pill bounds re-asserted ${got.width}x${got.height} \u2192 ${want.width}x${want.height}`);
        }
        _applyCollapsedGlass(win);
      }, 80);
      if (state.pillHiddenWhenIdle) { try { win.hide(); } catch {} }
      if (onCollapsed) { try { onCollapsed(); } catch {} }
    },
  });
}

function isMainWindowVisible() {
  return state.mainWindow && state.mainWindow.isVisible() && !state.mainWindow.isMinimized();
}

function togglePill(store) {
  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
    state.pendingScreenContextPromise = getSelectedText().then(sel => sel || null);
    expandStrip(store, { screenContext: "", mode: "command" });
    return;
  }
  if (state.pillViewMode === 'expanded') {
    if (state.miniStripWindow.getOpacity() < 0.05) {
      try { state.miniStripWindow.setOpacity(state.miniStripWindow._targetOpacity ?? 1); } catch {}
      state.miniStripWindow.webContents.send("strip-animate-in");
      pushAppContextToStrip();
      return;
    }
    collapseStrip(store, { tidy: true, animateOut: true });
  } else {
    state.pendingScreenContextPromise = getSelectedText().then(sel => sel || null);
    expandStrip(store, { screenContext: "", mode: "command" });
  }
}

function _isMainActivationInFlight() {
  return typeof state._mainActivationUntil === 'number' && Date.now() < state._mainActivationUntil;
}

async function hideMainToTray(store) {
  const win = state.mainWindow;
  if (!win || win.isDestroyed()) return;
  const tray = state.tray;
  const trayUp = !!tray && !(typeof tray.isDestroyed === 'function' && tray.isDestroyed());
  if (state._shieldMainWindowSolid) {
    try { await state._shieldMainWindowSolid(); } catch {}
  }
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
  if (!trayUp) { state.mainWindow.minimize(); return; }
  if (state._shieldMainWindowSolid) state._mainShieldedForHide = true;
  state.mainWindow.hide();
  _sayStillRunning(store);
}

function _sayStillRunning(store) {
  try {
    if (!store || store.get('trayHintShown')) return;
    if (!state.tray || typeof state.tray.displayBalloon !== 'function') return;
    const brand = require('./brand');
    state.tray.displayBalloon({
      title: brand.text('QuickMind is still running'),
      content: brand.text('Its icon is in the system tray by the clock (under ^ if you do not see it). Click it to open QuickMind; right-click it to quit.'),
      iconType: 'none',
      noSound: true,
      respectQuietTime: true,
    });
    store.set('trayHintShown', true);
  } catch (e) { console.warn('[tray] the still-running notice failed:', e && e.message); }
}

function activateMainWindow() {
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return false;
  if (process.platform === 'darwin') state._mainActivationUntil = Date.now() + 1200;
  state._overlayUserHidden = false;
  if (state.mainWindow.isMinimized()) state.mainWindow.restore();
  state.mainWindow.show();
  state.mainWindow.focus();
  return true;
}

function applyGlassTint(alpha) {
  if (process.platform === 'darwin') return _applyMacGlassTint(alpha);
  const a = backdrop.setGlassAlpha(alpha);
  if (process.platform !== 'win32') return a;
  for (const win of [state.mainWindow, state.miniStripWindow]) {
    if (!win || win.isDestroyed()) continue;
    if (win === state.mainWindow && state.mainWindowGlassMode === 'system') continue;
    try {
      if (backdrop.isNativeShape(win)) backdrop.setMaterial(win, 'acrylic');
      else _applyWcaAccentPolicy(win);
    } catch { }
  }
  return a;
}

function _applyMacGlassTint(alpha) {
  const glassShade = require('./glassShade');
  const _t = glassShade.clampT(alpha);
  const a = _t === null ? backdrop.MAC_OVERLAY_ALPHA_DEFAULT : _t;
  backdrop.setGlassAlpha(a);
  const push = (win, payload) => {
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('glass:tint-css', payload); } catch { }
  };
  const _mainShade = glassShade.shade(a, { liquid: !!state.mainWindowLiquidGlass });
  push(state.mainWindow, { css: glassShade.css(a, { liquid: !!state.mainWindowLiquidGlass }), alpha: _mainShade.darkA });

  const stripNative = backdrop.applyNativeTint(state.miniStripWindow);
  if (state._lastNativeTintOk !== stripNative) {
    state._lastNativeTintOk = stripNative;
    console.log(`[winmgr] native glass tint ${stripNative ? 'ACTIVE — CSS shade disarmed (pushed transparent)' : 'unavailable — CSS shade in charge'}`);
  }
  const stripVars = backdrop.macStripVars(a);
  if (stripNative) stripVars['--qm-glass-shade'] = 'transparent';
  push(state.miniStripWindow, { vars: stripVars });

  for (const w of [state.notifWindow, state.contextPickerWindow, state.transformsWindow, state.accountWindow]) {
    if (w && !w.isDestroyed() && w._qmLiquidGlass) { push(w, { vars: liquidGlass.popupVars(a) }); continue; }
    const native = backdrop.applyNativeTint(w);
    push(w, { vars: { '--qm-glass-shade': native ? 'transparent' : glassShade.css(a, { liquid: backdrop.isMacLiquidGlass() }) } });
  }
  return a;
}

module.exports = {
  attachContextMenu,
  applyGlassTint,
  ensureDockIcon,
  reassertAnchorOverlaySpace,
  assertRegularPolicy,
  setPillBusyWidth,
  resetPillWidth,
  setStripScale,
  setUiScaleMode,
  applyUiScale,
  STRIP_SCALE_MIN,
  STRIP_SCALE_MAX,
  STRIP_SCALE_DEFAULT,
  refreshPillGlass,
  activateMainWindow,
  hideMainToTray,
  PILL_W,
  PILL_H,
  STRIP_DEFAULTS,
  DEFAULT_WINDOW_BOUNDS,
  placeMainWindowAfterSignIn,
  pillPositionFor,
  pillScreenRect: () => _surfaceRect(),
  setPillAnchor,
  startPillDrag,
  endPillDrag,
  startFloatingPillDisplayTracking,
  createPillWindow,
  destroyPillWindow,
  setPillVisible,
  notifyFloatingBtn,
  createTray,
  activateOverlay,
  createOnboardingWindow,
  createOverlayWindow,
  expandStrip,
  collapseStrip,
  isMainWindowVisible,
  togglePill,
  applyRoundedRegion: _applyRoundedRegion,
  applyStripClipRegion: _applyStripClipRegion,
  _applyNativeMacOverlay,
  setGlassDisabled,
  isGlassDisabled,
  applyAcrylic: (win, opts) => { try { _applyWcaAccentPolicy(win); if (!(opts && opts.noRound)) _applyDwmRoundedCorners(win); } catch {} },
  clearAcrylic: (win) => {
    if (!_winRgn || !win || win.isDestroyed()) return;
    try {
      const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
      const ap = { AccentState: 0, AccentFlags: 0, GradientColor: 0, AnimationId: 0 };
      _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
    } catch (_e) { console.error('[wca] clear error:', _e.message); }
  },
};

