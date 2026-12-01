'use strict';
/**
 * macOpenApps.js — the apps open on this Mac, read without asking any of them.
 *
 * "Why does this section take so long to pull all the tabs and open
 * applications after a boot or update?" (2026-10-27, the context picker). The
 * list came from one System Events script that asked EVERY foreground process
 * for its focused window (lib/macCapture.js getOpenAppsMac). Each of those is
 * an accessibility request answered by the app itself, and an app that does
 * not answer holds the whole script: a Catalyst app on macOS 26 (WhatsApp,
 * Messages) stalls System Events on a single call (see macCapture's native
 * walker). The script is killed at 6 s and the answer is NO apps at all, so the
 * picker showed a display and nothing else, and its browser tabs — which wait
 * for this list to know which browsers are open — never started.
 *
 * Here the list comes from NSWorkspace (the running applications, as the Dock
 * knows them) and the on-screen window list (CGWindowListCopyWindowInfo, the
 * same read lib/macWindowProbe.js makes). Neither sends an Apple Event or an
 * accessibility request to any app, so no app can hold it: one osascript, a
 * few hundred milliseconds, whatever is running.
 *
 * ── WHAT IT KEEPS FROM THE OLD LIST ─────────────────────────────────────────
 * The same rows, { appName, exePath, name, title }, and the same path text:
 * System Events gives an app's path as the POSIX path of its bundle, which
 * ends in "/". The picker's ids are built from that string
 * (focusTracker.macRegularId), and so are the ids of the chips the focus
 * tracker makes for the app in front (from System Events, unchanged), so a
 * path without the slash would make every picked app a stranger to its own
 * chip. pathOf() writes it the same way.
 *
 * Which apps: the Dock's apps (activation policy "regular") always; a menu-bar
 * app ("accessory") only when it has a normal window up, since without one
 * there is nothing of it to read or show; background-only processes never.
 * Titles are the front normal window's (the list is front to back; windows
 * under MIN_AREA, like a screen-share bar floating over Chrome, are skipped).
 * macOS gives window titles only with Screen Recording allowed; without it a
 * row is the app's name, as a row without a title always was.
 *
 * The pure part is one string run by the script and by Node, as in
 * macWindowProbe.js, so the tests run exactly the rules the Mac runs.
 */
const { execFile } = require('child_process');
const probe = require('./macWindowProbe');

// kCGWindowListOptionOnScreenOnly (1) | kCGWindowListExcludeDesktopElements (16)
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

/** The script's stdout as { how, running, apps }, or null when it is not one. Pure. */
function parseAnswer(stdout) {
  let parsed = null;
  try { parsed = JSON.parse(String(stdout || '').trim() || 'null'); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.apps)) return null;
  const apps = parsed.apps
    .filter((a) => a && typeof a.name === 'string' && a.name)
    .map((a) => ({ name: a.name, path: String(a.path || a.name), title: String(a.title || '') }));
  return { how: String(parsed.how || ''), running: Number(parsed.running) || 0, apps };
}

/**
 * The open apps, or null when the read could not run (then the caller falls
 * back to System Events). Each: { name, path, title }.
 * @returns {Promise<{ how: string, running: number, apps: {name, path, title}[], ms: number }|null>}
 */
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
