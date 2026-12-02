'use strict';


const path = require('path');

const WIN_W = 424;
const PAD = 24;
const GAP = 2;
const EDGE = 8;
const AIM = { x: PAD + 16 + 19, y: PAD + 15 + 19 };

function placeCard({ target, anchor, workArea: wa, size, aim }) {
  const { w, h } = size;
  const ax = aim ? aim.x : w / 2;
  const ay = aim ? aim.y : h / 2;
  const clampX = (x) => Math.max(wa.x + EDGE, Math.min(x, wa.x + wa.width - w - EDGE));
  const clampY = (y) => Math.max(wa.y + EDGE, Math.min(y, wa.y + wa.height - h - EDGE));
  if (!anchor) {
    return { x: Math.round(clampX(wa.x + (wa.width - w) / 2)), y: Math.round(clampY(wa.y + wa.height - h - 28)), arrow: 'none' };
  }
  const midY = target ? target.y + target.h / 2 : anchor.y + Math.min(anchor.h / 2, 90);
  const right = anchor.x + anchor.w + GAP;
  if (right + w <= wa.x + wa.width) {
    return { x: Math.round(right), y: Math.round(clampY(midY - ay)), arrow: 'left' };
  }
  const left = anchor.x - w - GAP;
  if (left >= wa.x) {
    return { x: Math.round(left), y: Math.round(clampY(midY - ay)), arrow: 'right' };
  }
  const cx = target ? target.x + Math.min(8, target.w / 2) : anchor.x + anchor.w / 2;
  return { x: Math.round(clampX(cx - ax)), y: Math.round(clampY(anchor.y + anchor.h + GAP)), arrow: 'up' };
}

let _win = null;
let _ready = false;
let _state = null;
let _onClose = null;
let _token = 0;
let _height = 0;
let _ipcWired = false;

function _wireIpc() {
  if (_ipcWired) return;
  _ipcWired = true;
  const { ipcMain } = require('electron');
  const fromCard = (e) => !!(_win && !_win.isDestroyed() && e && e.sender === _win.webContents);
  ipcMain.on('point-coach-size', (e, h) => {
    if (!fromCard(e)) return;
    const n = Number(h);
    if (!Number.isFinite(n) || n <= 0 || n > 600) return;
    _height = Math.round(n) + 2 * PAD;
    _placeAndShow();
  });
  ipcMain.on('point-coach-close', (e) => {
    if (!fromCard(e)) return;
    const cb = _onClose;
    hide();
    try { if (cb) cb(); } catch {}
  });
}

function _workArea() {
  const { screen } = require('electron');
  const r = (_state && (_state.target || _state.anchor)) || null;
  try {
    const d = r
      ? screen.getDisplayMatching({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.w)), height: Math.max(1, Math.round(r.h)) })
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    return d.workArea;
  } catch { return { x: 0, y: 0, width: 1440, height: 900 }; }
}

function _placement() {
  return placeCard({
    target: (_state && _state.target) || null,
    anchor: (_state && _state.anchor) || null,
    workArea: _workArea(),
    size: { w: WIN_W, h: _height || 160 },
    aim: AIM,
  });
}

function _placeAndShow() {
  if (!_win || _win.isDestroyed() || !_state || !_height) return;
  const { x, y } = _placement();
  try { _win.setBounds({ x, y, width: WIN_W, height: _height }); } catch {}
  try { if (!_win.isVisible()) _win.showInactive(); } catch {}
}

function _flush() {
  if (!_ready || !_win || _win.isDestroyed() || !_state) return;
  const { arrow } = _placement();
  const { mode, title, sub, note, steps } = _state;
  try {
    _win.webContents.send('point-coach-state', {
      mode: mode || 'point', title: title || '', sub: sub || '', note: note || '',
      steps: Array.isArray(steps) ? steps.slice(0, 4) : [], arrow,
    });
  } catch {}
}

function _ensureWindow() {
  if (_win && !_win.isDestroyed()) return _win;
  const { BrowserWindow } = require('electron');
  let pos = null;
  try {
    const wa = _workArea();
    pos = { x: Math.round(wa.x + (wa.width - WIN_W) / 2), y: Math.round(wa.y + wa.height - 200) };
  } catch {}
  _ready = false;
  _height = 0;
  _win = new BrowserWindow({
    width: WIN_W,
    height: 160,
    ...(pos || {}),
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
    show: false,
    hasShadow: false,
    ...(process.platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '..', 'preload-point-coach.js'),
    },
  });
  require('./windowList').keepOutOfWindowList(_win);
  const created = _win;
  try { created.setMovable(false); } catch {}
  try { created.setAlwaysOnTop(true, 'floating'); } catch {}
  try { created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
  created.on('closed', () => { if (_win === created) { _win = null; _ready = false; } });
  created.webContents.once('did-finish-load', () => {
    if (_win !== created) return;
    _ready = true;
    _flush();
  });
  try { created.loadFile(path.join(__dirname, '..', 'point-coach.html')); } catch {}
  return created;
}

function show(state, { onClose } = {}) {
  if (process.platform !== 'darwin') return 0;
  _wireIpc();
  _token += 1;
  _state = { ...state };
  _onClose = typeof onClose === 'function' ? onClose : null;
  _ensureWindow();
  _flush();
  return _token;
}

function update(token, patch) {
  if (!token || token !== _token || !_state) return false;
  _state = { ..._state, ...patch };
  _flush();
  return true;
}

function hide(token) {
  if (token != null && token !== _token) return;
  _state = null;
  _onClose = null;
  _height = 0;
  const w = _win; _win = null; _ready = false;
  try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
}

module.exports = { show, update, hide, placeCard, WIN_W, PAD, AIM };
