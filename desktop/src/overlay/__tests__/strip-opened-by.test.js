import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

let wm, state, store, fade, stripState, closeStrip, onOpenedBy;
const sent = [];

beforeAll(async () => {
  document.body.innerHTML = `
    <div class="strip layer" id="strip">
      <div class="fade-timer" id="fadeTimer"></div>
      <div id="cmdInput" contenteditable="true"></div>
      <div id="resultSection"></div><div id="commandSection"></div><div id="convThread"></div>
      <div class="action-confirm-card" id="actionConfirmCard" style="display:none;"></div>
      <button id="minimizeBtn"></button>
    </div>`;
  closeStrip = vi.fn();
  window.stripAPI = {
    closeStrip, setHeight: () => {}, onApplyHeight: () => {},
    onStripHover: () => {},
    onStripOpenedBy: (cb) => { onOpenedBy = cb; },
  };
  stripState = await import('../../strip/state.js');
  fade = await import('../../strip/fade.js');

  const D1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 957 }, scaleFactor: 2 };
  const screen = {
    getCursorScreenPoint: () => ({ x: 300, y: 300 }),
    getAllDisplays: () => [D1],
    getPrimaryDisplay: () => D1,
    getDisplayNearestPoint: () => D1,
    getDisplayMatching: () => D1,
    on() {}, removeListener() {},
  };
  const anything = () => new Proxy(function () {}, {
    get: (t, k) => (k === 'isDestroyed' || k === 'isVisible' ? () => false : k === 'then' ? undefined : anything()),
    apply: () => anything(), construct: () => anything(),
  });
  const app = new Proxy({ isPackaged: false, getPath: () => '/tmp', getName: () => 'QuickMind', getVersion: () => '0.0.0', getLocale: () => 'en-US' },
    { get: (t, k) => (k in t ? t[k] : anything()) });
  const fakeElectron = new Proxy({ screen, app }, { get: (t, k) => (k in t ? t[k] : anything()) });
  const fakeHook = { uIOhook: { on() {}, off() {}, start() {}, stop() {} } };
  const load = Module._load;
  Module._load = function (req) {
    if (req === 'electron') return fakeElectron;
    if (req === 'uiohook-napi') return fakeHook;
    const out = load.apply(this, arguments);
    if (req === './clipboard') return { ...out, getSelectedText: async () => '' };
    return out;
  };
  const data = {};
  store = { get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; }, delete: (k) => { delete data[k]; } };
  state = require(path.join(D, 'lib/appState.js'));
  wm = require(path.join(D, 'lib/windowManager.js'));
  let bounds = { x: 0, y: 0, width: 300, height: 130 };
  const webContents = new Proxy({
    isLoading: () => false,
    send: (channel, payload) => {
      sent.push(channel);
      if (channel === 'strip-opened-by' && onOpenedBy) onOpenedBy(payload);
    },
  }, { get: (t, k) => (k in t ? t[k] : anything()) });
  state.miniStripWindow = new Proxy({
    isDestroyed: () => false,
    isMinimized: () => false,
    isAlwaysOnTop: () => true,
    isVisible: () => true,
    getOpacity: () => 1,
    getBounds: () => ({ ...bounds }),
    setBounds: (b) => { bounds = { ...bounds, ...b }; },
    setPosition: (x, y) => { bounds = { ...bounds, x, y }; },
    webContents,
  }, { get: (t, k) => (k in t ? t[k] : anything()) });
});

const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };

function collapsed() {
  quiet(() => wm.collapseStrip(store));
  state.pillViewMode = 'collapsed';
  state.stripMorphing = false;
}

function answerLands() {
  stripState.setViewModeValue('expanded');
  stripState.setCur(stripState.S.DONE);
  if (stripState.CFG.autoDismiss) fade.startFadeTimer(stripState.getFadeMs());
}

beforeEach(() => {
  vi.useFakeTimers();
  closeStrip.mockClear();
  stripState.CFG.autoDismiss = true;
  stripState.CFG.alwaysShow = false;
  stripState.CFG.dismissDelay = 5;
  state.pillViewMode = 'expanded';
  collapsed();
});
afterEach(() => { fade.clearFadeTimer(); vi.useRealTimers(); });

describe('the minimize timer runs only on a strip that opened itself', () => {
  it('opened by the person (the strip hotkey / the pill\'s button): no auto-close after the delay, even after asking in it', () => {
    quiet(() => wm.togglePill(store));
    answerLands();
    vi.advanceTimersByTime(60000);
    expect(closeStrip).not.toHaveBeenCalled();
    expect(state.stripOpenedBy).toBe('person');
  });

  it('opened itself for a command\'s answer: closes after the delay', () => {
    quiet(() => wm.expandStrip(store, { mode: 'command' }));
    answerLands();
    vi.advanceTimersByTime(4999);
    expect(closeStrip).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(closeStrip).toHaveBeenCalledTimes(1);
    expect(state.stripOpenedBy).toBe('self');
  });

  it('a later self-open for a new answer while the person has it open does not start the timer', () => {
    quiet(() => wm.togglePill(store));
    state.pillViewMode = 'expanded';
    quiet(() => wm.expandStrip(store, { mode: 'command' }));
    answerLands();
    vi.advanceTimersByTime(60000);
    expect(closeStrip).not.toHaveBeenCalled();
    expect(state.stripOpenedBy).toBe('person');
  });

  it('once the person minimizes it, the next self-open is a self-open again', () => {
    quiet(() => wm.togglePill(store));
    collapsed();
    expect(state.stripOpenedBy).toBe(null);
    quiet(() => wm.expandStrip(store, { mode: 'command' }));
    answerLands();
    vi.advanceTimersByTime(5000);
    expect(closeStrip).toHaveBeenCalledTimes(1);
  });

  it('the person opening a strip that opened itself stops a countdown already running', () => {
    quiet(() => wm.expandStrip(store, { mode: 'command' }));
    answerLands();
    vi.advanceTimersByTime(3000);
    state.pillViewMode = 'expanded';
    quiet(() => wm.expandStrip(store, { mode: 'command', by: 'person' }));
    vi.advanceTimersByTime(60000);
    expect(closeStrip).not.toHaveBeenCalled();
  });

  it('a hidden expand (a voice command getting ready) records nothing', () => {
    quiet(() => wm.expandStrip(store, { mode: 'command', hidden: true }));
    expect(state.stripOpenedBy).toBe(null);
  });
});

describe('every way the person opens the strip says so', () => {
  it('the pill\'s open button, the tray, the scale preview, always-show, QuickDot\'s open chat', () => {
    expect(read('ipc/pill.js')).toMatch(/ipcMain\.on\("pill-open-strip", \(\) => \{\s*setImmediate\(\(\) => \{\s*try \{ windowManager\.expandStrip\(store, \{ screenContext: "", mode: "command", by: "person" \}\)/);
    const W = read('lib/windowManager.js');
    expect(W).toMatch(/expandStrip: \(\) => expandStrip\(store, \{ screenContext: "", mode: "command", by: stripOpening\.PERSON \}\)/);
    expect(W).toMatch(/store\.set\('stripScale', s\); \} catch \{\}\s*try \{ expandStrip\(store, \{ screenContext: '', mode: 'command', by: stripOpening\.PERSON \}\)/);
    const S = read('ipc/settings.js');
    expect(S.match(/expandStrip\(store, \{ screenContext: "", mode: "command", by: "person" \}\)/g)).toHaveLength(2);
    expect(read('main.js')).toMatch(/noMorph: true, by: "person" \}/);
    expect(read('ipc/auth.js')).toMatch(/noMorph: true, by: "person" \}/);
    expect(read('ipc/magicDot.js')).toMatch(/ipcMain\.on\('magic-dot:open-chat'[\s\S]{0,200}by: 'person' \}\)/);
    expect(read('preload-strip.js')).toMatch(/onStripOpenedBy: \(cb\) => ipcRenderer\.on\("strip-opened-by"/);
  });

  it('answers to commands open the strip as itself', () => {
    const P = read('ipc/pill.js');
    const self = P.match(/expandStrip\(store, \{[^}]*\}\)/g).filter((c) => !/by: "person"/.test(c));
    expect(self.length).toBeGreaterThanOrEqual(4);
    for (const c of self) expect(c).not.toMatch(/by:/);
  });
});
