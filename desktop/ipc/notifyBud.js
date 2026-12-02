'use strict';

const { ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const backdrop = require('../lib/backdrop');

const SHADE_H = 56;

const PANEL_RADIUS = 24;

let _applied = 0;
let _dir = 'down';
let _clipped = false;
let _baseH = 0;
let _grown = 0;
let _open = false;
let _clearTimer = null;

function _alive(w) { return !!(w && !w.isDestroyed()); }
function _strip() { const w = state.miniStripWindow; return _alive(w) ? w : null; }

function _canShow() {
  return !!(_strip() && state.pillViewMode === 'expanded' && !state.stripMorphing);
}

function _releaseFlag() {
  if (_clearTimer) clearTimeout(_clearTimer);
  _clearTimer = setTimeout(() => { _clearTimer = null; state._budLifting = false; }, 120);
}

function _arm() {
  const sw = _strip();
  if (!sw || _open) return _open;
  let b;
  try { b = sw.getBounds(); } catch { return false; }
  const disp = screen.getDisplayNearestPoint({
    x: b.x + Math.round(b.width / 2),
    y: b.y + Math.round(b.height / 2),
  });
  const bottom = b.y + b.height;
  if ((disp.workArea.y + disp.workArea.height) - bottom >= SHADE_H) _dir = 'down';
  else if ((disp.bounds.y + disp.bounds.height) - bottom >= SHADE_H) _dir = 'down';
  else if (b.y - disp.workArea.y >= SHADE_H) _dir = 'up';
  else {
    console.log('[shade] declined — no room above or below the strip');
    return false;
  }
  _open = true;
  _applied = 0;
  _grown = 0;
  state._budLifting = true;
  try { sw.setMinimumSize(1, 1); sw.setMaximumSize(0, 0); } catch { }
  try { _baseH = sw.getContentSize()[1]; } catch { _baseH = b.height; }
  _clipped = false;
  try { _clipped = !!backdrop.isNativeShape(sw); } catch { }
  return true;
}

function _growWindow(sw) {
  _shapeTo(sw, 0);
  try {
    const b = sw.getBounds();
    sw.setBounds({
      x: b.x,
      y: _dir === 'up' ? b.y - SHADE_H : b.y,
      width: b.width,
      height: b.height + SHADE_H,
    });
    _grown = SHADE_H;
  } catch { _clipped = false; }
}

function _shapeTo(sw, d) {
  try {
    backdrop.setShape(sw, { x: 0, y: 0, h: _baseH + d, radius: PANEL_RADIUS });
  } catch { }
}

function _grow(h) {
  if (!_open) return;
  const sw = _strip();
  if (!sw) return;
  const d = Math.max(0, Math.min(SHADE_H, Math.round(h)));
  if (d === _applied) return;

  if (_clipped) {
    if (!_grown) _growWindow(sw);
    if (_clipped) { _shapeTo(sw, d); _applied = d; return; }
  }

  const dd = d - _applied;
  try {
    const b = sw.getBounds();
    sw.setBounds({
      x: b.x,
      y: _dir === 'up' ? b.y - dd : b.y,
      width: b.width,
      height: b.height + dd,
    });
  } catch { return; }
  _applied = d;
  _grown += dd;
  _reclip(sw);
}

function _reclip(sw) {
  try {
    if (!backdrop.isNativeShape(sw)) return;
    backdrop.setShape(sw, { x: 0, y: 0, radius: PANEL_RADIUS });
  } catch { }
}

function _disarm() {
  if (!_open) return;
  const sw = _strip();
  const grown = _grown;
  const clipped = _clipped;
  _open = false;
  _applied = 0;
  _grown = 0;
  _clipped = false;
  if (sw) {
    if (grown) {
      try {
        const b = sw.getBounds();
        sw.setBounds({
          x: b.x,
          y: _dir === 'up' ? b.y + grown : b.y,
          width: b.width,
          height: b.height - grown,
        });
      } catch { }
    }
    if (clipped || grown) _reclip(sw);
    try {
      const b = sw.getBounds();
      sw.setMinimumSize(b.width, b.height);
      sw.setMaximumSize(b.width, b.height);
    } catch { }
  }
  _releaseFlag();
}

function show(item) {
  if (!item || !item.title) return false;
  if (!_canShow()) {
    console.log('[shade] declined — '
      + (!_strip() ? 'no strip window'
        : state.stripPanelOpen ? 'a panel is open'
        : state.pillViewMode !== 'expanded' ? `view is ${state.pillViewMode}`
          : 'strip is mid-morph'));
    return false;
  }
  if (!_open && !_arm()) return false;
  const sw = _strip();
  try {
    sw.webContents.send('strip-shade', { open: true, item, baseH: _baseH });
  } catch { return false; }
  return true;
}

function close(reason) {
  _disarm();
  const sw = _strip();
  if (sw) { try { sw.webContents.send('strip-shade', { open: false }); } catch { } }
  if (reason) console.log(`[shade] closed — ${reason}`);
}

function abort(reason) {
  if (_open) close(reason || 'aborted');
}

function register() {
  ipcMain.on('shade:height', (_e, h) => { if (_open) _grow(Number(h) || 0); });
  ipcMain.on('shade:done', () => close('done'));
  ipcMain.on('strip:panel-open', (_e, { open } = {}) => {
    state.stripPanelOpen = !!open;
  });
}

module.exports = {
  register, show, close, abort,
  SHADE_H,
  isOpen: () => _open,
};
