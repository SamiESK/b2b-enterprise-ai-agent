// Native acrylic Memory detail panel — main-process controller.
// Same story as the search dock (see ipc/memoryDock.js): an in-page panel can't
// get real frosted glass on Windows because the dashboard page is transparent, so
// a translucent panel just bleeds the cards behind it through. We float the detail
// panel as a dedicated transparent WCA-acrylic window over its spot instead. The
// overlay builds the panel's inner HTML (reusing all its existing render helpers)
// and ships it here as a string; this window renders it and relays the clicks
// (close / forget / pin / open-connected-memory) back to the overlay over IPC.
const path = require('path');
const { BrowserWindow, ipcMain } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

let _ownerWin = null;
let _rect = null;            // detail rect in the owner's viewport (CSS px)
let _payload = null;         // last { html, tint } so a fresh window can paint immediately
let _followHandlers = null;
let _pollTimer = null;       // bounds poller — tracks the owner through moves the
let _lastCb = null;          // discrete events miss (title-bar drag, maximize, snap)

function _isOpen() {
  return state.memoryDetailWindow && !state.memoryDetailWindow.isDestroyed();
}
function _ownerContents() {
  return (_ownerWin && !_ownerWin.isDestroyed()) ? _ownerWin.webContents : null;
}

function _screenBounds() {
  if (!_rect || !_ownerWin || _ownerWin.isDestroyed()) return null;
  // Glue the panel to exactly where the in-page element sits in the owner's
  // content area. Do NOT clamp to the work area — clamping would shove the panel
  // off the window (e.g. pin its bottom to the screen while its top floats free)
  // when the window is dragged low. It should track the window 1:1 and simply
  // clip at the screen edge, like the in-page panel would.
  const cb = _ownerWin.getContentBounds();
  return {
    x: Math.round(cb.x + _rect.x),
    y: Math.round(cb.y + _rect.y),
    width:  Math.max(160, Math.round(_rect.width)),
    height: Math.max(120, Math.round(_rect.height)),
  };
}

function _position() {
  if (!_isOpen()) return;
  const b = _screenBounds();
  if (b) { try { state.memoryDetailWindow.setBounds(b); } catch {} }
}

const _FOLLOW_EVENTS = ['move', 'moved', 'resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen'];

function _detachFollow() {
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  _lastCb = null;
  if (_ownerWin && !_ownerWin.isDestroyed() && _followHandlers) {
    _FOLLOW_EVENTS.forEach(ev => _ownerWin.removeListener(ev, _followHandlers.move));
    _ownerWin.removeListener('closed', _followHandlers.closed);
  }
  _followHandlers = null;
}
function _attachFollow() {
  if (!_ownerWin || _ownerWin.isDestroyed()) return;
  _detachFollow();
  const move   = () => _position();
  const closed = () => _close();
  _FOLLOW_EVENTS.forEach(ev => _ownerWin.on(ev, move));
  _ownerWin.on('closed', closed);
  _followHandlers = { move, closed };
  // Poll the owner's content bounds: title-bar (-webkit-app-region) drags, OS
  // snaps and maximize toggles don't reliably emit move/resize, which would
  // otherwise leave the panel stranded where it was first placed.
  _lastCb = null;
  _pollTimer = setInterval(() => {
    if (!_isOpen() || !_ownerWin || _ownerWin.isDestroyed()) return;
    const cb = _ownerWin.getContentBounds();
    if (!_lastCb || cb.x !== _lastCb.x || cb.y !== _lastCb.y || cb.width !== _lastCb.width || cb.height !== _lastCb.height) {
      _lastCb = cb;
      _position();
    }
  }, 30);
}

function _close() {
  _detachFollow();
  const win = state.memoryDetailWindow;
  state.memoryDetailWindow = null;
  _rect = null; _payload = null; _ownerWin = null;
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('mdetail:closing'); } catch {}
    setTimeout(() => { try { if (!win.isDestroyed()) win.close(); } catch {} }, 150);
  }
}

function _render() {
  if (_isOpen() && _payload) {
    try { state.memoryDetailWindow.webContents.send('mdetail:render', _payload); } catch {}
  }
}

function _open(payload, ownerWin) {
  if (!ownerWin || ownerWin.isDestroyed()) return;
  _ownerWin  = ownerWin;
  if (payload && payload.rect) _rect = payload.rect;
  _payload   = { html: (payload && payload.html) || '', tint: (payload && payload.tint) || '' };
  if (!_rect) return;

  // Already open → re-render content (navigating between connected memories) and
  // re-sync position; no need to recreate the window.
  if (_isOpen()) { _position(); _render(); return; }

  const b = _screenBounds();
  const win = new BrowserWindow({
    x: b ? b.x : 0, y: b ? b.y : 0,
    width:  b ? b.width  : 340,
    height: b ? b.height : 520,
    parent: ownerWin,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: true,
    show: false,
    hasShadow: process.platform === 'darwin',
    roundedCorners: true,
    ...(process.platform === 'darwin' ? { vibrancy: 'hud', visualEffectState: 'active' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-memory-detail.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  require('../lib/windowList').keepOutOfWindowList(win);   // part of the main window (lib/windowList.js)
  state.memoryDetailWindow = win;
  _attachFollow();

  win.loadFile(path.join(__dirname, '..', 'memory-detail.html'));
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    win.showInactive();
    setTimeout(() => { if (!win.isDestroyed()) windowManager.applyAcrylic(win); }, 40);
    _render();
    _position();
  });
  win.on('closed', () => { if (state.memoryDetailWindow === win) state.memoryDetailWindow = null; });
}

function register() {
  ipcMain.on('memory-detail:open', (e, payload) => {
    try { _open(payload, BrowserWindow.fromWebContents(e.sender)); } catch {}
  });
  ipcMain.on('memory-detail:reposition', (_e, rect) => { if (rect) { _rect = rect; _position(); } });
  ipcMain.on('memory-detail:close', () => { _close(); });

  // detail window → main → overlay (memory.js handles the actual work)
  ipcMain.on('mdetail:close',  () => { const sc = _ownerContents(); if (sc) sc.send('memory-detail:closed'); });
  ipcMain.on('mdetail:forget', () => { const sc = _ownerContents(); if (sc) sc.send('memory-detail:forget'); });
  ipcMain.on('mdetail:open',   (_e, id) => { const sc = _ownerContents(); if (sc) sc.send('memory-detail:open-related', id); });
  ipcMain.on('mdetail:hover',  (_e, id) => { const sc = _ownerContents(); if (sc) sc.send('memory-detail:hover-related', id); });
}

module.exports = { register, close: _close };
