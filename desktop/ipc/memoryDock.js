// Native acrylic Memory dock — main-process controller.
// The Memory view's search + 3D-Map/List toggle can't get a real frosted-glass
// look as an in-page element (on Windows the dashboard page is transparent, so a
// CSS backdrop-filter has no app pixels to blur). So we float a dedicated
// transparent WCA-acrylic window over the dock's spot — same approach as the
// context-picker / mini-strip — and relay the search text + view toggle back to
// the overlay over IPC. The window is a CHILD of the overlay so it minimises,
// hides and z-orders with it (no alt-tab float), and we reposition it as the
// overlay moves/resizes.
const path = require('path');
const { BrowserWindow, ipcMain } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

let _ownerWin = null;        // the overlay (main) window
let _rect = null;            // dock rect in the owner's viewport (CSS px): {x,y,width,height}
let _initState = null;       // {view, query} pushed to the window on load
let _followHandlers = null;
let _pollTimer = null;       // bounds poller — tracks the owner through moves the
let _lastCb = null;          // discrete events miss (title-bar drag, maximize, snap)

function _isOpen() {
  return state.memoryDockWindow && !state.memoryDockWindow.isDestroyed();
}

function _ownerContents() {
  return (_ownerWin && !_ownerWin.isDestroyed()) ? _ownerWin.webContents : null;
}

// Screen bounds = owner's content-area origin + the viewport rect (no clamp).
function _screenBounds() {
  if (!_rect || !_ownerWin || _ownerWin.isDestroyed()) return null;
  // Glue the dock to its spot in the owner's content area; no work-area clamp
  // (clamping would detach it from the window when dragged near a screen edge).
  const cb = _ownerWin.getContentBounds();
  return {
    x: Math.round(cb.x + _rect.x),
    y: Math.round(cb.y + _rect.y),
    width:  Math.max(80, Math.round(_rect.width)),
    height: Math.max(28, Math.round(_rect.height)),
  };
}

function _position() {
  if (!_isOpen()) return;
  const b = _screenBounds();
  if (b) { try { state.memoryDockWindow.setBounds(b); } catch {} }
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
  // otherwise leave the dock stranded where it was first placed.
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
  const win = state.memoryDockWindow;
  state.memoryDockWindow = null;
  _rect = null; _initState = null; _ownerWin = null;
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('mdock:closing'); } catch {}
    setTimeout(() => { try { if (!win.isDestroyed()) win.close(); } catch {} }, 120);
  }
}

function _open(payload, ownerWin) {
  if (!ownerWin || ownerWin.isDestroyed()) return;
  _ownerWin   = ownerWin;
  _rect       = (payload && payload.rect) || null;
  _initState  = (payload && payload.state) || { view: 'field', query: '' };
  if (!_rect) return;

  // Already open → just re-sync position/state (overlay re-entered the view).
  if (_isOpen()) {
    _position();
    try { state.memoryDockWindow.webContents.send('mdock:init', _initState); } catch {}
    return;
  }

  const b = _screenBounds();
  const win = new BrowserWindow({
    x: b ? b.x : 0,
    y: b ? b.y : 0,
    width:  b ? b.width  : 420,
    height: b ? b.height : 52,
    parent: ownerWin,                 // hide/minimise/z-order with the overlay
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: true,                  // the search input must accept keystrokes
    show: false,
    hasShadow: process.platform === 'darwin',
    roundedCorners: true,
    ...(process.platform === 'darwin' ? { vibrancy: 'hud', visualEffectState: 'active' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-memory-dock.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  require('../lib/windowList').keepOutOfWindowList(win);   // part of the main window (lib/windowList.js)
  state.memoryDockWindow = win;
  _attachFollow();

  win.loadFile(path.join(__dirname, '..', 'memory-dock.html'));
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    win.showInactive();               // appear without stealing focus from the app
    setTimeout(() => { if (!win.isDestroyed()) windowManager.applyAcrylic(win); }, 40);
    try { win.webContents.send('mdock:init', _initState); } catch {}
    _position();
  });
  win.on('closed', () => { if (state.memoryDockWindow === win) state.memoryDockWindow = null; });
}

function register() {
  // overlay → main: open / re-sync the dock for the Memory view.
  ipcMain.on('memory-dock:open', (e, payload) => {
    try { _open(payload, BrowserWindow.fromWebContents(e.sender)); } catch {}
  });
  // overlay → main: the overlay moved/resized internally — update the dock rect.
  ipcMain.on('memory-dock:reposition', (_e, rect) => {
    if (!rect) return;
    _rect = rect;
    _position();
  });
  // overlay → main: leave the Memory view — tear the dock down.
  ipcMain.on('memory-dock:close', () => { _close(); });

  // dock window → main → overlay: relay search text + view toggle to memory.js.
  ipcMain.on('mdock:search', (_e, q) => { const sc = _ownerContents(); if (sc) sc.send('memory-dock:search', q || ''); });
  ipcMain.on('mdock:view',   (_e, v) => { const sc = _ownerContents(); if (sc) sc.send('memory-dock:view', v === 'index' ? 'index' : 'field'); });
}

module.exports = { register, close: _close };
