// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import Module from 'module';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── One key each: the defaults, the keyboards they cannot be, and Fn off a Mac ──
//
// 2026-11-02: "implement this and make them default". New installs get Fn and
// Right ⌘ on a Mac, Right Alt and Right Ctrl on Windows, and Right Ctrl with
// Ctrl+Win on a Windows layout where Right Alt is AltGr (lib/keyboardLayout.js).
// Hotkeys follow an account to every computer it signs in on, so a Mac's Fn
// reaches Windows, where nothing can see Fn: usableHotkey puts Windows' own
// default in its place there, without touching what is stored.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(DESK, rel), 'utf8');

describe('lib/keyboardLayout.js: does Right Alt type characters here (AltGr)?', () => {
  const { scanSaysAltGr, usesAltGr } = require_(path.join(DESK, 'lib', 'keyboardLayout.js'));
  // VkKeyScanExW's answers, as Windows gives them: low byte the key, high byte
  // the shift state (1 Shift, 2 Ctrl, 4 Alt; Ctrl+Alt is AltGr), -1 for none.
  const layout = (map) => (ch) => (ch in map ? map[ch] : -1);
  const US = layout({ '@': 0x0132, '{': 0x01DB, '}': 0x01DD, '[': 0x00DB, '\\': 0x00DC, '|': 0x01DC, '~': 0x01C0, '#': 0x0133, '$': 0x0134 });
  const GERMAN = layout({ '@': 0x0651, '€': 0x0645, '{': 0x0637, '\\': 0x06DB, '#': 0x00BF, '$': 0x0134 });
  const UK = layout({ '@': 0x01C0, '€': 0x0634, '£': 0x0133, '#': 0x00DE, 'é': 0x0645 });
  const US_INTL = layout({ '@': 0x0132, 'é': 0x0645, 'ß': 0x0653, '{': 0x01DB });
  const FRENCH = layout({ '@': 0x0630, '#': 0x0633, '{': 0x0634, 'é': 0x0032 });

  it('a US keyboard has no AltGr: Right Alt is a plain Alt, free to be the Dictation key', () => {
    expect(scanSaysAltGr(US)).toBe(false);
  });

  it('German, UK, US-International and French type with AltGr', () => {
    expect(scanSaysAltGr(GERMAN)).toBe(true);
    expect(scanSaysAltGr(UK)).toBe(true);        // € is AltGr+4
    expect(scanSaysAltGr(US_INTL)).toBe(true);   // é is AltGr+E
    expect(scanSaysAltGr(FRENCH)).toBe(true);    // @ is AltGr+0
  });

  it('Ctrl alone or Alt alone is not AltGr; Shift+AltGr is', () => {
    expect(scanSaysAltGr(layout({ '@': 0x0251 }))).toBe(false);
    expect(scanSaysAltGr(layout({ '@': 0x0451 }))).toBe(false);
    expect(scanSaysAltGr(layout({ '¦': 0x07C0 }))).toBe(true);
  });

  it('a lookup that throws counts as nothing found', () => {
    expect(scanSaysAltGr(() => { throw new Error('no layout'); })).toBe(false);
  });

  it('off Windows it answers no without touching the system', () => {
    expect(usesAltGr({ platform: 'darwin' })).toBe(false);
    expect(usesAltGr({ platform: 'linux' })).toBe(false);
  });
});

describe('a hotkey this computer cannot watch (Fn off a Mac)', () => {
  const accel = new Map();
  const hooks = {};
  const sent = [];
  let origLoad;
  let sc;
  let state;
  const FRESH = ['lib/shortcuts.js', 'lib/appState.js', 'lib/voiceGesture.js', 'lib/soloKey.js', 'lib/pressGate.js', 'lib/micFirst.js'];
  const REAL = { Z: 44, C: 46, V: 47, X: 45, Space: 57, Enter: 28, NumpadEnter: 3612, Escape: 1,
    Alt: 56, AltRight: 3640, Ctrl: 29, CtrlRight: 3613, Shift: 42, ShiftRight: 54, Meta: 3675, MetaRight: 3676 };
  let synthetic = 20000;
  const UiohookKey = new Proxy({}, { get: (t, k) => (typeof k !== 'string' ? undefined : (k in REAL ? REAL[k] : (t[k] ??= ++synthetic))) });
  const fnWants = {};

  beforeAll(() => {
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
      '../ipc/pill': { getFocusedAppName: () => 'Notepad', pauseMedia() {}, captureFieldContext() {}, notify() {} },
      './permissionGuard': { guard: () => true, status: () => 'granted' },
      './focusTracker': { captureLastFocusedApp() {} },
      './pasteOrigin': { recordOriginTab() {} },
      './dictationState': { setDictationRecording() {} },
      // Windows: nothing watches Fn
      './fnKey': { available: () => false, want: (r, on) => { fnWants[r] = !!on; }, onChange: () => () => {} },
    };
    origLoad = Module._load;
    Module._load = function (req, parent, ...rest) {
      if (mocks[req]) return mocks[req];
      if (libMocks[req] && parent && parent.filename && parent.filename.startsWith(path.join(DESK, 'lib'))) return libMocks[req];
      return origLoad.call(this, req, parent, ...rest);
    };
    for (const f of FRESH) delete require_.cache[path.join(DESK, f)];
    state = require_(path.join(DESK, 'lib', 'appState.js'));
    state.miniStripWindow = {
      isDestroyed: () => false, isVisible: () => true,
      webContents: { send: (ch, d) => { sent.push([ch, d]); if (ch === 'pill-start-recording') state.pillListening = true; } },
    };
    state.isOnboarding = () => false;
    state.pillViewMode = 'collapsed';
    sc = require_(path.join(DESK, 'lib', 'shortcuts.js'));
  });

  afterAll(() => {
    Module._load = origLoad;
    for (const f of FRESH) delete require_.cache[path.join(DESK, f)];
  });

  it('this runner takes Windows\' pair (no AltGr here)', () => {
    expect(sc.DEFAULT_DICTATION_SHORTCUT).toBe('RightAlt');
    expect(sc.DEFAULT_MAIN_SHORTCUT).toBe('RightCtrl');
  });

  it('Fn reads as this platform\'s default; every other key stays as stored', () => {
    expect(sc.usableHotkey('Fn', 'dictation')).toBe('RightAlt');
    expect(sc.usableHotkey('Fn', 'main')).toBe('RightCtrl');
    expect(sc.usableHotkey('RightOption', 'dictation')).toBe('RightOption');
    expect(sc.usableHotkey('Ctrl+Win', 'dictation')).toBe('Ctrl+Win');
    expect(sc.usableHotkey('', 'main')).toBe('RightCtrl');
    expect(sc.usableHotkey(undefined, 'dictation')).toBe('RightAlt');
  });

  it('a Mac\'s Fn synced here dictates on Right Alt, and the stored Fn is left for the Mac', async () => {
    const store = {
      data: { shortcut: 'RightCommand', dictationShortcut: 'Fn', stripSettings: {} },
      get(k, d) { return k in this.data ? this.data[k] : d; }, set(k, v) { this.data[k] = v; },
    };
    sc.registerShortcut(store, { getSelectedText: async () => '', captureScreenContextFromActiveWindow: async () => '' });
    expect(fnWants.hotkey).toBe(false);   // nothing to watch here
    const ev = (keycode) => ({ keycode, button: 0, ctrlKey: false, altKey: keycode === 3640, shiftKey: false, metaKey: false });
    for (const fn of hooks.keydown || []) fn(ev(3640));
    await new Promise((r) => setTimeout(r, 400));
    for (const fn of hooks.keyup || []) fn(ev(3640));
    const started = sent.filter(([c]) => c === 'pill-start-recording').map(([, d]) => d.mode);
    expect(started).toEqual(['dictation']);
    expect(store.data.dictationShortcut).toBe('Fn');
  });
});

describe('the wiring', () => {
  it('everything that reads a voice hotkey reads the usable one', () => {
    const S = read('lib/shortcuts.js');
    expect(S).toMatch(/const rawShortcut = usableHotkey\(store\.get\('shortcut'\), 'main'\);/);
    expect(S).toMatch(/const _rawDictStored = usableHotkey\(store\.get\('dictationShortcut'\), 'dictation'\);/);
    expect(S).toMatch(/main: {2}\{ label: 'the Command hotkey', {3}value: usableHotkey\(store\.get\('shortcut'\), 'main'\) \}/);
    const SET = read('ipc/settings.js');
    expect(SET).toMatch(/shortcut: shortcuts\.usableHotkey\(store\.get\("shortcut"\), 'main'\),/);
    expect(SET).toMatch(/dictationShortcut: shortcuts\.usableHotkey\(store\.get\("dictationShortcut"\), 'dictation'\),/);
    expect(SET).toMatch(/hotkeyAlternatives: shortcuts\.hotkeyAlternatives\(process\.platform\),/);
    const MAIN = read('main.js');
    expect(MAIN).toMatch(/const cmdRaw {2}= shortcuts\.usableHotkey\(store\.get\('shortcut'\), 'main'\);/);
    expect(MAIN).toMatch(/const dictRaw = shortcuts\.usableHotkey\(store\.get\('dictationShortcut'\), 'dictation'\);/);
  });

  it('Accessibility turned on from Finish setup starts the key hook then, not at the next launch', () => {
    const AUTH = read('ipc/auth.js');
    const done = AUTH.slice(AUTH.indexOf('ipcMain.handle("permissions:done"'), AUTH.indexOf('ipcMain.handle("relaunch-app"'));
    expect(done).toMatch(/if \(!\(state\.isOnboarding && state\.isOnboarding\(\)\)\) \{/);
    expect(done).toMatch(/isTrustedAccessibilityClient\(false\)\) \{\s*state\.startInputHook\?\.\(\);\s*shortcuts\.registerShortcut\(store, deps\.clipboardAndCapture\);/);
    // …and starting it twice is a no-op
    expect(read('main.js')).toMatch(/const _startInputHook = \(\) => \{[\s\S]{0,200}if \(state\.uiohookStarted\) return;/);
  });
});
