import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

// "When I have QuickMind open, it slows my machine down. Framerate and all
// that." (the owner, 2026-11-05). On their Mac: 24 AppleScript launches in 10
// seconds, QuickMind's own processes too quiet to show in `top`, and the Dock
// watcher's script running nonstop; stopping the watcher alone felt smoother.
// What ran all the time:
//   · the front-app check launched an AppleScript every 1.1 s, and every read
//     sent the whole app list, every icon in it, to three listeners;
//   · with a browser in front, each read also launched a second AppleScript
//     400 ms later for the tab's address, to fetch the favicon again;
//   · the Dock watcher asked System Events where the Dock is every 0.3 s.
// This runs the real front-app module (lib/focusTracker.js) on a simulated
// clock, with the Mac stood in for, and counts each of those; and the Dock
// watcher's rule (lib/macDockProbe.js), which its script runs as written.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require_ = createRequire(import.meta.url);
const lib = (f) => path.join(D, 'lib', f);

// ── The Mac, stood in for ───────────────────────────────────────────────────
let execCalls, sends, tabUrlCalls, hook, front, frontPid, slowPidCall, trackerFails, warns;
const TERMINAL = { name: 'Terminal', path: '/System/Applications/Utilities/Terminal.app', title: 'sami — zsh' };
const CHROME = { name: 'Google Chrome', path: '/Applications/Google Chrome.app', title: 'Inbox (3) - Gmail - Google Chrome' };

const fakeElectron = {
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getAllDisplays: () => [] },
  app: { getPath: () => path.join(os.tmpdir(), 'qm-bg-load-test'), isPackaged: false, on() {}, getVersion: () => '0' },
  net: {},
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  powerMonitor: { on() {}, getSystemIdleTime: () => 0 },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromBuffer: () => ({ isEmpty: () => true }) },
};
const fakeChildProcess = {
  exec(cmd, opts, cb) {
    const done = typeof opts === 'function' ? opts : cb;
    execCalls.push(String(cmd));
    if (/qm_tracker_/.test(cmd) && trackerFails) setTimeout(() => done(new Error('Command failed: timed out'), ''), 2500);
    else if (/qm_tracker_/.test(cmd)) setTimeout(() => done(null, `${front.name}\t${front.path}\t${front.title}\n`), 80);
    else setTimeout(() => done && done(new Error('not on this machine'), ''), 0);
    return { kill() {} };
  },
  execFile(_f, _a, opts, cb) { const done = typeof opts === 'function' ? opts : cb; setTimeout(() => done && done(new Error('no'), ''), 0); return { kill() {} }; },
  spawn() { return { on() {}, stdout: { on() {} }, stderr: { on() {} }, kill() {} }; },
  execSync() { return ''; },
  spawnSync() { return { status: 1, stdout: '' }; },
};
const fakeSelection = {
  frontmostPid: () => { if (slowPidCall) vi.setSystemTime(Date.now() + 200); return frontPid; },
  frontmostAppName: () => null,
};
const fakeCapture = new Proxy({}, {
  get: (_t, k) => {
    if (k === 'AS_FOCUSED_WINDOW') return '';
    if (k === 'getBrowserTabUrlMac') return async () => { tabUrlCalls++; return null; };
    if (k === 'then') return undefined;
    return async () => null;
  },
});

const realLoad = Module._load;
Module._load = function (req) {
  if (req === 'electron') return fakeElectron;
  if (req === 'child_process') return fakeChildProcess;
  if (req === 'uiohook-napi') return { uIOhook: hook };
  if (/(^|\/)macSelection(\.js)?$/.test(req)) return fakeSelection;
  if (/(^|\/)macCapture(\.js)?$/.test(req)) return fakeCapture;
  return realLoad.apply(this, arguments);
};
afterAll(() => { Module._load = realLoad; });

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
let FT, state;
function loadTracker() {
  for (const f of ['focusTracker.js', 'appState.js', 'frontAppSchedule.js', 'idleGate.js']) delete require_.cache[lib(f)];
  FT = require_(lib('focusTracker.js'));
  state = require_(lib('appState.js'));
  state.miniStripWindow = { isDestroyed: () => false, webContents: { send: (ch) => sends.push(ch) } };
  // Open but not focused (the check pauses while the main window has focus).
  state.mainWindow = { isDestroyed: () => false, webContents: { send() {} } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  execCalls = []; sends = []; tabUrlCalls = 0; front = TERMINAL; frontPid = 501; slowPidCall = false;
  trackerFails = false; warns = [];
  const listeners = {};
  hook = { on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }, emit: (ev, e) => (listeners[ev] || []).forEach((fn) => fn(e || {})) };
  const log = console.log; const warn = console.warn;
  console.log = () => {}; console.warn = () => {};
  try { loadTracker(); } finally { console.log = log; console.warn = warn; }
});
afterEach(() => {
  try { FT.stopAppTracking(); } catch { /* not started */ }
  Object.defineProperty(process, 'platform', realPlatform);
  vi.useRealTimers();
});

const reads = () => execCalls.filter((c) => /qm_tracker_/.test(c)).length;
const listSends = () => sends.filter((c) => c === 'strip-app-context').length;
async function run(ms) {
  const log = console.log; const warn = console.warn;
  console.log = () => {}; console.warn = (...a) => { warns.push(a.join(' ')); };
  try { await vi.advanceTimersByTimeAsync(ms); } finally { console.log = log; console.warn = warn; }
}

// ── The front-app check ─────────────────────────────────────────────────────

describe('the front-app check, with one app in front for 10 seconds', () => {
  it('launches its AppleScript 3 times, not 9 (once, then every 4 s)', async () => {
    FT.startAppTracking();
    await run(10_000);
    expect(reads()).toBe(3);
  });

  it('sends the app list to the windows once, not on every read', async () => {
    FT.startAppTracking();
    await run(10_000);
    expect(listSends()).toBe(1);
  });
});

describe('with a browser on the same tab for 10 seconds', () => {
  it('asks the browser for the tab\'s address once, not after every read', async () => {
    front = CHROME;
    FT.startAppTracking();
    await run(10_000);
    expect(reads()).toBe(3);
    expect(tabUrlCalls).toBe(1);
    expect(listSends()).toBe(1);
  });

  it('a click that changes the tab is read within half a second, and its favicon asked for once', async () => {
    front = CHROME;
    FT.startAppTracking();
    await run(10_000);
    const before = reads();
    front = { ...CHROME, title: 'Pull requests - GitHub - Google Chrome' };
    hook.emit('mousedown');
    await run(500);
    expect(reads()).toBe(before + 1);
    await run(1000);
    expect(state.recentApps[0].tabTitle).toBe('Pull requests - GitHub');
    expect(tabUrlCalls).toBe(2);
    expect(listSends()).toBe(2);
  });

  it('typing alone is no reason to read; a shortcut is', async () => {
    FT.startAppTracking();
    await run(1000);
    const before = reads();
    hook.emit('keydown', { keycode: 30 });
    await run(1500);
    expect(reads()).toBe(before);
    hook.emit('keydown', { keycode: 2, metaKey: true });
    await run(500);
    expect(reads()).toBe(before + 1);
  });
});

describe('switching apps', () => {
  it('is read at the next half-second tick', async () => {
    FT.startAppTracking();
    await run(2000);
    const before = reads();
    frontPid = 777; front = CHROME;
    await run(500);
    expect(reads()).toBe(before + 1);
    await run(500);
    expect(state.recentApps[0].name).toBe('Google Chrome');
  });
});

describe('when the in-process check cannot answer', () => {
  it('reads on a steady rhythm, never closer than 1.1 s', async () => {
    frontPid = null;
    FT.startAppTracking();
    await run(10_000);
    // The first half-second tick 1.1 s after the last read: every 1.5 s,
    // 0.5 s in and 9.5 s in the last (the old check made 9).
    expect(reads()).toBe(7);
  });

  it('a slow in-process check is given up for the run', async () => {
    slowPidCall = true;
    FT.startAppTracking();
    await run(600);
    slowPidCall = false;
    const calls = vi.spyOn(fakeSelection, 'frontmostPid');
    await run(5000);
    expect(calls).not.toHaveBeenCalled();
    calls.mockRestore();
  });
});

describe('a stall is still said', () => {
  // Reads are seconds apart now, so a read that hangs times out (2.5 s)
  // before the next one is due and no tick ever finds it still running.
  it('reads that keep failing say "stalled" once, then why each time', async () => {
    trackerFails = true;
    FT.startAppTracking();
    await run(30_000);
    expect(warns.filter((w) => /app tracking is stalled/.test(w))).toHaveLength(1);
    expect(warns.filter((w) => /frontmost read failed: Command failed: timed out/.test(w)).length).toBeGreaterThan(0);
  });

  it('a read that works again forgets the stall, so the next one is said too', async () => {
    trackerFails = true;
    FT.startAppTracking();
    await run(30_000);
    trackerFails = false;
    await run(5000);
    trackerFails = true;
    warns = [];
    await run(12_000);   // three failures: not a stall yet
    expect(warns.filter((w) => /app tracking is stalled/.test(w))).toHaveLength(0);
    await run(13_000);
    expect(warns.filter((w) => /app tracking is stalled/.test(w))).toHaveLength(1);
  });
});

describe('the read itself is the same one', () => {
  it('one at a time, the same script and timeout as before', async () => {
    const src = require_('node:fs').readFileSync(lib('focusTracker.js'), 'utf8');
    expect(src).toMatch(/exec\(\s*`osascript "\$\{state\._macTrackerScriptPath\}"`,\s*\{ timeout: 2500 \}/);
    expect(src).toMatch(/if \(!_macSchedule\.due\(now, _frontPid\(\)\)\) return;/);
  });
});

// ── The schedule on its own ─────────────────────────────────────────────────

describe('lib/frontAppSchedule.js', () => {
  const { createFrontAppSchedule } = require_(lib('frontAppSchedule.js'));
  const tickThrough = (s, ms, pidAt) => {
    const at = [];
    for (let t = 500; t <= ms; t += 500) if (s.due(t, pidAt(t))) { s.started(t); at.push(t); }
    return at;
  };

  it('one app: a read at once, then every 4 s', () => {
    expect(tickThrough(createFrontAppSchedule(), 10_000, () => 1)).toEqual([500, 4500, 8500]);
  });

  it('another app: read at once, but never within 1.1 s of the last read', () => {
    // A switch at 1.0 s, 0.5 s after a read, waits for the first tick 1.1 s on.
    expect(tickThrough(createFrontAppSchedule(), 3000, (t) => (t < 1000 ? 1 : 2))).toEqual([500, 2000]);
    expect(tickThrough(createFrontAppSchedule(), 3000, (t) => (t < 2500 ? 1 : 2))).toEqual([500, 2500]);
  });

  it('a hint is read 350 ms after it, at the first tick past that', () => {
    const s = createFrontAppSchedule();
    expect(s.due(500, 1)).toBe(true); s.started(500);
    s.hint(2000);
    expect(s.due(2000, 1)).toBe(false);
    expect(s.due(2500, 1)).toBe(true);
  });
});

// ── The Dock watcher ────────────────────────────────────────────────────────

describe('the Dock watcher asks System Events often only while the Dock can move', () => {
  const P = require_(lib('macDockProbe.js'));
  const o = { fastMs: P.FAST_MS, idleMs: P.IDLE_MS, edgePx: P.EDGE_PX, movingMs: P.MOVING_MS };
  const screens = [{ x: 0, y: 0, w: 1512, h: 982 }];
  const middle = { x: 756, y: 500 };
  const bottom = { x: 756, y: 3 };
  // The script's loop: wake every 0.3 s, ask when the rule says so.
  function looks(mouseAt, ms, changeAt = [], rule = P.dockShouldLook) {
    const at = [];
    let lastLook = -Infinity, lastChange = -Infinity;
    for (let t = 0; t <= ms; t += 300) {
      if (rule(mouseAt(t), screens, t, lastLook, lastChange, o)) {
        lastLook = t; at.push(t);
        if (changeAt.includes(t)) lastChange = t;
      }
    }
    return at;
  }
  const before = () => true;   // the old script: every wake-up

  it('a minute with the cursor in the middle: 29 looks, where it used to make 201', () => {
    expect(looks(() => middle, 60_000, [], before)).toHaveLength(201);
    expect(looks(() => middle, 60_000)).toHaveLength(29);
  });

  it('at the bottom edge, where an auto-hidden Dock shows: the old pace', () => {
    expect(looks(() => bottom, 60_000)).toHaveLength(201);
  });

  it('when the Dock just moved: every 0.3 s for 1.5 s, then slow again', () => {
    expect(looks(() => middle, 3000, [0])).toEqual([0, 300, 600, 900, 1200]);
    expect(P.dockShouldLook(middle, screens, 10_000, 9_700, 0, o)).toBe(false);
  });

  it('near the left or right edge counts too (a Dock on the side); off every screen counts as near', () => {
    expect(P.nearEdge({ x: 20, y: 500 }, screens, P.EDGE_PX)).toBe(true);
    expect(P.nearEdge({ x: 1500, y: 500 }, screens, P.EDGE_PX)).toBe(true);
    expect(P.nearEdge(middle, screens, P.EDGE_PX)).toBe(false);
    expect(P.nearEdge({ x: 3000, y: 500 }, screens, P.EDGE_PX)).toBe(true);
  });

  it('if the cursor cannot be read, the old pace', () => {
    expect(P.dockShouldLook(null, screens, 300, 0, -Infinity, o)).toBe(true);
    expect(P.dockShouldLook(middle, null, 300, 0, -Infinity, o)).toBe(true);
  });

  it('the script runs this same rule, reads the cursor without asking any app, and still prints only changes', () => {
    expect(P.SCRIPT).toContain(P.nearEdge.toString());
    expect(P.SCRIPT).toContain(P.dockShouldLook.toString());
    expect(P.SCRIPT).toContain('$.NSEvent.mouseLocation');
    expect(P.SCRIPT).toMatch(/if \(dockShouldLook\(qmMouse\(\), screens, now, lastLookAt, lastChangeAt, o\)\)/);
    expect(P.SCRIPT).toMatch(/if \(out !== last\) \{ console\.log\(out\); last = out; lastChangeAt = now; \}/);
    expect(() => new Function('ObjC', '$', 'Application', 'delay', P.SCRIPT)).not.toThrow();
  });
});
