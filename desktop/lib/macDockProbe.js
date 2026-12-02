'use strict';


const { spawn } = require('child_process');

const POLL_S = 0.3;
const DOCK_GAP = 6;
const FAST_MS = 300;
const IDLE_MS = 2000;
const EDGE_PX = 140;
const MOVING_MS = 1500;

function nearEdge(m, screens, edgePx) {
  for (var i = 0; i < screens.length; i++) {
    var s = screens[i];
    if (m.x >= s.x && m.x < s.x + s.w && m.y >= s.y && m.y < s.y + s.h) {
      return (m.y - s.y) < edgePx || (m.x - s.x) < edgePx || (s.x + s.w - m.x) < edgePx;
    }
  }
  return true;
}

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

function parseDockLine(line) {
  const t = String(line || '').trim();
  if (t === 'none') return null;
  const m = t.match(/^frame (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)$/);
  if (!m) return undefined;
  return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] };
}

function dockBottomInset(display, dock) {
  if (!display || !display.bounds || dock === undefined) return null;
  const b = display.bounds;
  const bottom = b.y + b.height;
  const waBottom = display.workArea ? display.workArea.y + display.workArea.height : bottom;
  if (dock === null) return 0;
  if (dock.w <= dock.h) return null;
  const overlapsX = dock.x < b.x + b.width && dock.x + dock.w > b.x;
  const shown = overlapsX && dock.y < bottom - 4 && dock.y + dock.h > bottom - 40;
  if (!shown) return 0;
  return Math.max(bottom - waBottom, Math.round(bottom - dock.y) + DOCK_GAP);
}

let _child = null;
let _dock;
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
      for (const fn of _listeners) { try { fn(v); } catch { } }
    }
  });
  _child.on('exit', () => {
    _child = null;
    _dock = undefined;
    for (const fn of _listeners) { try { fn(undefined); } catch { } }
    if (_stopped || ++_restarts > 5) return;
    setTimeout(_start, 5000);
  });
}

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
  if (_child) { try { _child.kill(); } catch { } _child = null; }
}

function current() { return _dock; }

function onChange(fn) { _listeners.push(fn); return () => { _listeners = _listeners.filter((f) => f !== fn); }; }

module.exports = { start, stop, current, onChange, parseDockLine, dockBottomInset, DOCK_GAP,
  nearEdge, dockShouldLook, SCRIPT, FAST_MS, IDLE_MS, EDGE_PX, MOVING_MS };
