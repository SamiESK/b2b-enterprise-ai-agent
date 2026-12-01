'use strict';

/**
 * Manual test harness for qm-backdrop.
 *
 *   cd desktop\native\qm-backdrop
 *   npm install
 *   npm run build
 *   npx electron harness/main.js
 *
 * It opens TWO transparent target windows — a "panel" and a "pill/strip" — plus
 * an opaque control window, because the multi-window case (dashboard AND strip,
 * each with its own backdrop keyed by HWND) is the thing most likely to break
 * and the least likely to be noticed.
 *
 * Every result is printed to stdout AND to the control window, so a screenshot
 * plus the terminal is a complete report.
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

const bd = require('..');

let panel = null;
let strip = null;
let controls = null;

const PANEL = { w: 900, h: 640 };
const STRIP = { w: 420, h: 160 };

function say(tag, payload) {
  console.log(`[harness] ${tag}`, JSON.stringify(payload, null, 2));
  if (controls && !controls.isDestroyed()) {
    controls.webContents.send('log', { tag, payload });
  }
}

function makeTarget(title, size, x, y) {
  const win = new BrowserWindow({
    width: size.w,
    height: size.h,
    x,
    y,
    frame: false,
    // The premise under test: Chromium's own (topmost) composition layer must
    // be genuinely alpha-transparent for anything on the layer below to show.
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,          // resizable ON PURPOSE — resize/DPI handling is under test
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'target.html'), { query: { title } });
  return win;
}

function targetFor(which) {
  return which === 'strip' ? strip : panel;
}

// ── MERCURY ─────────────────────────────────────────────────────────────────
// The five-key-frame character from the approved design: neck into a tall
// column, climb, flood outward past the target, settle.
//
// The multipliers live HERE, in the caller, and deliberately NOT in index.js or
// backdrop.cpp. The native API stays dumb — absolute numbers, no character, no
// knowledge that "Mercury" exists — exactly as setShape is dumb today. In the
// app the same job belongs in desktop/lib/surfaceGeometry.js, which already
// owns the DIP-space shape maths and is unit-tested; this copy exists so the
// harness can exercise the key-frame path without the app.
//
// Every frame states its own box. `x`/`y` are recomputed per frame because a
// box that changes width around a moving centre has to be RE-CENTRED — inherit
// `x` and the neck would grow out of the left edge instead of the middle.
const MERCURY_MS = 620;
const MERCURY_EASING = [0.34, 1.3, 0.5, 1];

function mercuryFrames(from, to) {
  const lerp = (a, b, t) => a + (b - a) * t;
  const fcx = from.x + from.w / 2;
  const fcy = from.y + from.h / 2;
  const tcx = to.x + to.w / 2;
  const tcy = to.y + to.h / 2;
  // Centre the box on the point `t` of the way from one centre to the other.
  const at = (t, w, h, radius, easing) => {
    const f = { at: t, x: lerp(fcx, tcx, t) - w / 2, y: lerp(fcy, tcy, t) - h / 2, w, h, radius };
    if (easing) f.easing = easing;
    return f;
  };
  return [
    at(0.00, from.w, from.h, from.radius),
    // THE NECK. '50%' is resolved natively against THIS frame's own box, so it
    // is a capsule at whatever w*0.44 x h*2.40 turns out to be. `ease-in` here
    // governs the segment ENDING at 0.26 — the climb INTO the neck — which is
    // what a CSS twin declares at 0%, not at 26%.
    at(0.26, from.w * 0.44, from.h * 2.40, '50%', 'ease-in'),
    at(0.50, from.w * 0.70, to.h * 0.86, '42%'),
    // THE FLOOD: 4% past the target box. Note `to.radius + 8` is clamped to
    // min(w,h)/2 of THIS frame, so the overshoot reads on a large panel and is
    // almost invisible collapsing to a pill whose radius is already at the
    // stadium ceiling. Check `frames[3].clamped` in the result before calling
    // that a bug.
    at(0.82, to.w * 1.04, to.h * 1.02, to.radius + 8),
    at(1.00, to.w, to.h, to.radius),
  ];
}

// The pill the strip collapses to, and the full-bleed panel it expands into.
function pillRect(win) {
  const b = win.getContentBounds();
  return { x: (b.width - 132) / 2, y: b.height - 46, w: 132, h: 46, radius: 23 };
}
function fullRect(win) {
  const b = win.getContentBounds();
  return { x: 0, y: 0, w: b.width, h: b.height, radius: 24 };
}

app.whenReady().then(() => {
  say('diagnostics', bd.diagnostics());
  say('isSupported', bd.isSupported());

  panel = makeTarget('PANEL', PANEL, 80, 80);
  strip = makeTarget('STRIP', STRIP, 80, 780);

  controls = new BrowserWindow({
    width: 460,
    height: 720,
    x: 1020,
    y: 80,
    title: 'qm-backdrop harness',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  controls.loadFile(path.join(__dirname, 'controls.html'));

  ipcMain.handle('cmd', (_e, { name, which, arg }) => {
    const win = targetFor(which);
    let res;
    switch (name) {
      case 'attach':
        res = bd.attach(win, { material: 'acrylic', tint: { r: 20, g: 20, b: 24, a: 0.35 } });
        break;
      case 'attach-notint':
        res = bd.attach(win, { material: 'acrylic' });
        break;
      case 'material-none':
        res = bd.setMaterial(win, 'none');
        break;
      case 'material-acrylic':
        res = bd.setMaterial(win, 'acrylic');
        break;
      case 'material-window-brush':
        res = bd.setMaterial(win, { material: 'acrylic', hostBrush: false });
        break;
      case 'shape-full':
        res = bd.setShape(win, { radius: 24 });
        break;
      case 'shape-pill': {
        const b = win.getContentBounds();
        res = bd.setShape(win, {
          x: (b.width - 132) / 2, y: b.height - 46, w: 132, h: 46, radius: 23,
        });
        break;
      }
      case 'shape-corners':
        res = bd.setShape(win, { radius: { tl: 40, tr: 4, bl: 4, br: 40 } });
        break;
      case 'expand': {
        const b = win.getContentBounds();
        res = bd.animateShape(win, {
          from: { x: (b.width - 132) / 2, y: b.height - 46, w: 132, h: 46, radius: 23 },
          to: { radius: 24 },
          ms: 500,
        });
        break;
      }
      case 'collapse': {
        const b = win.getContentBounds();
        res = bd.animateShape(win, {
          to: { x: (b.width - 132) / 2, y: b.height - 46, w: 132, h: 46, radius: 23 },
          ms: 500,
        });
        break;
      }
      case 'interrupt': {
        // Fire a collapse, then an expand 150ms in. With no `from` the second
        // animation must pick up from wherever the first one had got to.
        const b = win.getContentBounds();
        bd.animateShape(win, {
          to: { x: (b.width - 132) / 2, y: b.height - 46, w: 132, h: 46, radius: 23 },
          ms: 800,
        });
        setTimeout(() => {
          say('interrupt/second-leg', bd.animateShape(win, { to: { radius: 24 }, ms: 400 }));
        }, 150);
        res = { ok: true, note: 'first leg started; second fires in 150ms' };
        break;
      }
      case 'mercury-expand':
        res = bd.animateShape(win, {
          frames: mercuryFrames(pillRect(win), fullRect(win)),
          ms: MERCURY_MS,
          easing: MERCURY_EASING,
        });
        break;
      case 'mercury-collapse':
        res = bd.animateShape(win, {
          frames: mercuryFrames(fullRect(win), pillRect(win)),
          ms: MERCURY_MS,
          easing: MERCURY_EASING,
        });
        break;
      case 'mercury-interrupt': {
        // Interrupt ~300ms into a 620ms Mercury. The second leg drops the frame
        // at 0.00, so with no key frame at 0 the compositor must pick up from
        // wherever the clip actually IS — mid-neck — instead of snapping back.
        bd.animateShape(win, {
          frames: mercuryFrames(pillRect(win), fullRect(win)),
          ms: MERCURY_MS,
          easing: MERCURY_EASING,
        });
        setTimeout(() => {
          const back = mercuryFrames(fullRect(win), pillRect(win)).slice(1);
          say('mercury-interrupt/second-leg', bd.animateShape(win, {
            frames: back, ms: MERCURY_MS, easing: MERCURY_EASING,
          }));
        }, 300);
        res = { ok: true, note: 'first leg started; the second fires in 300ms' };
        break;
      }
      case 'mercury-dup-offset': {
        // The failure the compositor NEVER reports: InsertKeyFrame silently
        // replaces a duplicate key. Must come back { ok:false, reason:
        // 'bad-frames' } from the JS layer, not a five-frame animation that
        // quietly ran as four.
        const frames = mercuryFrames(pillRect(win), fullRect(win));
        frames[2].at = frames[1].at;
        res = bd.animateShape(win, { frames, ms: MERCURY_MS });
        break;
      }
      case 'mercury-nan': {
        // A NaN `w` falls through ParseShape's "omitted = full client area"
        // default, so an unguarded one is a full-window flash of acrylic at 26%
        // progress. Must be REFUSED, not rendered.
        const frames = mercuryFrames(pillRect(win), fullRect(win));
        frames[1].w = NaN;
        res = bd.animateShape(win, { frames, ms: MERCURY_MS });
        break;
      }
      case 'metrics':
        res = bd.metrics(win);
        break;
      case 'detach':
        res = bd.detach(win);
        break;
      case 'reattach':
        // Re-attach without detaching first — the orphaned-clip trap.
        res = bd.attach(win);
        break;
      case 'resize':
        win.setContentSize(win.getContentBounds().width + (arg || 120),
                           win.getContentBounds().height + (arg || 80));
        res = { ok: true, note: 'resized; the shape should follow on the next tick' };
        break;
      case 'close':
        win.close();
        res = { ok: true, note: 'closed; detach must happen automatically' };
        break;
      case 'disable':
        bd.setDisabled(true);
        res = bd.diagnostics();
        break;
      case 'enable':
        bd.setDisabled(false);
        res = bd.diagnostics();
        break;
      case 'diagnostics':
        res = bd.diagnostics();
        break;
      default:
        res = { ok: false, reason: `unknown command ${name}` };
    }
    say(`${name}(${which})`, res);
    return res;
  });
});

app.on('window-all-closed', () => app.quit());
