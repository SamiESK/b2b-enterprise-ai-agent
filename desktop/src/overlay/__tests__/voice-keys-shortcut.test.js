// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'module';
import Module from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── A voice key that turned out to be part of a shortcut (lib/shortcuts.js) ──
//
// "the command mode isnt registering only dictation does". Dictation on Right
// Option, Command on ⌥Z pressed with the right Option key. Held alone for
// HOLD_MS a solo key starts a dictation (that is what makes it holdable, lib/
// voiceGesture.js), so when Z arrived a take was running and Command's press
// counted as "stop the other take": Command never started. Driven here through
// the real registration and uiohook dispatch, with a fake electron, key hook
// and pill, in both orders the OS can deliver the Z in (the key hook first, or
// the hotkey first).

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);

// uiohook's real codes for the keys used here; every other name gets a code of
// its own so the key table builds (the native module is not loaded).
const REAL = { Z: 44, C: 46, V: 47, X: 45, Space: 57, Enter: 28, NumpadEnter: 3612, Escape: 1,
  Alt: 56, AltRight: 3640, Ctrl: 29, CtrlRight: 3613, Shift: 42, ShiftRight: 54, Meta: 3675, MetaRight: 3676 };
let synthetic = 20000;
const UiohookKey = new Proxy({}, { get: (t, k) => (typeof k !== 'string' ? undefined : (k in REAL ? REAL[k] : (t[k] ??= ++synthetic))) });

const accel = new Map();
const hooks = {};
const sent = [];
let state;
let sc;
let origLoad;
let deps;
const FRESH = ['lib/shortcuts.js', 'lib/appState.js', 'lib/voiceGesture.js', 'lib/soloKey.js', 'lib/pressGate.js', 'lib/micFirst.js'];

// lib/fnKey.js, faked: the Fn key's downs and ups, and what main asked of it.
const fnListeners = [];
const fnWants = {};
const fnKey = {
  available: () => true,
  want: (reason, on) => { fnWants[reason] = !!on; },
  onChange: (fn) => { fnListeners.push(fn); return () => {}; },
};
const fnDown = () => fnListeners.forEach((fn) => fn({ down: true, t: Date.now() }));
const fnUp = () => fnListeners.forEach((fn) => fn({ down: false, t: Date.now() }));

const flags = {};
const ev = (keycode) => ({ keycode, button: 0, ctrlKey: !!flags.ctrlKey, altKey: !!flags.altKey, shiftKey: !!flags.shiftKey, metaKey: !!flags.metaKey });
const keydown = (code, flag) => { if (flag) flags[flag] = true; for (const fn of hooks.keydown || []) fn(ev(code)); };
const keyup = (code, flag) => { if (flag) flags[flag] = false; for (const fn of hooks.keyup || []) fn(ev(code)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const starts = () => sent.filter(([c]) => c === 'pill-start-recording').map(([, d]) => d.mode);

beforeAll(() => {
  const fakeWin = {
    isDestroyed: () => false, isVisible: () => true,
    webContents: { send: (ch, d) => {
      sent.push([ch, d]);
      // the pill as main sees it: listening from a start until a stop or cancel
      if (ch === 'pill-start-recording') state.pillListening = true;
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
    '../ipc/pill': { getFocusedAppName: () => 'TextEdit', pauseMedia() {}, captureFieldContext() {}, notify() {} },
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
  deps = { getSelectedText: async () => '', captureScreenContextFromActiveWindow: async () => '' };
  sc.registerShortcut(storeWith('RightOption'), deps);
});

function storeWith(dictationShortcut) {
  return {
    data: { shortcut: 'Alt+Z', dictationShortcut, stripSettings: {} },
    get(k, d) { return k in this.data ? this.data[k] : d; }, set(k, v) { this.data[k] = v; },
  };
}

afterAll(() => {
  Module._load = origLoad;
  for (const f of FRESH) delete require_.cache[path.join(DESK, f)];
});

beforeEach(async () => {
  // the last take is over, as the pill would say; past the press gate
  for (const [c, d] of sent) if (c === 'pill-start-recording') sc.voiceTakeEnded(d.takeId);
  state.pillListening = false;
  sent.length = 0;
  await sleep(450);
});

/** ⌥Z pressed with the RIGHT Option key, Option leading by `leadMs`. */
async function commandWithRightOption(leadMs, zFirst) {
  keydown(UiohookKey.AltRight, 'altKey');
  await sleep(leadMs);
  const hotkey = accel.get('Alt+Z');
  if (zFirst === 'key hook') { keydown(UiohookKey.Z); hotkey(); } else { hotkey(); keydown(UiohookKey.Z); }
  await sleep(500);
  keyup(UiohookKey.Z);
  keyup(UiohookKey.AltRight, 'altKey');
  await sleep(50);
}

describe('Command pressed with the right Option key while Dictation is Right Option', () => {
  for (const zFirst of ['key hook', 'hotkey']) {
    it(`starts Command, dropping the dictation the Option key began (${zFirst} first)`, async () => {
      await commandWithRightOption(250, zFirst);
      expect(starts()).toEqual(['dictation', 'command']);
      const dropped = sent.find(([c]) => c === 'pill-tap-alone');
      expect(dropped && dropped[1]).toMatchObject({ hint: false, replaced: true });
      expect(sent.map(([c]) => c)).not.toContain('hands-free-stop');
      // …and the release ends the Command take, as a hold does
      expect(sent.at(-1)[0]).toBe('ptt-stop');
    });
  }

  it('a quick combination never starts the dictation at all', async () => {
    await commandWithRightOption(60, 'key hook');
    expect(starts()).toEqual(['command']);
  });

  it('a dictation held past the shortcut window is someone talking: it is not dropped, and Command stops it', async () => {
    await commandWithRightOption(1000, 'hotkey');
    expect(starts()).toEqual(['dictation']);
    expect(sent.map(([c]) => c)).not.toContain('pill-tap-alone');
    expect(sent.map(([c]) => c)).toContain('hands-free-stop');
  });
});

describe('Fn (🌐) as the Dictation key (lib/fnKey.js feeds it)', () => {
  // Re-registered with Fn for these, and back to Right Option after.
  const withFn = async (fn) => {
    sc.registerShortcut(storeWith('Fn'), deps);
    try { await fn(); } finally { sc.registerShortcut(storeWith('RightOption'), deps); }
  };

  it('main asks for the key while Fn is a hotkey, and lets it go after', async () => {
    await withFn(async () => { expect(fnWants.hotkey).toBe(true); });
    expect(fnWants.hotkey).toBe(false);
  });

  it('held: Dictation listens, and letting go ends it', async () => {
    await withFn(async () => {
      fnDown();
      await sleep(500);
      fnUp();
      await sleep(50);
      expect(starts()).toEqual(['dictation']);
      expect(sent.at(-1)[0]).toBe('ptt-stop');
    });
  });

  it('double-tapped: hands-free', async () => {
    await withFn(async () => {
      fnDown(); await sleep(60); fnUp();
      await sleep(120);
      fnDown(); await sleep(60); fnUp();
      await sleep(50);
      expect(starts()).toEqual(['dictation']);
      expect(sent.map(([c]) => c)).toContain('pill-lock-hands-free');
    });
  });

  it('with another key (Fn+Delete) it is the keyboard’s, not a dictation', async () => {
    await withFn(async () => {
      fnDown();
      await sleep(40);
      keydown(UiohookKey.Z); keyup(UiohookKey.Z);
      await sleep(300);
      fnUp();
      await sleep(400);
      expect(starts()).toEqual([]);
    });
  });
});

describe('the two keys on their own', () => {
  it('Command held starts and its release ends it', async () => {
    keydown(UiohookKey.Alt, 'altKey');
    accel.get('Alt+Z')();
    await sleep(500);
    keyup(UiohookKey.Z);
    keyup(UiohookKey.Alt, 'altKey');
    await sleep(50);
    expect(starts()).toEqual(['command']);
    expect(sent.at(-1)[0]).toBe('ptt-stop');
  });

  it('Right Option held starts Dictation and its release ends it', async () => {
    keydown(UiohookKey.AltRight, 'altKey');
    await sleep(500);
    keyup(UiohookKey.AltRight, 'altKey');
    await sleep(50);
    expect(starts()).toEqual(['dictation']);
    expect(sent.at(-1)[0]).toBe('ptt-stop');
  });
});
