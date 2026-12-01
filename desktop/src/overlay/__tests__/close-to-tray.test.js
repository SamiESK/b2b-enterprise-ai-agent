import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * THE × ON WINDOWS: OFF THE TASKBAR, STILL RUNNING IN THE TRAY.
 *
 * 2026-11-09, the owner: "if a user hits the "x" button, it should remove the
 * app from the list of apps on the bottom windows opened app. but continue to
 * run on the running apps visible on the app tray … cause right now hitting
 * the "x" button will just minimize it on windows."
 *
 * The real `close-window` and `minimize-window` handlers (ipc/settings.js) and
 * the real windowManager; Electron, the window and the tray are stand-ins.
 */

const handlers = {};
let calls, data, store, state, wm, B;
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const setPlatform = (p) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

function fakeWindow() {
  let visible = true, minimized = false;
  return {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    hide: () => { calls.push('hide'); visible = false; },
    show: () => { calls.push('show'); visible = true; },
    minimize: () => { calls.push('minimize'); minimized = true; },
    restore: () => { calls.push('restore'); minimized = false; },
    focus: () => calls.push('focus'),
    webContents: { send: () => {} },
  };
}

beforeAll(() => {
  const anything = () => new Proxy(function () {}, {
    get: (t, k) => (k === 'isDestroyed' || k === 'isVisible' ? () => false : k === 'then' ? undefined : anything()),
    apply: () => anything(), construct: () => anything(),
  });
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; }, on: (ch, fn) => { handlers[`on:${ch}`] = fn; }, removeHandler() {}, removeAllListeners() {} };
  const app = new Proxy({ isPackaged: false, getPath: () => '/tmp', getName: () => 'QuickMind', getVersion: () => '0.0.0', getLocale: () => 'en-US' },
    { get: (t, k) => (k in t ? t[k] : anything()) });
  const fakeElectron = new Proxy({ ipcMain, app }, { get: (t, k) => (k in t ? t[k] : anything()) });
  const load = Module._load;
  Module._load = function (req) {
    if (req === 'electron') return fakeElectron;
    if (req === 'uiohook-napi') {
      let code = 1000;
      const keys = {};
      return { uIOhook: { on() {}, off() {}, start() {}, stop() {} }, UiohookKey: new Proxy(keys, { get: (t, k) => (k in t ? t[k] : (t[k] = code++)) }) };
    }
    return load.apply(this, arguments);
  };
  data = {};
  store = { get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; }, delete: (k) => { delete data[k]; }, has: (k) => k in data, onDidChange() {}, store: data };
  state = require(path.join(D, 'lib/appState.js'));
  wm = require(path.join(D, 'lib/windowManager.js'));
  B = require(path.join(D, 'lib/brand.js'));
  const settings = require(path.join(D, 'ipc/settings.js'));
  const quiet = console.log; console.log = () => {};
  try {
    settings.register({ store, windowManager: wm, shortcuts: anything(), saveUserSettings: async () => {}, loadUserSettings: async () => ({}), mergeUserSettings: async () => {}, clipboardAndCapture: () => {} });
  } finally { console.log = quiet; }
});

afterAll(() => { Object.defineProperty(process, 'platform', realPlatform); B._reset(); });

let balloons;
beforeEach(() => {
  calls = [];
  balloons = [];
  for (const k of Object.keys(data)) delete data[k];
  setPlatform('win32');
  B._reset();
  state.mainWindow = fakeWindow();
  state.tray = { isDestroyed: () => false, displayBalloon: (o) => balloons.push(o) };
  // The Windows 11 glass: painted solid before the window animates away.
  state._shieldMainWindowSolid = async () => { calls.push('solid'); };
  state._mainShieldedForHide = false;
});

describe('the × on Windows', () => {
  it('takes the window off the taskbar (hidden, not minimized) and leaves the app in the tray', async () => {
    await handlers['close-window']();
    expect(calls).toEqual(['solid', 'hide']); // the glass solid first, then away
    expect(calls).not.toContain('minimize');
    expect(state.mainWindow.isVisible()).toBe(false);
    expect(state.tray.isDestroyed()).toBe(false);
    expect(state._mainShieldedForHide).toBe(true); // 'show' lifts the solid
  });

  it('the first time, the tray says the app is still running; never again', async () => {
    await handlers['close-window']();
    expect(balloons).toHaveLength(1);
    expect(balloons[0].title).toBe('QuickMind is still running');
    expect(balloons[0].content).toMatch(/system tray/);
    expect(balloons[0]).toMatchObject({ noSound: true, respectQuietTime: true });
    state.mainWindow.show();
    await handlers['close-window']();
    expect(balloons).toHaveLength(1);
  });

  it('a company\'s app says its own name', async () => {
    B._reset({ edition: { enterprise: true, company: { id: '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c', name: 'Acme', logoFile: null, iconFile: null } } });
    await handlers['close-window']();
    expect(balloons[0].title).toBe('Acme is still running');
    expect(JSON.stringify(balloons[0])).not.toMatch(/quick\s?mind/i);
  });

  it('Alt+F4 and the taskbar\'s "Close window" do the same (the window\'s own close event)', () => {
    const src = read('lib/windowManager.js');
    const close = src.slice(src.indexOf('state.mainWindow.on("close", (e) => {'));
    const win = close.slice(0, close.indexOf('} else {'));
    expect(win).toMatch(/if \(process\.platform === "win32"\) \{\s*hideMainToTray\(store\);/);
    expect(win).not.toMatch(/\.minimize\(\)/);
  });

  it('a click on the tray icon brings it back', async () => {
    await handlers['close-window']();
    calls = [];
    expect(wm.activateMainWindow()).toBe(true);
    expect(calls).toEqual(['show', 'focus']);
    expect(state.mainWindow.isVisible()).toBe(true);
  });

  it('…and the glass with it: the solid painted for the hide is lifted on show (Windows 11)', () => {
    const src = read('lib/windowManager.js');
    expect(src).toMatch(/state\.mainWindow\.on\('show', \(\) => \{\s*if \(!state\._mainShieldedForHide\) return;\s*state\._mainShieldedForHide = false;\s*_onStateChange\(\);/);
  });

  it('with no tray to come back to, it minimizes as before', async () => {
    state.tray = null;
    await handlers['close-window']();
    expect(calls).toEqual(['solid', 'minimize']);
    expect(state.mainWindow.isVisible()).toBe(true);
  });

  it('– still minimizes', async () => {
    await handlers['minimize-window']();
    expect(calls).toEqual(['solid', 'minimize']);
  });

  it('macOS keeps its own close: hidden, no notice', async () => {
    setPlatform('darwin');
    await handlers['close-window']();
    expect(calls).toEqual(['hide']);
    expect(balloons).toHaveLength(0);
  });
});
