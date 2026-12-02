'use strict';


const { execFile } = require('child_process');

const LIST_OPTS = 1 | 16;

const MIN_AREA = 40000;

const PURE_JS = `
var FMT = /[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]/g;
function norm(s) {
  var t = String(s === null || s === undefined ? '' : s);
  try { t = t.normalize('NFC'); } catch (e) {}
  return t.replace(FMT, '').trim();
}
function areaOf(w) {
  var b = w && w.kCGWindowBounds;
  return b ? (b.Width || 0) * (b.Height || 0) : 0;
}
// The largest normal-layer window owned by any of names.
function pickLargest(rows, names, minArea) {
  var want = {};
  for (var k = 0; k < names.length; k++) want[norm(names[k])] = 1;
  var best = null;
  for (var i = 0; i < rows.length; i++) {
    var w = rows[i];
    if (!w) continue;
    if (w.kCGWindowLayer !== 0) continue;
    var owner = norm(w.kCGWindowOwnerName);
    if (!want[owner]) continue;
    var b = w.kCGWindowBounds;
    if (!b) continue;
    var area = areaOf(w);
    if (area < minArea) continue;
    if (!best || area > best.area) best = { x: b.X, y: b.Y, w: b.Width, h: b.Height, area: area, owner: owner };
  }
  return best;
}
// The owner's frontmost normal window: the list is front to back, so the first.
function pickFront(rows, owner, minArea) {
  var want = norm(owner);
  if (!want) return null;
  for (var i = 0; i < rows.length; i++) {
    var w = rows[i];
    if (!w) continue;
    if (w.kCGWindowLayer !== 0) continue;
    if (norm(w.kCGWindowOwnerName) !== want) continue;
    if (areaOf(w) < minArea) continue;
    return { id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID };
  }
  return null;
}
// For the log when nothing qualifies: who DOES have a normal window up.
function seenOwners(rows, minArea, max) {
  var out = [], have = {};
  for (var i = 0; i < rows.length && out.length < max; i++) {
    var w = rows[i];
    if (!w || w.kCGWindowLayer !== 0 || areaOf(w) < minArea) continue;
    var o = norm(w.kCGWindowOwnerName);
    if (!o || have[o]) continue;
    have[o] = 1;
    out.push(o);
  }
  return out;
}
`;

const READ_JS = `
function rows(list) {
  if (!list) return { rows: [], how: 'nolist' };
  var a = null;
  try { a = ObjC.deepUnwrap(list); } catch (e) {}
  if (a && typeof a.length === 'number' && typeof a.filter === 'function') return { rows: a, how: 'unwrap' };
  var out = [];
  try {
    var n = list.count;
    if (typeof n === 'number') {
      for (var i = 0; i < n; i++) out.push(ObjC.deepUnwrap(list.objectAtIndex(i)));
      if (out.length) return { rows: out, how: 'nsarray' };
    }
  } catch (e) {}
  out = [];
  try {
    var c = $.CFArrayGetCount(list);
    for (var j = 0; j < c; j++) {
      var it = $.CFArrayGetValueAtIndex(list, j);
      var d = null;
      try { d = ObjC.deepUnwrap(ObjC.castRefToObject(it)); } catch (e1) { try { d = ObjC.deepUnwrap(it); } catch (e2) {} }
      if (d) out.push(d);
    }
    if (out.length) return { rows: out, how: 'cfarray' };
  } catch (e) {}
  return { rows: [], how: 'unreadable' };
}
`;

const SCRIPT = `
ObjC.import('CoreGraphics');
ObjC.import('Foundation');
${PURE_JS}
${READ_JS}
function run(argv) {
  var names = JSON.parse(argv[0]);
  var minArea = parseInt(argv[1], 10);
  var r = rows($.CGWindowListCopyWindowInfo(${LIST_OPTS}, 0));
  return JSON.stringify(pickLargest(r.rows, names, minArea));
}
`;

const FRONT_SCRIPT = `
ObjC.import('CoreGraphics');
ObjC.import('Foundation');
${PURE_JS}
${READ_JS}
function run(argv) {
  var owner = argv[0];
  var minArea = parseInt(argv[1], 10);
  var r = rows($.CGWindowListCopyWindowInfo(${LIST_OPTS}, 0));
  var hit = pickFront(r.rows, owner, minArea);
  return JSON.stringify({ hit: hit, how: r.how, seen: hit ? [] : seenOwners(r.rows, minArea, 12) });
}
`;

const pure = new Function(`${PURE_JS}; return { norm: norm, pickLargest: pickLargest, pickFront: pickFront, seenOwners: seenOwners };`)();

function normalizeOwner(s) { return pure.norm(s); }

function findWindow(ownerNames, cb) {
  if (process.platform !== 'darwin') { cb(null); return; }
  const names = Array.isArray(ownerNames) ? ownerNames.filter((n) => typeof n === 'string' && n) : [];
  if (!names.length) { cb(null); return; }
  let done = false;
  const finish = (v) => { if (!done) { done = true; try { cb(v); } catch {} } };
  try {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', SCRIPT, JSON.stringify(names), String(MIN_AREA)],
      { timeout: 2500, maxBuffer: 1 << 20 },
      (err, stdout) => {
        if (err) { finish(null); return; }
        let parsed = null;
        try { parsed = JSON.parse(String(stdout || '').trim() || 'null'); } catch { parsed = null; }
        if (!parsed || typeof parsed.x !== 'number' || typeof parsed.w !== 'number' || !parsed.w || !parsed.h) {
          finish(null); return;
        }
        finish({ x: parsed.x, y: parsed.y, w: parsed.w, h: parsed.h, owner: parsed.owner });
      },
    );
  } catch { finish(null); }
}

function parseFrontAnswer(stdout) {
  let parsed = null;
  try { parsed = JSON.parse(String(stdout || '').trim() || 'null'); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const hit = parsed.hit && typeof parsed.hit === 'object' ? parsed.hit : null;
  const id = hit && Number.isInteger(hit.id) && hit.id > 0 ? hit.id : null;
  return {
    id,
    pid: id && Number.isInteger(hit.pid) ? hit.pid : null,
    how: String(parsed.how || ''),
    seen: Array.isArray(parsed.seen) ? parsed.seen.map((s) => String(s)) : [],
  };
}

function frontWindowOf(ownerName) {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin' || typeof ownerName !== 'string' || !normalizeOwner(ownerName)) { resolve(null); return; }
    try {
      execFile(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', FRONT_SCRIPT, ownerName, String(MIN_AREA)],
        { timeout: 2500, maxBuffer: 1 << 20 },
        (err, stdout) => {
          if (err) { resolve(null); return; }
          resolve(parseFrontAnswer(stdout));
        },
      );
    } catch { resolve(null); }
  });
}

function frontWindowIdOf(ownerName) {
  return frontWindowOf(ownerName).then((r) => (r && r.id ? r.id : null));
}

const SETTINGS_APP_NAMES = ['System Settings', 'System Preferences'];

module.exports = {
  findWindow, frontWindowOf, frontWindowIdOf, normalizeOwner, parseFrontAnswer, SETTINGS_APP_NAMES,
  _pure: pure, PURE_JS, READ_JS, MIN_AREA,
};
