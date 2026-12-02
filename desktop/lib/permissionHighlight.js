'use strict';


const path = require('path');

const LIST = {
  leftFrac: 0.31,
  inset: 16,
  top: 104,
  minH: 120,
  hFrac: 0.42,
  bottomGap: 56,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function highlightGeometry(anchor, coach, name = 'QuickMind') {
  if (!anchor || !coach) return null;
  const x = Math.round(anchor.x), y = Math.round(anchor.y), w = Math.round(anchor.w);
  const bx = Math.round(anchor.w * LIST.leftFrac) + LIST.inset;
  const bw = w - bx - LIST.inset;
  const by = LIST.top;
  const bh = Math.max(LIST.minH, Math.min(Math.round(anchor.h) - LIST.bottomGap - by, Math.round(anchor.h * LIST.hFrac)));
  const h = Math.round(coach.y - 2 - y);
  if (bw < 120 || h < by + bh + 40) return null;
  const cx = clamp(Math.round(coach.x + coach.width / 2 - x), bx + 30, bx + bw - 30);
  return {
    x, y, w, h,
    box: { x: bx, y: by, w: bw, h: bh },
    arrow: { x1: cx, y1: h - 6, x2: cx, y2: by + bh + 12 },
    label: `Drop ${name} in this list`,
  };
}

let _hl = null;

function _try(label, fn) {
  try { return fn(); } catch (e) { console.warn(`[highlight] ${label} failed: ${e && e.message}`); return undefined; }
}

function showHighlight(anchor, coachBounds, name) {
  if (process.platform !== 'darwin' || process.env.QM_COACH_HIGHLIGHT === '0') return;
  const g = highlightGeometry(anchor, coachBounds, name);
  if (!g) { hideHighlight(); return; }
  const frame = { x: g.x, y: g.y, width: g.w, height: g.h };
  if (!_hl || _hl.isDestroyed()) {
    const { BrowserWindow } = require('electron');
    console.log(`[highlight] creating ${g.w}x${g.h}@${g.x},${g.y}`);
    _hl = new BrowserWindow({
      ...frame,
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
      type: 'panel',
      visualEffectState: 'active',
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    const created = _hl;
    _try('window list', () => require('./windowList').keepOutOfWindowList(created));
    _try('ignore mouse', () => created.setIgnoreMouseEvents(true));
    _try('always on top', () => created.setAlwaysOnTop(true, 'screen-saver', 0));
    _try('all workspaces', () => created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }));
    created.on('closed', () => { if (_hl === created) _hl = null; });
    created.webContents.once('did-finish-load', () => _try('show', () => { if (!created.isDestroyed()) created.showInactive(); }));
  } else {
    _try('move', () => _hl.setBounds(frame));
  }
  const page = { w: g.w, h: g.h, box: g.box, arrow: g.arrow, label: g.label };
  _try('load', () => _hl.loadFile(path.join(__dirname, '..', 'permission-highlight.html'), { query: { g: JSON.stringify(page) } }));
}

function hideHighlight() {
  const w = _hl; _hl = null;
  _try('hide', () => { if (w && !w.isDestroyed()) w.destroy(); });
}

module.exports = { showHighlight, hideHighlight, highlightGeometry, LIST };
