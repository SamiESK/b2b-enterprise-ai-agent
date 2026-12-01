'use strict';

/**
 * nativeMac.js — who is on the call, and who is speaking, on macOS, through
 * the Accessibility API: Zoom, Teams (new and classic), Slack huddles, and a
 * browser showing a Google Meet call (Chrome, Edge, Brave, Arc, Chromium,
 * Vivaldi, Opera, Safari). Parameterised by a TARGET from targets.js (process
 * names, the in-call title, the call's page address, the markers key); the
 * walk is the same for all of them.
 *
 * This module finds the target process (pgrep -x over the target's process
 * names, the way ipc/meeting.js's auto-stop watcher finds Zoom), asks
 * Chromium to join the accessibility tree (AXManualAccessibility), and asks the
 * walker thread for a reading (axHost.js → axCore.js, which reads AXRole /
 * AXTitle / AXDescription / AXValue and — the part that matters for the
 * active-speaker marker — AXDOMClassList, the attribute through which
 * Chromium- and WebKit-hosted content exposes an element's HTML classes). The
 * walk and its crash fuse live in axCore.js; it runs on its own thread so a
 * walk never holds the main process's thread.
 *
 * ── GOOGLE MEET IS READ LIKE AN APP, NOT BY A PAGE SCRIPT ──────────────────
 * Meet on the Mac used to be read by a script run inside the tab through the
 * browser's AppleScript (the retired meetMac.js): Automation for the browser,
 * plus the browser's own "Allow JavaScript from Apple Events", which almost
 * nobody has on — and a tester who had it on still got no names. The page is
 * in the Accessibility tree like any app's window (Chromium's once asked,
 * WebKit's always), with the same names and the same HTML classes the Windows
 * reader sees through UI Automation. So Meet needs only the permission
 * QuickMind already has, in every browser alike.
 *
 * A browser is several processes' worth of choice: every one of the target's
 * browsers that is running is looked at, the one that showed the call last
 * time first, and the call is the window whose title carries the meeting code
 * or whose page is at the call's address (axCore.js _pickRoot) — never just
 * the browser's front window.
 *
 * ── WHAT IT CAN SEE, IN ONE LINE ────────────────────────────────────────────
 * status() says what the last reading found: reading the call (where, how
 * much), or looking — and why not: no Accessibility, the app or browser not
 * running, no call window, or (browsers) the call in a tab behind another one,
 * which a browser does not expose. The meeting page shows it (speakerPoller.js
 * → ipc/meeting.js), so "no names" is never a mystery again.
 *
 * Accessibility permission is required (QuickMind already asks — see
 * lib/permissionGuard.js). Without it every poll returns null and the status
 * says so: the feature is visibly absent, never broken.
 */

const { execFile } = require('child_process');
const parse = require('./parse');
const { markersFor } = require('./targets');

const PID_RECHECK_MS = 3000;

// The most telling reason wins when several processes were looked at.
const WHY_RANK = { 'tab-hidden': 4, 'no-call': 3, 'no-window': 2, unreadable: 1 };

/** Does macOS let QuickMind use Accessibility? (Electron's own check; no FFI here.) */
function _electronTrusted() {
  try { return !!require('electron').systemPreferences.isTrustedAccessibilityClient(false); }
  catch { return false; }
}

/** pids of the exact process name, via `pgrep -x` (helpers have other names). */
function _pgrepExact(name, exec = execFile) {
  return new Promise((resolve) => {
    try {
      exec('pgrep', ['-x', name], { timeout: 1500 }, (err, out) => {
        if (err) return resolve([]);
        const pids = String(out || '').split(/\s+/).map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 0);
        resolve(pids);
      });
    } catch { resolve([]); }
  });
}

/**
 * Every live process among `names`, in ONE `pgrep -l -x` (a browser target has
 * eight names; a pgrep each every few seconds for a whole meeting is waste).
 * The names are fixed strings from targets.js or the markers; regex characters
 * in them are escaped. [{ pid, name }] in `names` order.
 */
function _pgrepNames(names, exec = execFile) {
  const list = (names || []).filter((n) => typeof n === 'string' && n);
  if (!list.length) return Promise.resolve([]);
  const pattern = list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new Promise((resolve) => {
    try {
      exec('pgrep', ['-l', '-x', pattern], { timeout: 1500 }, (err, out) => {
        if (err) return resolve([]);
        const found = [];
        for (const line of String(out || '').split('\n')) {
          const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
          if (!m) continue;
          const pid = parseInt(m[1], 10);
          if (Number.isInteger(pid) && pid > 0 && list.includes(m[2])) found.push({ pid, name: m[2] });
        }
        found.sort((a, b) => list.indexOf(a.name) - list.indexOf(b.name));
        resolve(found);
      });
    } catch { resolve([]); }
  });
}

/**
 * Chromium-hosted content joins the AX tree only after a client asks for it,
 * by setting the app-level AXManualAccessibility attribute — the exact switch
 * lib/macCapture.js flips for Chrome, done the same way (JXA ObjC bridge, in a
 * separate process, so a wrong call is an exit code and not a crash here).
 * Harmless on a native window and in Safari. `pid` is validated as an integer
 * before it is interpolated. Best effort; resolves true when the script
 * reported OK.
 */
function _enableManualAccessibility(pid, exec = execFile) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  const script = `
function run() {
  ObjC.import('Cocoa');
  ObjC.import('ApplicationServices');
  try {
    const axApp = $.AXUIElementCreateApplication(${pid});
    const TRUE = ($.kCFBooleanTrue !== undefined) ? $.kCFBooleanTrue : $(true);
    $.AXUIElementSetAttributeValue(axApp, 'AXManualAccessibility', TRUE);
    return 'OK';
  } catch (e) { return 'QMERR:' + e; }
}`;
  return new Promise((resolve) => {
    try {
      exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 4000, maxBuffer: 1 << 20 }, (err, out) => {
        const ok = !err && String(out || '').trim() === 'OK';
        console.log(`[mac-ax-speakers] AXManualAccessibility for pid ${pid}: ${err ? 'exec-err ' + err.message : String(out || '').trim()}`);
        resolve(ok);
      });
    } catch { resolve(false); }
  });
}

/**
 * The exact process names to look for: the markers' `processNames` (array) or
 * `processName` (string) override, else the target's list. Pure.
 */
function processNamesFor(target, cfg = {}) {
  if (Array.isArray(cfg.processNames)) {
    const list = cfg.processNames.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
    if (list.length) return list;
  }
  if (typeof cfg.processName === 'string' && cfg.processName.trim()) return [cfg.processName.trim()];
  return Array.isArray(target && target.processNames) ? [...target.processNames] : [];
}

/** Did the walker find the call? (A test's probe may answer the older { nodes } shape.) */
function _found(res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.found === 'boolean') return res.found;
  return Array.isArray(res.nodes) || !!res.sample;
}

/**
 * @param {object} target   an entry of targets.js TARGETS (driver 'nativeMac')
 * @param {object} markers  the loaded markers tree (markers[target.markersKey].mac is used)
 * @param {{exec?: Function, probe?: Function, trusted?: Function, now?: Function}} [deps]
 *        test seams: pgrep/osascript runner, the AX probe, the permission check, the clock.
 *        probe(pid, cfg, opts) keeps its three-argument shape (a Promise or a value);
 *        the target is bound here.
 */
function createNativeMacDriver(target, markers, deps = {}) {
  if (!target || target.driver !== 'nativeMac') throw new Error('nativeMac: not a macOS AX target');
  const source = target.source;
  // Own copy: setSpeakingClasses edits it mid-meeting without touching the
  // shared markers tree.
  const cfg = { ...markersFor(target, markers) };
  const exec = deps.exec || execFile;
  // The walk runs on the walker thread; `source` is the target's TARGETS key
  // (its predicates are functions, which do not cross to a thread).
  const probe = deps.probe || ((pid, c, opts) => require('./axHost').appHost().probe(pid, c, opts, source));
  const trusted = deps.trusted || _electronTrusted;
  const now = deps.now || Date.now;
  const processNames = processNamesFor(target, cfg);
  const browser = !!target.browser;

  let live = [];            // [{ pid, name }] — the target's processes now running
  let checkedAt = -Infinity;
  let current = null;       // the process the call was last read from
  const manualAxDone = new Set();
  let closed = false;
  let status = { state: 'looking', why: 'starting', app: target.app };

  const setStatus = (s) => { status = { app: target.app, ...s, at: now() }; };

  async function resolveLive(force = false) {
    const t = now();
    if (!force && t - checkedAt < PID_RECHECK_MS) return live;   // do not pgrep on every tick
    checkedAt = t;
    if (browser) {
      live = await _pgrepNames(processNames, exec);
    } else {
      // First name with a live process wins (new Teams before classic, say).
      let found = null;
      for (const name of processNames) {
        const pids = await _pgrepExact(name, exec);
        if (pids.length) { found = { pid: pids[0], name }; break; }
      }
      live = found ? [found] : [];
    }
    for (const pid of [...manualAxDone]) if (!live.some((p) => p.pid === pid)) manualAxDone.delete(pid);
    if (current && !live.some((p) => p.pid === current.pid)) current = null;
    return live;
  }

  async function manualAx(pid) {
    if (cfg.enableManualAccessibility === false || manualAxDone.has(pid)) return false;
    manualAxDone.add(pid);
    await _enableManualAccessibility(pid, exec);
    return true;
  }

  async function read(opts) {
    if (closed) return null;
    // UNTRUSTED ⇒ null: without the Accessibility grant no app's tree is
    // readable. Same gate as macSelection.readSelection, same answer.
    if (!trusted()) { setStatus({ state: 'blocked', why: 'accessibility' }); return null; }
    const procs = await resolveLive();
    if (!procs.length) { setStatus({ state: 'looking', why: 'not-running' }); return null; }
    const order = current ? [current, ...procs.filter((p) => p.pid !== current.pid)] : procs;
    let miss = null;
    for (const p of order) {
      // An app's call window is Chromium all through: ask before the first read.
      // A browser is asked only once it shows the call (its window titles are
      // native and readable without it) — turning a browser's accessibility on
      // costs it work on every page, and the call may be in another browser.
      if (!browser) await manualAx(p.pid);
      let res = await probe(p.pid, cfg, opts);
      if (browser && res && ((_found(res) && res.kind === 'window') || res.why === 'tab-hidden') && await manualAx(p.pid)) {
        res = await probe(p.pid, cfg, opts);   // the page may have joined already
      }
      if (_found(res)) {
        current = p;
        const nodes = Number.isInteger(res.nodeCount) ? res.nodeCount : (Array.isArray(res.nodes) ? res.nodes.length : 0);
        setStatus({ state: 'reading', where: p.name, kind: res.kind || 'window', title: res.title || '', nodes, partial: !!res.partial, ms: Number(res.ms) || 0 });
        return { pid: p.pid, name: p.name, ...res };
      }
      // Nothing answered for this process: it may have gone; look it up again next tick.
      if (!res) checkedAt = -Infinity;
      const why = res ? (res.why || 'no-window') : 'unreadable';
      if (!miss || (WHY_RANK[why] || 0) > (WHY_RANK[miss.why] || 0)) miss = { why, where: p.name, ...(res && res.tab ? { tab: res.tab } : {}) };
    }
    setStatus({ state: 'looking', ...miss });
    return null;
  }

  return {
    source,
    target,
    // A browser page is a longer walk than an app window (markers budgetMs),
    // and the first poll may also wait on pgrep and the accessibility switch.
    // Both layers honour this (index.js wrap, speakerPoller.js), or every
    // browser poll would be abandoned at the generic 1.5 s.
    ...(browser ? { pollTimeoutMs: (Number(cfg.budgetMs) || 700) + 2500 } : {}),

    async poll() {
      const res = await read({ full: false, sample: true });
      if (!res) return null;
      return res.sample || parse.sampleFromAxNodes(res.nodes, cfg);
    },

    async dump() {
      const res = await read({ full: true, sample: true });
      if (!res) return null;
      return {
        source,
        app: target.app,
        pid: res.pid,
        process: res.name,
        processNames,
        partial: !!res.partial,
        kind: res.kind || 'window',
        title: res.title || '',
        markers: cfg,
        nodes: res.nodes,
        sample: res.sample || parse.sampleFromAxNodes(res.nodes, cfg),
      };
    },

    async close() { closed = true; },

    /** The discovered speaking class takes effect on the next poll (the walk
     *  reads cfg every time). */
    setSpeakingClasses(list) {
      cfg.speakingClasses = parse.classTokens(Array.isArray(list) ? list : []);
      return true;
    },

    /** What the last reading found — see "WHAT IT CAN SEE" above. */
    status() { return { ...status }; },

    _state() { return { pid: current ? current.pid : (live[0] ? live[0].pid : null), live: live.map((p) => ({ ...p })), manualAxDone: [...manualAxDone], speakingClasses: cfg.speakingClasses }; },
  };
}

/** Is the AX path usable at all? Cheap; used to decide whether to try. */
function isAvailable() {
  return process.platform === 'darwin' && _electronTrusted();
}

/**
 * Hand the last session's clean/dirty verdict to the walk's crash fuse
 * (axCore.js) — the same outcome macSelection.noteLaunchOutcome consumes
 * (main.js). A clean previous session clears the marker (the walk plainly did
 * not crash); a dirty one keeps it.
 */
function noteLaunchOutcome(outcome) {
  try {
    const core = require('./axCore');
    core.configure(require('./axHost').electronCoreConfig());
    core.noteLaunchOutcome(outcome);
  } catch {}
}

module.exports = {
  createNativeMacDriver,
  processNamesFor,
  isAvailable,
  noteLaunchOutcome,
  _internal: { _pgrepExact, _pgrepNames, _enableManualAccessibility, _found, WHY_RANK },
};
