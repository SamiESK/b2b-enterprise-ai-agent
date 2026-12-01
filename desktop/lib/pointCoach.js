'use strict';

/**
 * pointCoach.js — a small card that sits beside another app's window, points
 * at one control in it, and waits there until the user has clicked it.
 *
 *            Safari Settings ▸ Developer              ┌───────────────────────────┐
 *   ┌────────────────────────────────────────┐        │ ←  Tick “Allow JavaScript  │
 *   │  ☐ Allow JavaScript from Apple Events ◀┼────────│    from Apple Events”      │
 *   │  ☐ Allow remote automation             │        │    Your pointer is on it.  │
 *   └────────────────────────────────────────┘        └───────────────────────────┘
 *
 * Used by lib/safariSetup.js. A security setting has to be ticked by the user,
 * and a card that says "this box, right here" beside the box beats a dialog
 * describing where to look for it.
 *
 * Same family as lib/permissionCoach.js (the drag-into-the-list bar), and the
 * same window recipe: that file explains why the option set is copied from the
 * mini strip rather than composed. Two differences, both deliberate:
 *   - no drag, so no app-icon lookup — the source of that bar's crashes;
 *   - FLOATING, not screen-saver level: the card belongs above Safari's
 *     Settings window but below the confirmation Safari or macOS may raise
 *     when the box is ticked, which it must never cover.
 *
 * The page measures its card and reports the height; the window is sized to
 * the card exactly (transparent is not click-through, so spare height would
 * sit over the other app and eat its clicks), then placed.
 */

const path = require('path');

const WIN_W = 424;    // the card is WIN_W - 2 * PAD wide
// Transparent margin the card's own shadow draws into. Wide enough for the
// whole shadow: a window clips what it draws, and a soft shadow cut off at the
// window's edge shows as a faint grey rectangle around the card.
const PAD = 24;
const GAP = 2;        // between the other window's edge and that margin
const EDGE = 8;       // never closer than this to the work area's edge
// Where the arrow's badge sits in the window — PAD, then the card's padding
// (16px left, 15px top in point-coach.html), then half the 38px badge. The
// card is placed so THIS point lines up with the control, not the card's
// middle: the arrow points at the box instead of somewhere near it.
const AIM = { x: PAD + 16 + 19, y: PAD + 15 + 19 };

/**
 * Where the card goes. Pure.
 *   target    the control's rect in screen points, or null
 *   anchor    its window's rect, or null
 *   workArea  the display's work area
 *   size      { w, h } of the card's window
 *   aim       { x, y } of the arrow within the window (default: its middle)
 * → { x, y, arrow }, where arrow says which way the card points: 'left' (it
 *   sits right of the window), 'right' (left of it), 'up' (under it), or
 *   'none' (no window to point at: bottom centre of the screen).
 *
 * Beside the window, with the arrow level with the control, is the spot that
 * points without covering anything in Settings. Under the window only when
 * neither side has room.
 */
function placeCard({ target, anchor, workArea: wa, size, aim }) {
  const { w, h } = size;
  const ax = aim ? aim.x : w / 2;
  const ay = aim ? aim.y : h / 2;
  const clampX = (x) => Math.max(wa.x + EDGE, Math.min(x, wa.x + wa.width - w - EDGE));
  const clampY = (y) => Math.max(wa.y + EDGE, Math.min(y, wa.y + wa.height - h - EDGE));
  if (!anchor) {
    return { x: Math.round(clampX(wa.x + (wa.width - w) / 2)), y: Math.round(clampY(wa.y + wa.height - h - 28)), arrow: 'none' };
  }
  // Level with the control; without one, level with the top of the window,
  // where the toolbar the steps talk about is.
  const midY = target ? target.y + target.h / 2 : anchor.y + Math.min(anchor.h / 2, 90);
  // The window's transparent margin may touch the screen edge; the card inside
  // it still sits PAD clear of it.
  const right = anchor.x + anchor.w + GAP;
  if (right + w <= wa.x + wa.width) {
    return { x: Math.round(right), y: Math.round(clampY(midY - ay)), arrow: 'left' };
  }
  const left = anchor.x - w - GAP;
  if (left >= wa.x) {
    return { x: Math.round(left), y: Math.round(clampY(midY - ay)), arrow: 'right' };
  }
  // Under the window, the arrow below the box (its left end, where the square is).
  const cx = target ? target.x + Math.min(8, target.w / 2) : anchor.x + anchor.w / 2;
  return { x: Math.round(clampX(cx - ax)), y: Math.round(clampY(anchor.y + anchor.h + GAP)), arrow: 'up' };
}

let _win = null;
let _ready = false;
let _state = null;      // what the card shows, plus target/anchor for placing it
let _onClose = null;
let _token = 0;
let _height = 0;        // the card's window height, as last measured by the page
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

/** Send the state to the page. Which way the arrow points depends only on the
 *  width (always WIN_W), so it is known before the page has measured itself. */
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
    focusable: false,      // the click it asks for belongs to Safari
    show: false,
    hasShadow: false,      // the card paints its own
    // Non-activating panel, as the strip and the permission coach: pressing ✕
    // must not raise QuickMind's windows over the Settings the user is in.
    ...(process.platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '..', 'preload-point-coach.js'),
    },
  });
  require('./windowList').keepOutOfWindowList(_win);   // not a window of its own (lib/windowList.js)
  const created = _win;
  try { created.setMovable(false); } catch {}
  // ORDER MATTERS: setAlwaysOnTop resets the window's collection behaviour, so
  // all-workspaces comes after it (the same rule as the permission coach).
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

/**
 * Show the card.
 * @param {{mode: 'point'|'steps'|'done', title: string, sub?: string, note?: string,
 *          steps?: string[], target?: object|null, anchor?: object|null}} state
 * @param {{onClose?: Function}} [opts]  called when the user presses ✕
 * @returns {number} a token for update() and hide(); a stale token does nothing,
 *          so an old flow's timer can never close a newer flow's card
 */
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

/** Change what the card says (e.g. to the green "done"). Keeps its place unless
 *  the patch moves it. */
function update(token, patch) {
  if (!token || token !== _token || !_state) return false;
  _state = { ..._state, ...patch };
  _flush();
  return true;
}

/** Take the card down. With a token, only if that card is still the current one. */
function hide(token) {
  if (token != null && token !== _token) return;
  _state = null;
  _onClose = null;
  _height = 0;
  const w = _win; _win = null; _ready = false;
  try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
}

module.exports = { show, update, hide, placeCard, WIN_W, PAD, AIM };
