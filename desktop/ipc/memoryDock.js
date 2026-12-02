const path = require('path');
const { BrowserWindow, ipcMain } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

let _ownerWin = null;
let _rect = null;
let _initState = null;
let _followHandlers = null;
let _pollTimer = null;
let _lastCb = null;

function _isOpen() {
  return state.memoryDockWindow && !state.memoryDockWindow.isDestroyed();
}

function _ownerContents() {
  return (_ownerWin && !_ownerWin.isDestroyed()) ? _ownerWin.webContents : null;
}

function _screenBounds() {
  if (!_rect || !_ownerWin || _ownerWin.isDestroyed()) return null;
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
      preload: path.join(__dirname, '..', 'preload-memory-dock.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  require('../lib/windowList').keepOutOfWindowList(win);
  state.memoryDockWindow = win;
  _attachFollow();

  win.loadFile(path.join(__dirname, '..', 'memory-dock.html'));
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    win.showInactive();
    setTimeout(() => { if (!win.isDestroyed()) windowManager.applyAcrylic(win); }, 40);
    try { win.webContents.send('mdock:init', _initState); } catch {}
    _position();
  });
  win.on('closed', () => { if (state.memoryDockWindow === win) state.memoryDockWindow = null; });
}

function register() {
  ipcMain.on('memory-dock:open', (e, payload) => {
    try { _open(payload, BrowserWindow.fromWebContents(e.sender)); } catch {}
  });
  ipcMain.on('memory-dock:reposition', (_e, rect) => {
    if (!rect) return;
    _rect = rect;
    _position();
  });
  ipcMain.on('memory-dock:close', () => { _close(); });

  ipcMain.on('mdock:search', (_e, q) => { const sc = _ownerContents(); if (sc) sc.send('memory-dock:search', q || ''); });
  ipcMain.on('mdock:view',   (_e, v) => { const sc = _ownerContents(); if (sc) sc.send('memory-dock:view', v === 'index' ? 'index' : 'field'); });
}

module.exports = { register, close: _close };
