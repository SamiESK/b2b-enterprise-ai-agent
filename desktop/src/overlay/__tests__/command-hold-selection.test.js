// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'module';
import Module from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── HOLDING RIGHT ⌘ FOR COMMAND KEEPS THE TAKE (lib/shortcuts.js) ───────────
//
// 2026-11-05, from the user: "when I have my hotkey for command mode as right
// command ... When I hold to push to talk, it doesn't hold properly. It just
// kills itself ... When I double tap, it works fine, but if I hold right
// command, it opens the pill and then drops it back down."
//
// A command take reads the text selected in the app in front once the mic is
// open (getSelectedText): on a Mac a System Events "keystroke c using command
// down", on Windows Ctrl+C through SendInput. The key hook sees that copy like
// any key, and to a solo key held down any other key means "this was a
// shortcut" (Right ⌘ and C), so the young take was dropped. Dictation reads no
// selection, and a double-tap's key is up by then: only the hold died.
//
// The real registration, key dispatch, gesture and solo-key watcher; a fake
// electron, key hook and pill. The selection read sends its copy through the
// key hook as uiohook reports it.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);

const REAL = { Z: 44, C: 46, V: 47, X: 45, Space: 57, Enter: 28, NumpadEnter: 3612, Escape: 1,
  Alt: 56, AltRight: 3640, Ctrl: 29, CtrlRight: 3613, Shift: 42, ShiftRight: 54, Meta: 3675, MetaRight: 3676 };
let synthetic = 20000;
const UiohookKey = new Proxy({}, { get: (t, k) => (typeof k !== 'string' ? undefined : (k in REAL ? REAL[k] : (t[k] ??= ++synthetic))) });

const accel = new Map();
const hooks = {};
const sent = [];
let state;
let sc;
let micFirst;
let origLoad;
const FRESH = ['lib/shortcuts.js', 'lib/appState.js', 'lib/voiceGesture.js', 'lib/soloKey.js', 'lib/pressGate.js', 'lib/micFirst.js'];

const fnKey = { available: () => true, want() {}, onChange: () => () => {} };

const flags = {};
const ev = (keycode) => ({ keycode, button: 0, ctrlKey: !!flags.ctrlKey, altKey: !!flags.altKey, shiftKey: !!flags.shiftKey, metaKey: !!flags.metaKey });
const keydown = (code, flag) => { if (flag) flags[flag] = true; for (const fn of hooks.keydown || []) fn(ev(code)); };
const keyup = (code, flag) => { if (flag) flags[flag] = false; for (const fn of hooks.keyup || []) fn(ev(code)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const channels = () => sent.map(([c]) => c);

// What the selection read does to the key hook, and when.
let copyKeys = 'mac';   // 'mac' | 'win' | 'none'
let selectionReads = 0;
async function getSelectedText() {
  selectionReads++;
  await sleep(120);   // osascript / SendInput on its way
  if (copyKeys === 'mac') {
    // System Events: "keystroke c using command down" (the left ⌘, then C)
    keydown(REAL.Meta, 'metaKey'); keydown(REAL.C); keyup(REAL.C); keyup(REAL.Meta, 'metaKey');
  } else if (copyKeys === 'win') {
    keydown(REAL.Ctrl, 'ctrlKey'); keydown(REAL.C); keyup(REAL.C); keyup(REAL.Ctrl, 'ctrlKey');
  }
  await sleep(60);    // the app writes the clipboard
  return 'the selected words';
}

beforeAll(() => {
  const fakeWin = {
    isDestroyed: () => false, isVisible: () => true,
    webContents: { send: (ch, d) => {
      sent.push([ch, d]);
      if (ch === 'pill-start-recording') {
        state.pillListening = true;
        // the pill's mic opens and it says so (pill-mic-live), as in the app
        setTimeout(() => micFirst.opened(true), 15);
      }
      if (ch === 'pill-tap-alone' || ch === 'ptt-stop' || ch === 'hands-free-stop') state.pillListening = false;
    } },
  };
  const mocks = {
    electron: {
      globalShortcut: { register: (a, cb) => { accel.set(a, cb); return true; }, unregisterAll: () => accel.clear(), unregister: (a) => accel.delete(a), isRegistered: (a) => accel.has(a) },
      app: { isPackaged: false }, systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => 'granted' },
      ipcMain: { on() {}, emit() {} }, screen: {}, nativeImage: {}, BrowserWindow: function () {},
    },
    'uiohook-napi': { uIOhook: { on: (e, fn) => { (hooks[e] = hooks[e] || []).push(fn); }, start() {}, stop() {} }, UiohookKey },
  };
  const libMocks = {
    './windowManager': { togglePill() {}, expandStrip() {} },
    '../ipc/pill': { getFocusedAppName: () => 'Notes', pauseMedia() {}, captureFieldContext() {}, notify() {} },
    './permissionGuard': { guard: () => true, status: () => 'granted' },
    './focusTracker': { captureLastFocusedApp() {} },
    './pasteOrigin': { recordOriginTab() {} },
    './dictationState': { setDictationRecording() {} },
    './fnKey': fnKey,
  };
  origLoad = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (mocks[req]) return mocks[req];
    if (libMocks[req] && parent && parent.filename && parent.filename.startsWith(path.join(DESK, 'lib'))) return libMocks[req];
    return origLoad.call(this, req, parent, ...rest);
  };
  for (const f of FRESH) delete require_.cache[path.join(DESK, f)];
  state = require_(path.join(DESK, 'lib', 'appState.js'));
  state.miniStripWindow = fakeWin;
  state.isOnboarding = () => false;
  state.pillViewMode = 'collapsed';
  sc = require_(path.join(DESK, 'lib', 'shortcuts.js'));
  micFirst = require_(path.join(DESK, 'lib', 'micFirst.js')).micFirst;
  const store = {
    data: { shortcut: 'RightCommand', dictationShortcut: 'Fn', stripSettings: {} },
    get(k, d) { return k in this.data ? this.data[k] : d; }, set(k, v) { this.data[k] = v; },
  };
  sc.registerShortcut(store, { getSelectedText, captureScreenContextFromActiveWindow: async () => '' });
});

afterAll(() => {
  Module._load = origLoad;
  for (const f of FRESH) delete require_.cache[path.join(DESK, f)];
});

beforeEach(async () => {
  for (const [c, d] of sent) if (c === 'pill-start-recording') sc.voiceTakeEnded(d.takeId);
  state.pillListening = false;
  sent.length = 0;
  selectionReads = 0;
  copyKeys = 'mac';
  await sleep(450);
});

/** Right ⌘ held for `ms`, alone. */
async function holdRightCommand(ms) {
  keydown(REAL.MetaRight, 'metaKey');
  await sleep(ms);
  keyup(REAL.MetaRight, 'metaKey');
  await sleep(60);
}

describe('Right ⌘ held for Command, while the selection read copies (the report)', () => {
  it('Mac: the take listens until the key comes up, then push to talk ends', async () => {
    await holdRightCommand(1200);
    expect(selectionReads, 'the selection was read during the hold').toBe(1);
    expect(sent.find(([c]) => c === 'pill-start-recording')?.[1]?.mode).toBe('command');
    expect(channels(), 'never dropped as a shortcut').not.toContain('pill-tap-alone');
    expect(channels().at(-1)).toBe('ptt-stop');
  });

  it('Windows: the same with the selection read\'s Ctrl+C', async () => {
    copyKeys = 'win';
    await holdRightCommand(1200);
    expect(channels()).not.toContain('pill-tap-alone');
    expect(channels().at(-1)).toBe('ptt-stop');
  });

  it('control: with no copy keystroke the hold has always worked', async () => {
    copyKeys = 'none';
    await holdRightCommand(1200);
    expect(channels()).not.toContain('pill-tap-alone');
    expect(channels().at(-1)).toBe('ptt-stop');
  });
});

describe('a real shortcut made with Right ⌘ is still a shortcut', () => {
  it('Right ⌘ held, then Z (⌘Z): the young take is dropped', async () => {
    copyKeys = 'none';
    keydown(REAL.MetaRight, 'metaKey');
    await sleep(230);              // past HOLD_MS: the take has started
    keydown(REAL.Z); keyup(REAL.Z);
    await sleep(100);
    keyup(REAL.MetaRight, 'metaKey');
    await sleep(60);
    expect(channels()).toContain('pill-tap-alone');
  });

  it('even while the selection read is in flight: only its own keys are not the user\'s', async () => {
    keydown(REAL.MetaRight, 'metaKey');
    await sleep(230);              // the take started, its selection read is under way
    keydown(REAL.Z); keyup(REAL.Z);
    await sleep(300);
    keyup(REAL.MetaRight, 'metaKey');
    await sleep(60);
    expect(channels()).toContain('pill-tap-alone');
  });
});
