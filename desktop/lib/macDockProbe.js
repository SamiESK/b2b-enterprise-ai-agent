'use strict';

/**
 * macDockProbe — where is the macOS Dock on screen RIGHT NOW?
 *
 * The pill (and the open strip) sit on the bottom edge of the work area, just
 * above the Dock. But the work area only describes the Dock's RESERVED space:
 * with the Dock set to auto-hide, or with an app in fullscreen, the pill stayed
 * parked at the height a visible Dock would need — floating over empty space —
 * and when the auto-hide Dock slid up it did not make room.
 *
 * Reacting to the work area itself is not the fix: windowManager's _displaySig
 * notes why — a Dock slide fires display-metrics-changed and moves the anchor,
 * a self-sustaining oscillator. So this reads the Dock's ACTUAL frame (its
 * Accessibility list — the tile strip), which moves on screen when the Dock
 * shows or hides and never because of anything we do.
 *
 * ── A SEPARATE PROCESS ───────────────────────────────────────────────
 * One long-lived `osascript -l JavaScript` loops, asks System Events for the
 * Dock list's position and size, and prints a line only when it changes. Same
 * reasoning as macWindowProbe.js: a wrong native call here is a non-zero exit,
 * never a crash of the app. It uses the System Events Automation grant
 * QuickMind already needs to paste, and is only started once that grant is
 * confirmed — it must never be what raises the prompt.
 *
 * ── HOW OFTEN IT ASKS (2026-11-05) ─────────────────────────────────────
 * It asked every 0.3 s, forever: about seven System Events requests a second,
 * each one an Accessibility walk into the Dock. Stopping it alone made the
 * owner's Mac feel smoother. The Dock only moves in a few ways: it slides up
 * when the cursor reaches the edge it hides behind, a magnified one grows
 * under the cursor, and it comes and goes with fullscreen apps and ⌥⌘D. So it
 * asks every 0.3 s while the cursor is near a screen's bottom, left or right
 * edge, or the Dock moved a moment ago, and every 2 s otherwise. The cursor is
 * read in the script itself (NSEvent.mouseLocation: no Apple Event, no app
 * asked). When it cannot be read, the script asks at the old pace.
 * `dockShouldLook` and `nearEdge` are the rule, run by the script and by the
 * tests (__tests__/mac-background-load.test.js).
 *
 * Everything is optional: no data → callers keep the plain work area, exactly
 * as before.
 */

const { spawn } = require('child_process');

const POLL_S = 0.3;
const DOCK_GAP = 6;          // breathing room above a visible Dock
const FAST_MS = 300;         // near an edge, or while the Dock settles
const IDLE_MS = 2000;        // otherwise
const EDGE_PX = 140;         // where an auto-hidden Dock shows and a magnified one grows
const MOVING_MS = 1500;      // after the Dock moved, keep looking quickly

/** Is the cursor near the bottom, left or right edge of the screen it is on?
 *  Cocoa coordinates (y up) for both. Off every screen counts as near. */
function nearEdge(m, screens, edgePx) {
  for (var i = 0; i < screens.length; i++) {
    var s = screens[i];
    if (m.x >= s.x && m.x < s.x + s.w && m.y >= s.y && m.y < s.y + s.h) {
      return (m.y - s.y) < edgePx || (m.x - s.x) < edgePx || (s.x + s.w - m.x) < edgePx;
    }
  }
  return true;
}

/** Ask System Events now? m/screens null when the cursor could not be read. */
function dockShouldLook(m, screens, now, lastLookAt, lastChangeAt, o) {
  var since = now - lastLookAt;
  if (!m || !screens || !screens.length) return since >= o.fastMs;
  if (now - lastChangeAt < o.movingMs || nearEdge(m, screens, o.edgePx)) return since >= o.fastMs;
  return since >= o.idleMs;
}

const SCRIPT = `
ObjC.import('AppKit');
${nearEdge.toString()}
${dockShouldLook.toString()}
function qmMouse() {
  try { var p = $.NSEvent.mouseLocation; return { x: p.x, y: p.y }; } catch (e) { return null; }
}
function qmScreens() {
  try {
    var a = $.NSScreen.screens, out = [];
    for (var i = 0; i < a.count; i++) {
      var f = a.objectAtIndex(i).frame;
      out.push({ x: f.origin.x, y: f.origin.y, w: f.size.width, h: f.size.height });
    }
    return out;
  } catch (e) { return null; }
}
function run() {
  var se = Application('System Events');
  var o = { fastMs: ${FAST_MS}, idleMs: ${IDLE_MS}, edgePx: ${EDGE_PX}, movingMs: ${MOVING_MS} };
  var last = '', lastLookAt = 0, lastChangeAt = 0, screens = null, screensAt = 0;
  while (true) {
    var now = Date.now();
    if (!screens || now - screensAt > 5000) { screens = qmScreens(); screensAt = now; }
    if (dockShouldLook(qmMouse(), screens, now, lastLookAt, lastChangeAt, o)) {
      lastLookAt = now;
      var out;
      try {
        var l = se.processes.byName('Dock').lists[0];
        var p = l.position(), s = l.size();
        out = 'frame ' + p[0] + ' ' + p[1] + ' ' + s[0] + ' ' + s[1];
      } catch (e) { out = 'none'; }
      if (out !== last) { console.log(out); last = out; lastChangeAt = now; }
    }
    delay(${POLL_S});
  }
}
`;

/** One output line → { x, y, w, h } | null (no Dock list) | undefined (noise). */
function parseDockLine(line) {
  const t = String(line || '').trim();
  if (t === 'none') return null;
  const m = t.match(/^frame (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)$/);
  if (!m) return undefined;
  return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] };
}

/**
 * How much of a display's bottom edge the Dock covers right now, in px — or
 * null when that can't be known (no data, or the Dock is on a side, where the
 * work area is already right). 0 means the bottom edge is free: the Dock is
 * auto-hidden, or an app is fullscreen, or the Dock lives on another display.
 *
 * A visible bottom Dock never gets LESS room than the work area gives it, so
 * a permanently shown Dock looks exactly as it always did.
 */
function dockBottomInset(display, dock) {
  if (!display || !display.bounds || dock === undefined) return null;
  const b = display.bounds;
  const bottom = b.y + b.height;
  const waBottom = display.workArea ? display.workArea.y + display.workArea.height : bottom;
  if (dock === null) return 0;
  if (dock.w <= dock.h) return null;                          // left/right Dock
  const overlapsX = dock.x < b.x + b.width && dock.x + dock.w > b.x;
  const shown = overlapsX && dock.y < bottom - 4 && dock.y + dock.h > bottom - 40;
  if (!shown) return 0;
  return Math.max(bottom - waBottom, Math.round(bottom - dock.y) + DOCK_GAP);
}

let _child = null;
let _dock;                    // undefined = unknown, null = no Dock list, else frame
let _listeners = [];
let _restarts = 0;
let _stopped = false;

function _start() {
  if (_child || _stopped || process.platform !== 'darwin') return;
  let buf = '';
  try {
    _child = spawn('osascript', ['-l', 'JavaScript', '-e', SCRIPT], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch { _child = null; return; }
  _child.stderr.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const v = parseDockLine(line);
      if (v === undefined) continue;
      _dock = v;
      for (const fn of _listeners) { try { fn(v); } catch { /* listener's problem */ } }
    }
  });
  _child.on('exit', () => {
    _child = null;
    _dock = undefined;
    for (const fn of _listeners) { try { fn(undefined); } catch { /* */ } }
    if (_stopped || ++_restarts > 5) return;          // a broken probe gives up, it never spins
    setTimeout(_start, 5000);
  });
}

/** Start once the System Events grant is confirmed (never prompts). */
function start() {
  if (process.platform !== 'darwin' || _child) return;
  _stopped = false;
  let auto;
  try { auto = require('./automationPermission'); } catch { return; }
  Promise.resolve(auto.statusMap ? auto.statusMap() : null)
    .then((m) => { if (m && m.systemEvents === 'granted') _start(); })
    .catch(() => {});
}

function stop() {
  _stopped = true;
  if (_child) { try { _child.kill(); } catch { /* */ } _child = null; }
}

/** Latest Dock frame: undefined (unknown), null (no Dock), or { x, y, w, h }. */
function current() { return _dock; }

function onChange(fn) { _listeners.push(fn); return () => { _listeners = _listeners.filter((f) => f !== fn); }; }

module.exports = { start, stop, current, onChange, parseDockLine, dockBottomInset, DOCK_GAP,
  nearEdge, dockShouldLook, SCRIPT, FAST_MS, IDLE_MS, EDGE_PX, MOVING_MS };
