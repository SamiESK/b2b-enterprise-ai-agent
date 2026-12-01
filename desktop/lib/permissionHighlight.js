'use strict';

/**
 * permissionHighlight.js — an arrow from the drag helper up into System
 * Settings, and a dashed highlight where the app list is.
 *
 * The drag helper (lib/permissionCoach.js) sits just under the System
 * Settings window and says "Drag to the list above". This draws the "above":
 * a pulsing outline on the list and an arrow running up to it from the
 * helper, so the drop has a target you can see (docs/adr/0030).
 *
 * ── IT CAN NEVER CATCH A CLICK OR A DROP ────────────────────────────────────
 * The layer lies OVER System Settings, so it ignores the mouse entirely
 * (setIgnoreMouseEvents(true)): clicks, scrolls and the drag of QuickMind into
 * the list all go straight through to the window underneath. It only draws.
 *
 * ── WHERE THE LIST IS, ROUGHLY ───────────────────────────────────────────────
 * We can't see inside System Settings: reading its layout would take the
 * Accessibility grant this flow is often asking for. What we do know, without
 * any grant, is its WINDOW frame (lib/macWindowProbe.js), and a privacy pane
 * lays its list out the same way inside it every time: a sidebar on the left,
 * a title and a line of text, then the list. LIST below holds those offsets,
 * measured on macOS 14 and 15. The box is generous — it says "in this list",
 * not "on this row" — and if the helper had to sit over the window (no room
 * below it) nothing is drawn at all rather than something wrong.
 *
 * ── THE WINDOW IS THE HELPER'S, OPTION FOR OPTION ───────────────────────────
 * Building the helper's window crashed packaged builds three times before its
 * option set settled (see permissionCoach.js _build). This layer is built
 * with that same set, nothing added inside the constructor, and every extra
 * applied after it. It is created only after the helper is on screen, inside
 * the helper's crash-fuse settle window, so a crash here stands the whole
 * helper down at the next launch instead of repeating. QM_COACH_HIGHLIGHT=0
 * turns the layer off on its own.
 */

const path = require('path');

// The list inside a System Settings privacy pane, from the window's frame.
// Tune here, nowhere else.
const LIST = {
  leftFrac: 0.31,   // the sidebar's share of the window's width
  inset: 16,        // the content's side margin
  top: 104,         // under the title row and the pane's line of text
  minH: 120,
  hFrac: 0.42,      // how much of the window's height the box may take
  bottomGap: 56,    // never down into the window's bottom edge
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * The layer's frame (screen coordinates) and what it draws (its own
 * coordinates), from the Settings window `anchor` {x,y,w,h} and the helper's
 * bounds {x,y,width,height}. null when there is no room to draw it. Pure.
 */
function highlightGeometry(anchor, coach, name = 'QuickMind') {
  if (!anchor || !coach) return null;
  const x = Math.round(anchor.x), y = Math.round(anchor.y), w = Math.round(anchor.w);
  const bx = Math.round(anchor.w * LIST.leftFrac) + LIST.inset;
  const bw = w - bx - LIST.inset;
  const by = LIST.top;
  const bh = Math.max(LIST.minH, Math.min(Math.round(anchor.h) - LIST.bottomGap - by, Math.round(anchor.h * LIST.hFrac)));
  // From the window's top down to just above the helper.
  const h = Math.round(coach.y - 2 - y);
  if (bw < 120 || h < by + bh + 40) return null;
  // Straight up from the helper's middle, kept inside the box's width.
  const cx = clamp(Math.round(coach.x + coach.width / 2 - x), bx + 30, bx + bw - 30);
  return {
    x, y, w, h,
    box: { x: bx, y: by, w: bw, h: bh },
    arrow: { x1: cx, y1: h - 6, x2: cx, y2: by + bh + 12 },
    label: `Drop ${name} in this list`,
  };
}

let _hl = null;

// The layer is decoration: no step of it may ever stop the helper, so each
// one is tried on its own and a failure is only logged.
function _try(label, fn) {
  try { return fn(); } catch (e) { console.warn(`[highlight] ${label} failed: ${e && e.message}`); return undefined; }
}

/** Draw (or move) the layer for the helper at `coachBounds`. macOS only. */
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
    // Everything goes through to System Settings: clicks, scrolls, the drop.
    _try('ignore mouse', () => created.setIgnoreMouseEvents(true));
    // Above Settings, on its Space. setAlwaysOnTop resets the collection
    // behaviour, so all-workspaces comes after it (as for the helper).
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
