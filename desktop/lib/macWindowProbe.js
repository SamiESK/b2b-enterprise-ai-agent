'use strict';

/**
 * macWindowProbe.js — where is another app's window, right now?
 *
 * The permission coach has to park itself under the System Settings window so
 * the drag into the permission list is short. Screen coordinates alone are not
 * enough: bottom-centre of the display can be a long diagonal away from a
 * Settings window sitting left of centre ("it's happening at the center of the
 * screen... it needs to be at the bottom of the settings section").
 *
 * ── WHY JXA AND NOT FFI ─────────────────────────────────────────────────────
 * `CGWindowListCopyWindowInfo` is the only API that reports another app's
 * window geometry WITHOUT a TCC grant — which matters enormously here, since
 * this runs during the flow whose entire purpose is that we have no grants
 * yet. (Accessibility and Apple Events both need permission; asking for one
 * permission in order to ask for another is a circle.) Screen Recording gates
 * window *titles* and *contents*, never the owner name and bounds we read.
 *
 * Reaching it from Node means either koffi FFI or the JXA ObjC bridge. This
 * module uses JXA deliberately:
 *
 *   - It runs in a SEPARATE PROCESS. A wrong FFI signature is a segfault in
 *     our main process; a wrong JXA call is a non-zero exit code. Given this
 *     subsystem's history — four consecutive crashes in the permission flow,
 *     each costing a build/install/test cycle — a probe that cannot possibly
 *     take the app down is worth more than the milliseconds FFI would save.
 *   - The repo already shells to `osascript -l JavaScript` (lib/macCapture.js).
 *   - It is entirely optional. Every failure path returns null and the caller
 *     falls back to screen-relative placement.
 *
 * Coordinates come back in CoreGraphics global space — top-left origin on the
 * main display — which is the same space Electron's screen API uses on macOS,
 * so they need no conversion.
 *
 * ── THE LIST, ON macOS 26 ────────────────────────────────────────────────────
 * ObjC.deepUnwrap no longer turns CGWindowListCopyWindowInfo's CFArray into a
 * JavaScript array there: it hands back a bare Ref ([object Ref]) with no
 * length and no filter, measured on the user's Mac (2026-10-25). A loop over
 * `all.length` ran zero times, so every app had "no on-screen window": the
 * screenshot of the app behind QuickMind and the coach's anchor were both
 * silently dead. The rows are now read through a ladder — the plain array
 * where the bridge still gives one, the NSArray face, then the CF C functions
 * item by item — the same ladder lib/macCapture.js needs for AXChildren.
 *
 * ── OWNER NAMES, COMPARED ALIKE ───────────────────────────────────────────────
 * WhatsApp's owner name is "‎WhatsApp": a LEFT-TO-RIGHT MARK before the
 * W, invisible in every log and never typed by anyone, so an exact comparison
 * with "WhatsApp" could never match. Both sides are normalised (Unicode format
 * characters out, NFC, trimmed) by ONE function. The pure part of this file is
 * a string of plain JavaScript spliced into both scripts AND evaluated here,
 * so what the tests run on rows shaped like the real ones is exactly what the
 * probe runs on a Mac.
 */

const { execFile } = require('child_process');

// kCGWindowListOptionOnScreenOnly (1) | kCGWindowListExcludeDesktopElements (16)
const LIST_OPTS = 1 | 16;

// Windows smaller than this are helper/panel chrome, never the app's main
// window — a Settings sheet or tooltip would drag the anchor somewhere silly.
const MIN_AREA = 40000;   // e.g. 200x200

// ── The pure part: one source, two runtimes ──────────────────────────────────
// Plain ES5 (JXA's JavaScriptCore and Node both run it), nothing from ObjC.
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

// ── The bridge part, scripts only ────────────────────────────────────────────
// The list as rows, however this macOS hands it over (see the header).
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

// The FRONTMOST normal window of one app, by window id. The on-screen list is
// ordered front to back, so the first layer-0 window owned by the app is the
// one on top of its others. Only ON-SCREEN windows are listed: a minimised
// window, a hidden app (Cmd-H) or a window on another Space yields nothing —
// exactly the cases where a picture of "that app" cannot be taken honestly.
// With no hit, the answer says how the list was read and who does have a
// normal window up, so a miss can be understood from the log.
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

// The same pure functions for Node and the tests: one rule, one source.
const pure = new Function(`${PURE_JS}; return { norm: norm, pickLargest: pickLargest, pickFront: pickFront, seenOwners: seenOwners };`)();

/** An owner name the way the probe compares it. Pure. */
function normalizeOwner(s) { return pure.norm(s); }

/**
 * Find the largest normal-layer window belonging to any of `ownerNames`.
 *
 * @param {string[]} ownerNames  app names as CGWindow reports them
 * @param {(bounds: {x,y,w,h,owner}|null) => void} cb  null = not found / not available
 */
function findWindow(ownerNames, cb) {
  if (process.platform !== 'darwin') { cb(null); return; }
  const names = Array.isArray(ownerNames) ? ownerNames.filter((n) => typeof n === 'string' && n) : [];
  if (!names.length) { cb(null); return; }
  let done = false;
  const finish = (v) => { if (!done) { done = true; try { cb(v); } catch {} } };
  try {
    // execFile with an argv array — no shell, so the script's quoting and the
    // app names cannot be reinterpreted by anything.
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

/** The front script's stdout as an answer, or null when it is not one. Pure. */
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

/**
 * `ownerName`'s frontmost on-screen normal window: `{ id, pid, how, seen }`,
 * with `id` null when it has none (then `how` says how the list was read and
 * `seen` who does have a normal window up), or null when the probe could not
 * run. Owner-scoped, so it can never pick another app's window that happens to
 * share a title. No TCC grant needed to list; capturing the id needs Screen
 * Recording.
 * @returns {Promise<{ id: number|null, pid: number|null, how: string, seen: string[] }|null>}
 */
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

/**
 * The window id (CGWindowID) of `ownerName`'s frontmost on-screen normal
 * window, or null.
 * @returns {Promise<number|null>}
 */
function frontWindowIdOf(ownerName) {
  return frontWindowOf(ownerName).then((r) => (r && r.id ? r.id : null));
}

/** The names System Settings goes by — renamed in macOS 13. */
const SETTINGS_APP_NAMES = ['System Settings', 'System Preferences'];

module.exports = {
  findWindow, frontWindowOf, frontWindowIdOf, normalizeOwner, parseFrontAnswer, SETTINGS_APP_NAMES,
  _pure: pure, PURE_JS, READ_JS, MIN_AREA,
};
