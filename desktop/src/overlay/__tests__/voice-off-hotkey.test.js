import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'module';
import Module from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import http from 'http';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESK = path.resolve(HERE, '..', '..', '..');
const SERVER = path.resolve(DESK, '..', 'server');
const require_ = createRequire(import.meta.url);

const REAL = { Z: 44, C: 46, V: 47, X: 45, Space: 57, Enter: 28, NumpadEnter: 3612, Escape: 1,
  Alt: 56, AltRight: 3640, Ctrl: 29, CtrlRight: 3613, Shift: 42, ShiftRight: 54, Meta: 3675, MetaRight: 3676 };
let synthetic = 20000;
const UiohookKey = new Proxy({}, { get: (t, k) => (typeof k !== 'string' ? undefined : (k in REAL ? REAL[k] : (t[k] ??= ++synthetic))) });

const accel = new Map();
const hooks = {};
const sent = [];
const flags = {};
let fnListener = null;
let state, sc, SF, CF, notice, api, origLoad, store, server, origBase;
const FRESH = ['lib/shortcuts.js', 'lib/appState.js', 'lib/voiceGesture.js', 'lib/soloKey.js', 'lib/pressGate.js',
  'lib/micFirst.js', 'lib/serverFeatures.js', 'lib/companyFeatures.js', 'lib/voiceOffNotice.js'];
const fnKey = { available: () => true, want() {}, onChange: (fn) => { fnListener = fn; return () => {}; } };
const ev = (keycode, extra = {}) => ({ keycode, button: 0, ctrlKey: !!flags.ctrlKey, altKey: !!flags.altKey, shiftKey: !!flags.shiftKey, metaKey: !!flags.metaKey, ...extra });
const keydown = (code, flag) => { if (flag) flags[flag] = true; for (const fn of hooks.keydown || []) fn(ev(code)); };
const keyup = (code, flag) => { if (flag) flags[flag] = false; for (const fn of hooks.keyup || []) fn(ev(code)); };
const mouse = (kind, button) => { for (const fn of hooks[kind] || []) fn(ev(0, { button })); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = () => sent.filter(([c]) => c === 'pill-start-recording');
const notices = () => sent.filter(([c]) => c === 'notice').map(([, item]) => item);

const HOLD_MS = 400;
const SHAPES = {
  'a right-side modifier alone (Right Alt)': {
    hotkey: 'RightAlt',
    press: async () => { keydown(REAL.AltRight, 'altKey'); await sleep(HOLD_MS); keyup(REAL.AltRight, 'altKey'); },
  },
  'a key combination (Alt+Space)': {
    hotkey: 'Alt+Space',
    press: async () => { flags.altKey = true; const cb = accel.get('Alt+Space'); if (cb) cb(); await sleep(HOLD_MS); keyup(REAL.Space); keyup(REAL.Alt, 'altKey'); },
  },
  'a modifier chord (Ctrl+Alt)': {
    hotkey: 'Ctrl+Alt',
    press: async () => { keydown(REAL.Ctrl, 'ctrlKey'); keydown(REAL.Alt, 'altKey'); await sleep(HOLD_MS); keyup(REAL.Alt, 'altKey'); keyup(REAL.Ctrl, 'ctrlKey'); },
  },
  'a mouse button (Mouse4)': {
    hotkey: 'Mouse4',
    press: async () => { mouse('mousedown', 4); await sleep(HOLD_MS); mouse('mouseup', 4); },
  },
  'Fn': {
    hotkey: 'Fn',
    press: async () => { fnListener({ down: true }); await sleep(HOLD_MS); fnListener({ down: false }); },
  },
};

let refusals = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    refusals++;
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Voice is turned off for your organization.', code: 'feature_off', feature: 'voice' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origBase = process.env.API_BASE_URL;
  process.env.API_BASE_URL = `http://127.0.0.1:${server.address().port}`;

  const fakeWin = { isDestroyed: () => false, isVisible: () => true, webContents: { send: (ch, d) => sent.push([ch, d]) } };
  const mocks = {
    electron: {
      globalShortcut: { register: (a, cb) => { accel.set(a, cb); return true; }, unregisterAll: () => accel.clear(), unregister: (a) => accel.delete(a), isRegistered: (a) => accel.has(a) },
      app: { isPackaged: false }, systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => 'granted' },
      ipcMain: { on() {}, emit() {} }, screen: {}, nativeImage: {}, BrowserWindow: function () {},
    },
    'uiohook-napi': { uIOhook: { on: (e, fn) => { (hooks[e] = hooks[e] || []).push(fn); }, start() {}, stop() {} }, UiohookKey },
  };
  const libMocks = {
    './windowManager': { togglePill() { sent.push(['strip-for-typing']); }, expandStrip() {} },
    '../ipc/pill': { getFocusedAppName: () => 'Notes', pauseMedia() {}, captureFieldContext() {}, notify(item) { sent.push(['notice', item]); } },
    './brand': { get: () => ({ enterprise: true, name: 'GOFSCO' }), isEnterprise: () => true },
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
  delete require_.cache[path.join(SERVER, 'apiClient.js')];
  state = require_(path.join(DESK, 'lib', 'appState.js'));
  state.miniStripWindow = fakeWin;
  state.isOnboarding = () => false;
  state.pillViewMode = 'collapsed';
  SF = require_(path.join(DESK, 'lib', 'serverFeatures.js'));
  CF = require_(path.join(DESK, 'lib', 'companyFeatures.js'));
  CF._setEnterpriseForTests(() => true);
  sc = require_(path.join(DESK, 'lib', 'shortcuts.js'));
  notice = require_(path.join(DESK, 'lib', 'voiceOffNotice.js'));
  api = require_(path.join(SERVER, 'apiClient.js'));
});

afterAll(async () => {
  Module._load = origLoad;
  CF._setEnterpriseForTests(null);
  SF._reset();
  try { api.setOnFeatureOff(null); } catch {}
  for (const f of FRESH) delete require_.cache[path.join(DESK, f)];
  delete require_.cache[path.join(SERVER, 'apiClient.js')];
  if (origBase === undefined) delete process.env.API_BASE_URL; else process.env.API_BASE_URL = origBase;
  await new Promise((r) => server.close(r));
});

const register = () => sc.registerShortcut(store, { getSelectedText: async () => '', captureScreenContextFromActiveWindow: async () => '' });

function boot(dictationShortcut) {
  const m = { shortcut: 'RightCtrl', dictationShortcut, stripSettings: {} };
  store = { get: (k, d) => (k in m ? m[k] : d), set: (k, v) => { m[k] = v; }, delete: (k) => { delete m[k]; } };
  SF._reset();
  SF.init({ store });
  notice._reset();
  SF.onChange(({ changed }) => { if (changed.includes('voice')) register(); });
  api.setOnFeatureOff((feature) => SF.refused(feature, { reason: 'test' }));
  register();
}

beforeEach(async () => {
  for (const [c, d] of sent) if (c === 'pill-start-recording') sc.voiceTakeEnded(d.takeId);
  sent.length = 0;
  for (const k of Object.keys(flags)) flags[k] = false;
  await sleep(500);
});

describe('voice turned off for the organization: no voice hotkey starts a recording', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`${name}: records while the app does not know, and starts nothing once the server has said no`, async () => {
      boot(shape.hotkey);
      expect(CF.has('voice')).toBe(true);
      await shape.press();
      await sleep(60);
      expect(started().length, 'before the server says no, the key works as it always did').toBe(1);
      for (const [c, d] of sent) if (c === 'pill-start-recording') sc.voiceTakeEnded(d.takeId);
      sent.length = 0;
      await sleep(500);

      const before = refusals;
      expect(await api.getDeepgramToken()).toBe(null);
      expect(refusals).toBe(before + 1);
      expect(CF.has('voice')).toBe(false);

      await shape.press();
      await sleep(60);
      expect(started()).toEqual([]);
      expect(sent.map(([c]) => c)).not.toContain('sound-warm');
      expect(notices().map((n) => n.title)).toEqual(['Voice is off for GOFSCO']);
    });
  }

  it('known before the hotkeys are registered: neither key opens anything; the first 3 presses say why, then nothing', async () => {
    boot('RightAlt');
    SF.apply({ voice: { on: false }, dailyBrief: { on: true } });
    const presses = [
      SHAPES['a right-side modifier alone (Right Alt)'].press,
      async () => { keydown(REAL.CtrlRight, 'ctrlKey'); await sleep(HOLD_MS); keyup(REAL.CtrlRight, 'ctrlKey'); },
      SHAPES['a right-side modifier alone (Right Alt)'].press,
      SHAPES['a right-side modifier alone (Right Alt)'].press,
      async () => { keydown(REAL.CtrlRight, 'ctrlKey'); await sleep(HOLD_MS); keyup(REAL.CtrlRight, 'ctrlKey'); },
    ];
    const counts = [];
    for (const press of presses) {
      await press();
      await sleep(400);
      counts.push(notices().length);
    }
    expect(started()).toEqual([]);
    expect(sent.map(([c]) => c).filter((c) => c !== 'notice')).toEqual([]);
    expect(counts).toEqual([1, 2, 3, 3, 3]);
    expect(store.get(notice.SHOWN_KEY)).toBe(3);
    expect(notices()[0]).toEqual({
      tier: 'informational', tone: 'neutral', icon: 'micOff', key: 'voice-off',
      title: 'Voice is off for GOFSCO', sub: 'Type in the strip instead',
    });
  });

  it('a double-tap is one press for the notice', async () => {
    boot('RightAlt');
    SF.apply({ voice: { on: false }, dailyBrief: { on: true } });
    keydown(REAL.AltRight, 'altKey'); keyup(REAL.AltRight, 'altKey'); await sleep(120);
    keydown(REAL.AltRight, 'altKey'); keyup(REAL.AltRight, 'altKey'); await sleep(450);
    expect(started()).toEqual([]);
    expect(notices()).toHaveLength(1);
  });

  it('a refusal of another feature leaves voice alone, and one refusal keeps the other switches as they were', () => {
    boot('RightAlt');
    SF.apply({ voice: { on: true }, dailyBrief: { on: false } });
    expect(SF.refused('voice')).toBe(true);
    expect(SF.offList()).toEqual(['voice', 'dailyBrief']);
    SF.apply({ voice: { on: true }, dailyBrief: { on: true } });
    expect(SF.refused('dailyBrief')).toBe(true);
    expect(CF.has('voice')).toBe(true);
    expect(SF.refused('nonsense')).toBe(false);
  });
});

describe('wired in the app', () => {
  const read = (rel) => readFileSync(path.join(DESK, rel), 'utf8');

  it('main learns a refusal from any request and the hotkeys follow', () => {
    const main = read('main.js');
    expect(main).toMatch(/require\(path\.join\(serverPath, 'apiClient'\)\)\.setOnFeatureOff\(\(feature\) => \{\s*serverFeatures\.refused\(feature,/);
    expect(main).toMatch(/if \(changed\.includes\('voice'\)\) \{\s*try \{ if \(state\.mainWindow && !state\.mainWindow\.isDestroyed\(\)\) shortcuts\.registerShortcut\(store, clipboardAndCapture\);/);
  });

  it('the pill opens no stream, sends no audio, and says why in the organization\'s words', () => {
    const pill = read('ipc/pill.js');
    expect(pill).toContain("const VOICE_OFF_MESSAGE = 'Voice is turned off for your organization.';");
    expect(pill).toMatch(/ipcMain\.handle\("deepgram:start", async \(_event, \{ mimeType \}\) => \{\s*if \(_voiceOff\(\)\) return false;/);
    expect(pill).toMatch(/if \(_voiceOff\(\)\) throw new Error\(VOICE_OFF_MESSAGE\);\s*console\.log\("\[transcribe-audio\] received/);
    expect(pill).toMatch(/if \(!denied && _voiceOff\(\)\) \{\s*notify\(require\('\.\.\/lib\/voiceOffNotice'\)\.item\(\)\);\s*return;/);
    expect(pill).toMatch(/ipcMain\.on\("floating-btn-trigger", async \(\) => \{\s*if \(_voiceOff\(\)\) return;/);
  });
});
