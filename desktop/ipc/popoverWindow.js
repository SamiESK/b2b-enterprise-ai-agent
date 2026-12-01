// Native acrylic popover — a main-process controller factory.
//
// A transparent WCA-acrylic (Windows) / vibrancy (macOS) window anchored to an
// element inside the overlay, following the overlay as it moves. The overlay
// owns the popover's state and logic: it says "open at this rect" (optionally
// with rendered HTML), the window relays clicks back, and the overlay decides
// what they mean. Both the notification bell's popup (ipc/notifWindow.js) and
// the Notes editor's Transforms menu (ipc/transformsWindow.js) are instances.
//
// WHY A WINDOW AND NOT A DIV. An in-page `position:fixed` menu is only
// viewport-relative when no ancestor captures it, and in this overlay two do:
// `.app` carries a backdrop-filter and `.view.active` keeps a transform after
// its enter animation. Chromium makes either the containing block, and a
// containing block with overflow:hidden also CLIPS the menu — the Transforms
// dropdown opened past the Notes view's edge and was cut off. A separate OS
// window has no ancestors to be clipped by, and it gets the real acrylic the
// strip and the main window have, instead of a CSS imitation.
//
// One instance per config; the instance's BrowserWindow lives on
// `state[cfg.stateKey]` so windowManager's z-order and tint loops can see it.
const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

/**
 * @param {object} cfg
 * @param {string} cfg.stateKey        appState field holding the BrowserWindow (e.g. 'notifWindow')
 * @param {number} cfg.width           window width in DIPs
 * @param {number} cfg.defaultHeight   height before the window reports its content height
 * @param {number} cfg.minHeight       clamp for reported heights
 * @param {number} cfg.maxHeight
 * @param {number} [cfg.gap=10]        clearance below the anchor
 * @param {string} cfg.htmlFile        page to load, relative to desktop/
 * @param {string} cfg.preloadFile     preload for that page, relative to desktop/
 * @param {string} [cfg.glassRoot]     macOS Liquid Glass: the page's root, which takes the app's ground
 * @param {number} [cfg.glassRadius]   …and the corner the glass is cut to (the root's CSS radius)
 * @param {object} cfg.channels        overlay↔main:  render, close, closed, action, [progress]
 *                                     window↔main:   wRender, wSetHeight, wDismiss, wAction, [wProgress]
 */
function createAnchoredPopover(cfg) {
  const WIN_W = cfg.width;
  const DEFAULT_H = cfg.defaultHeight;
  const GAP = cfg.gap == null ? 10 : cfg.gap;
  const CH = cfg.channels;

  let _anchorRel = null;   // anchor rect relative to the overlay viewport (CSS px)
  let _anchor = null;      // anchor rect in screen DIPs (recomputed on overlay move)
  let _followHandlers = null;
  let _pendingHtml = null; // last HTML pushed before the window finished loading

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
    // ── CSS PIXELS ARE NOT DIPs WHEN THE PAGE IS ZOOMED ──────────────────────
    // `_anchorRel` is the anchor's getBoundingClientRect() — CSS pixels inside a
    // page that windowManager zooms for UI scale (applyUiScale → setZoomFactor,
    // from the display's DIP extent). `cb` is in DIPs. At zoom z one CSS pixel
    // is z DIPs, so adding them raw was only right at z === 1 — on a large
    // display (z = 1.25) the bell sits ~1900 CSS px in, and the popup landed
    // ~475 DIPs short of it. Same bug, same fix as ipc/contextPicker.js.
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
    // Below the anchor, right edge aligned to the anchor's right edge — then
    // kept inside the display's work area.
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
    // HTML is optional: a static popover (the Transforms menu) ships its rows
    // in its own page and only needs the anchor.
    _pendingHtml = payload.html == null ? null : String(payload.html);

    if (_isOpen()) {
      // Already open — just (re)render + reposition.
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
      // macOS: a real shadow makes the OS draw a rounded window MASK that clips
      // the vibrancy to the corners — without it the frosted material fills the
      // square window behind the page's rounded panel, and the corners show as
      // a lighter second outline ("weird rounded edges"). Same as the context
      // picker (ipc/contextPicker.js). Windows rounds with DWM + WCA instead.
      focusable: false, show: false, hasShadow: process.platform === 'darwin', roundedCorners: true,
      // macOS: the main window's material — Liquid Glass when it is on it, the
      // vibrancy otherwise (lib/liquidGlass.js popupMaterialOptions).
      ...liquidGlass.popupMaterialOptions(),
      webPreferences: {
        preload: path.join(__dirname, '..', cfg.preloadFile),
        contextIsolation: true, nodeIntegration: false,
      },
    });
    require('../lib/windowList').keepOutOfWindowList(win);   // a popup, not a window of its own (lib/windowList.js)
    state[cfg.stateKey] = win;
    // The glass goes in before the page loads, at this popup's own corner.
    const onGlass = liquidGlass.applyToPopup(win, { radius: cfg.glassRadius });
    _attachFollow();

    win.setAlwaysOnTop(true, 'screen-saver', 1);
    // skipTransformProcessType: the plain call runs an app-wide accessory
    // demotion (Dock icon blink) every time the popup appears — see windowManager.js.
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    _place(win, DEFAULT_H);
    win.loadFile(path.join(__dirname, '..', cfg.htmlFile));

    win.webContents.once('did-finish-load', async () => {
      if (win.isDestroyed()) return;
      // Over Liquid Glass the page takes the main window's ground, cut to the
      // glass's corner (liquidGlass.popupCss). In before the first frame.
      if (onGlass && cfg.glassRoot) {
        try { await win.webContents.insertCSS(liquidGlass.popupCss(cfg.glassRoot, { radius: cfg.glassRadius })); } catch { /* the page's own ground */ }
        if (win.isDestroyed()) return;
      }
      win.showInactive();
      setTimeout(() => {
        if (win.isDestroyed()) return;
        windowManager.applyAcrylic(win);
        const backdrop = require('../lib/backdrop');
        // Liquid Glass: the shade is CSS, through the variables popupCss reads.
        if (onGlass) {
          try { win.webContents.send('glass:tint-css', { vars: liquidGlass.popupVars(backdrop.getGlassTint().a) }); } catch { /* mid-teardown */ }
          return;
        }
        // Native-first, after the material exists to hold the layer: the tint
        // goes INSIDE the glass when the binary can, and the CSS var is then
        // defined as transparent so the stylesheet's fallback stays quiet. An
        // older binary gets the CSS shade — its own previous behaviour.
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
    // Overlay → main: open/re-render the window.
    ipcMain.on(CH.render, (_e, payload) => { try { _open(payload); } catch {} });
    // Overlay → main: lightweight in-window patch (the bell's download progress).
    if (CH.progress && CH.wProgress) {
      ipcMain.on(CH.progress, (_e, data) => {
        if (_isOpen()) _win().webContents.send(CH.wProgress, data || {});
      });
    }
    // Overlay → main: close.
    ipcMain.on(CH.close, () => _close());

    // Window → main: a row/button was clicked → relay to the overlay.
    ipcMain.on(CH.wAction, (_e, payload) => {
      const mc = _mainContents();
      if (mc) mc.send(CH.action, payload || {});
    });
    // Window → main: size to content.
    ipcMain.on(CH.wSetHeight, (_e, h) => {
      if (!_isOpen()) return;
      _place(_win(), Math.max(cfg.minHeight, Math.min(cfg.maxHeight, Math.round(h) || DEFAULT_H)));
    });
    // Window → main: dismiss (Esc).
    ipcMain.on(CH.wDismiss, () => _close());

    // Outside-click dismiss via the global hook (window is non-focusable).
    // Ignore clicks inside the window and anywhere on the overlay: the overlay
    // decides for itself what a click on it means (the bell keeps its popup
    // attached while you use the overlay; the Transforms menu closes on any
    // click outside its button — both handled in the renderer).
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
