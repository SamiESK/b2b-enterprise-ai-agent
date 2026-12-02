const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

function createAnchoredPopover(cfg) {
  const WIN_W = cfg.width;
  const DEFAULT_H = cfg.defaultHeight;
  const GAP = cfg.gap == null ? 10 : cfg.gap;
  const CH = cfg.channels;

  let _anchorRel = null;
  let _anchor = null;
  let _followHandlers = null;
  let _pendingHtml = null;

  const _win = () => state[cfg.stateKey];
  function _mainContents() {
    const w = state.mainWindow;
    return (w && !w.isDestroyed()) ? w.webContents : null;
  }
  function _isOpen() {
    const w = _win();
    return !!(w && !w.isDestroyed());
  }

  function _recomputeAnchor() {
    const w = state.mainWindow;
    if (!_anchorRel || !w || w.isDestroyed()) return false;
    const cb = w.getContentBounds();
    let z = 1;
    try { const v = w.webContents.getZoomFactor(); if (Number.isFinite(v) && v > 0) z = v; } catch { z = 1; }
    _anchor = {
      x: cb.x + _anchorRel.x * z,
      y: cb.y + _anchorRel.y * z,
      width:  _anchorRel.width  * z,
      height: _anchorRel.height * z,
    };
    return true;
  }

  function _place(win, h) {
    if (!_anchor) return;
    const disp = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y });
    const wa = disp.workArea;
    let x = Math.round(_anchor.x + _anchor.width - WIN_W);
    let y = Math.round(_anchor.y + _anchor.height + GAP);
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - WIN_W));
    y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
    try { win.setBounds({ x, y, width: WIN_W, height: h }); } catch {}
  }

  function _detachFollow() {
    const w = state.mainWindow;
    if (w && !w.isDestroyed() && _followHandlers) {
      w.removeListener('move',     _followHandlers.move);
      w.removeListener('moved',    _followHandlers.move);
      w.removeListener('resize',   _followHandlers.move);
      w.removeListener('hide',     _followHandlers.hide);
      w.removeListener('minimize', _followHandlers.hide);
    }
    _followHandlers = null;
  }
  function _attachFollow() {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return;
    _detachFollow();
    const move = () => {
      if (!_isOpen()) return;
      if (!_recomputeAnchor()) return;
      try { _place(_win(), _win().getBounds().height); } catch {}
    };
    const hide = () => _close();
    w.on('move', move); w.on('moved', move); w.on('resize', move);
    w.on('hide', hide); w.on('minimize', hide);
    _followHandlers = { move, hide };
  }

  function _close() {
    _detachFollow();
    if (_isOpen()) { try { _win().close(); } catch {} }
    state[cfg.stateKey] = null;
    _anchor = null; _anchorRel = null; _pendingHtml = null;
    try { const mc = _mainContents(); if (mc) mc.send(CH.closed); } catch {}
  }

  function _open(payload) {
    const rel = payload && payload.anchorRel;
    const w = state.mainWindow;
    if (!rel || !w || w.isDestroyed()) return;
    _anchorRel = { x: rel.x, y: rel.y, width: rel.width || 0, height: rel.height || 0 };
    _recomputeAnchor();
    _pendingHtml = payload.html == null ? null : String(payload.html);

    if (_isOpen()) {
      _place(_win(), _win().getBounds().height);
      if (_pendingHtml != null) _win().webContents.send(CH.wRender, { html: _pendingHtml });
      return;
    }

    const liquidGlass = require('../lib/liquidGlass');
    const win = new BrowserWindow({
      width: WIN_W, height: DEFAULT_H,
      frame: false, transparent: true, backgroundColor: '#00000000',
      alwaysOnTop: true, skipTaskbar: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      focusable: false, show: false, hasShadow: process.platform === 'darwin', roundedCorners: true,
      ...liquidGlass.popupMaterialOptions(),
      webPreferences: {
        preload: path.join(__dirname, '..', cfg.preloadFile),
        contextIsolation: true, nodeIntegration: false,
      },
    });
    require('../lib/windowList').keepOutOfWindowList(win);
    state[cfg.stateKey] = win;
    const onGlass = liquidGlass.applyToPopup(win, { radius: cfg.glassRadius });
    _attachFollow();

    win.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    _place(win, DEFAULT_H);
    win.loadFile(path.join(__dirname, '..', cfg.htmlFile));

    win.webContents.once('did-finish-load', async () => {
      if (win.isDestroyed()) return;
      if (onGlass && cfg.glassRoot) {
        try { await win.webContents.insertCSS(liquidGlass.popupCss(cfg.glassRoot, { radius: cfg.glassRadius })); } catch { }
        if (win.isDestroyed()) return;
      }
      win.showInactive();
      setTimeout(() => {
        if (win.isDestroyed()) return;
        windowManager.applyAcrylic(win);
        const backdrop = require('../lib/backdrop');
        if (onGlass) {
          try { win.webContents.send('glass:tint-css', { vars: liquidGlass.popupVars(backdrop.getGlassTint().a) }); } catch { }
          return;
        }
        const native = backdrop.applyNativeTint(win);
        try {
          win.webContents.send('glass:tint-css', { vars: { '--qm-glass-shade': native ? 'transparent' : backdrop.macStripShadeCss() } });
        } catch {}
      }, 40);
      if (_pendingHtml != null) win.webContents.send(CH.wRender, { html: _pendingHtml });
    });

    win.on('closed', () => { if (state[cfg.stateKey] === win) state[cfg.stateKey] = null; });
  }

  function register() {
    ipcMain.on(CH.render, (_e, payload) => { try { _open(payload); } catch {} });
    if (CH.progress && CH.wProgress) {
      ipcMain.on(CH.progress, (_e, data) => {
        if (_isOpen()) _win().webContents.send(CH.wProgress, data || {});
      });
    }
    ipcMain.on(CH.close, () => _close());

    ipcMain.on(CH.wAction, (_e, payload) => {
      const mc = _mainContents();
      if (mc) mc.send(CH.action, payload || {});
    });
    ipcMain.on(CH.wSetHeight, (_e, h) => {
      if (!_isOpen()) return;
      _place(_win(), Math.max(cfg.minHeight, Math.min(cfg.maxHeight, Math.round(h) || DEFAULT_H)));
    });
    ipcMain.on(CH.wDismiss, () => _close());

    try {
      const { uIOhook } = require('uiohook-napi');
      uIOhook.on('mouseup', () => {
        if (!_isOpen()) return;
        try {
          const b = _win().getBounds();
          const p = screen.getCursorScreenPoint();
          if (p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height) return;
          const w = state.mainWindow;
          if (w && !w.isDestroyed()) {
            const mb = w.getBounds();
            if (p.x >= mb.x && p.x <= mb.x + mb.width && p.y >= mb.y && p.y <= mb.y + mb.height) return;
          }
          _close();
        } catch { _close(); }
      });
    } catch {}
  }

  return { register, close: _close, isOpen: _isOpen };
}

module.exports = { createAnchoredPopover };
