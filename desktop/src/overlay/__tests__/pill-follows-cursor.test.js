import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * THE PILL FOLLOWS THE MOUSE FROM SCREEN TO SCREEN, AT ITS SPOT ON EACH.
 *
 * 2026-11-05, from the user: "if I have multiple monitors and I have the
 * silent pill anchored at a specific location, when I move my cursor to
 * different monitors, the pill would follow there, expand over there, and work
 * as usual … It remains where I left it. It doesn't follow me when I move to
 * another screen."
 *
 * From 2026-08-19 (2096396e) a drop pinned its monitor (state
 * .pillDisplayPinned, store 'pillDisplayId'): the tracker's cursor-hop stood
 * down while that monitor was connected, and boot pinned it again every launch.
 * A drop is the only way to choose the pill's spot, so everyone who had ever
 * placed the pill lost the follow for good. A drop now chooses the SPOT (the
 * anchor), never a screen.
 *
 * The real windowManager, the real drag (startPillDrag / endPillDrag) and the
 * real 150 ms tracker tick, on two screens; Electron and the global mouse hook
 * are stand-ins.
 */

const D1 = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 957 }, scaleFactor: 2 };
const D2 = { id: 2, bounds: { x: 1512, y: 0, width: 2560, height: 1440 }, workArea: { x: 1512, y: 25, width: 2560, height: 1415 }, scaleFactor: 1 };
const on = (d, p) => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width && p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height;

let cursor = { x: 300, y: 300 };
let bounds = { x: 0, y: 0, width: 300, height: 130 };
let wm, state, store, tick;
const ticks = [];
const realSetInterval = globalThis.setInterval;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = async (fn) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };

beforeAll(() => {
  const screen = {
    getCursorScreenPoint: () => ({ ...cursor }),
    getAllDisplays: () => [D1, D2],
    getPrimaryDisplay: () => D1,
    getDisplayNearestPoint: (p) => (on(D2, p) ? D2 : D1),
    getDisplayMatching: (r) => (on(D2, { x: r.x + r.width / 2, y: r.y + r.height / 2 }) ? D2 : D1),
    on() {}, removeListener() {},
  };
  // Every other window the drag touches (the anchor grid) is a no-op.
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
    return load.apply(this, arguments);
  };
  // The tracker's 150 ms housekeeping tick is turned by hand; the drag's own
  // 16 ms mover and glide run for real.
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 150) { ticks.push(fn); return realSetInterval(() => {}, 1e9); }
    return realSetInterval(fn, ms, ...rest);
  };
  const data = {};
  store = { get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; }, delete: (k) => { delete data[k]; } };
  state = require(path.join(D, 'lib/appState.js'));
  wm = require(path.join(D, 'lib/windowManager.js'));
  state.miniStripWindow = new Proxy({
    isDestroyed: () => false,
    getBounds: () => ({ ...bounds }),
    setPosition: (x, y) => { bounds = { ...bounds, x, y }; },
    webContents: anything(),
  }, { get: (t, k) => (k in t ? t[k] : anything()) });
  state.pillViewMode = 'collapsed';
  state.stripMorphing = false;
  state.pillDragging = false;
  const home = wm.pillPositionFor(D1);
  bounds = { x: home.x, y: home.y, width: 300, height: 130 };
  state.floatingPillLastDisplayId = D1.id;
  wm.startFloatingPillDisplayTracking();
  tick = ticks[ticks.length - 1];
});

afterAll(() => { globalThis.setInterval = realSetInterval; });

// Drag the pill from where it rests to the top right of screen 1 and let go,
// as a person does to choose its spot.
async function dropAtTopRightOfScreen1() {
  cursor = { x: bounds.x + 150, y: bounds.y + 65 };
  await quiet(async () => {
    wm.startPillDrag(store);
    for (let i = 0; i < 10; i++) { cursor = { x: cursor.x + 70, y: cursor.y - 85 }; await sleep(20); }
    wm.endPillDrag();
    await sleep(350);                     // the snap's glide onto the anchor
  });
}

describe('the pill follows the mouse to every screen, at the spot it was dropped on', () => {
  it('dropped at the top right of screen 1, it sits there', async () => {
    expect(tick, 'the tracker started its housekeeping tick').toBeTypeOf('function');
    await dropAtTopRightOfScreen1();
    expect(state.pillAnchor).toEqual({ h: 'right', v: 'top' });
    const spot = wm.pillPositionFor(D1, bounds.width);
    expect({ x: bounds.x, y: bounds.y }).toEqual(spot);
  });

  it('the mouse goes to screen 2: the pill goes too, to screen 2\'s top right (the user\'s report)', async () => {
    cursor = { x: D2.bounds.x + 1300, y: 800 };
    await quiet(() => { tick(); tick(); });
    expect({ x: bounds.x, y: bounds.y }).toEqual(wm.pillPositionFor(D2, bounds.width));
  });

  it('and back to screen 1 with the mouse', async () => {
    cursor = { x: 300, y: 300 };
    await quiet(() => { tick(); tick(); });
    expect({ x: bounds.x, y: bounds.y }).toEqual(wm.pillPositionFor(D1, bounds.width));
  });

  it('a drop stores no screen, so nothing can stand the follow down', () => {
    expect(store.get('pillDisplayId')).toBe(undefined);
    expect(state.pillDisplayPinned == null).toBe(true);
  });
});

describe('every other place a screen was pinned', () => {
  const WM = read('lib/windowManager.js');
  const code = WM.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('nothing pins a screen any more: no drop, no boot, no display change', () => {
    expect(code).not.toMatch(/pillDisplayPinned/);
    expect(code).not.toMatch(/store\.set\('pillDisplayId'/);
    expect(read('lib/appState.js').replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/pillDisplayPinned/);
  });

  it('boot puts the pill on the mouse\'s screen and forgets a screen an older build pinned', () => {
    const boot = code.slice(code.indexOf('function createPillWindow'), code.indexOf('const { x, y } = pillPositionFor(display);', code.indexOf('function createPillWindow')));
    expect(boot).toMatch(/screen\.getDisplayNearestPoint\(screen\.getCursorScreenPoint\(\)\)/);
    expect(boot).toMatch(/store\.delete\('pillDisplayId'\)/);
    expect(boot).not.toMatch(/store\.get\('pillDisplayId'\)/);
  });

  it('the tracker hops on every tick with the pill at rest and more than one screen', () => {
    expect(code.replace(/\s+/g, '')).toContain('if(collapsed&&screen.getAllDisplays().length>1){');
  });
});
