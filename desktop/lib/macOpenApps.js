'use strict';
const { execFile } = require('child_process');
const probe = require('./macWindowProbe');

const LIST_OPTS = 1 | 16;
const TIMEOUT_MS = 3000;

const PURE_JS = `
${probe.PURE_JS}
// The path the way System Events writes it: a bundle's ends in "/".
function pathOf(a) {
  var p = String(a.path || '');
  if (p) return /\\.app$/.test(p) ? p + '/' : p;
  return String(a.exe || '') || norm(a.name);
}
// apps: [{ name, path, exe, pid, policy }] from NSWorkspace.
// rows: the on-screen window list, front to back.
function listOpen(apps, rows, minArea) {
  var front = {};
  for (var i = 0; i < rows.length; i++) {
    var w = rows[i];
    if (!w || w.kCGWindowLayer !== 0 || areaOf(w) < minArea) continue;
    var key = String(w.kCGWindowOwnerPID);
    if (!front.hasOwnProperty(key)) front[key] = w;
  }
  var out = [];
  for (var j = 0; j < apps.length; j++) {
    var a = apps[j];
    if (!a) continue;
    var name = norm(a.name);
    if (!name) continue;
    if (a.policy === 2) continue;
    var win = front.hasOwnProperty(String(a.pid)) ? front[String(a.pid)] : null;
    if (a.policy !== 0 && !win) continue;
    out.push({ name: name, path: pathOf(a), title: win ? norm(win.kCGWindowName) : '' });
  }
  return out;
}
`;

const SCRIPT = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
ObjC.import('Foundation');
${PURE_JS}
${probe.READ_JS}
function str(v) {
  try { return (v && !v.isNil()) ? String(ObjC.unwrap(v) || '') : ''; } catch (e) { return ''; }
}
function urlPath(u) {
  try { return (u && !u.isNil()) ? str(u.path) : ''; } catch (e) { return ''; }
}
function run(argv) {
  var minArea = parseInt(argv[0], 10);
  var apps = [];
  var running = $.NSWorkspace.sharedWorkspace.runningApplications;
  var n = running.count;
  for (var i = 0; i < n; i++) {
    var a = running.objectAtIndex(i);
    apps.push({
      name: str(a.localizedName),
      path: urlPath(a.bundleURL),
      exe: urlPath(a.executableURL),
      pid: Number(a.processIdentifier),
      policy: Number(a.activationPolicy),
    });
  }
  var r = rows($.CGWindowListCopyWindowInfo(${LIST_OPTS}, 0));
  return JSON.stringify({ how: r.how, running: apps.length, apps: listOpen(apps, r.rows, minArea) });
}
`;

const pure = new Function(`${PURE_JS}; return { listOpen: listOpen, pathOf: pathOf };`)();

function parseAnswer(stdout) {
  let parsed = null;
  try { parsed = JSON.parse(String(stdout || '').trim() || 'null'); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.apps)) return null;
  const apps = parsed.apps
    .filter((a) => a && typeof a.name === 'string' && a.name)
    .map((a) => ({ name: a.name, path: String(a.path || a.name), title: String(a.title || '') }));
  return { how: String(parsed.how || ''), running: Number(parsed.running) || 0, apps };
}

function listOpenAppsMac({ exec = execFile, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') { resolve(null); return; }
    const t0 = Date.now();
    try {
      exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, String(probe.MIN_AREA)], { timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout) => {
        if (err) { resolve(null); return; }
        const parsed = parseAnswer(stdout);
        resolve(parsed ? { ...parsed, ms: Date.now() - t0 } : null);
      });
    } catch { resolve(null); }
  });
}

module.exports = { listOpenAppsMac, parseAnswer, _pure: pure, PURE_JS, SCRIPT };
