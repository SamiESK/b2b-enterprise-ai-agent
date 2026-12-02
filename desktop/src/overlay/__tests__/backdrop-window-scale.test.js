import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const FACADE = path.join(DESKTOP, 'native', 'qm-backdrop', 'index.js');

const STUB = `
const calls = () => (globalThis.__qmBackdropCalls = globalThis.__qmBackdropCalls || []);
const win = () => globalThis.__qmBackdropWindow;
const m = () => ({ ok: true, valid: true, clientW: win().clientW, clientH: win().clientH, dpi: win().dpi, scale: win().dpi / 96 });
module.exports = {
  capabilities: () => ({ buildOk: true, logicalGeometry: true, animatesCornerRadius: false }),
  shapeApiVersion: () => 2,
  attach: (h, o) => { calls().push(['attach', o.shape]); return m(); },
  setMaterial: () => ({ ok: true }),
  setShape: (h, s, o) => { calls().push(['setShape', s, o]); return m(); },
  animateShape: (h, p) => { calls().push(['animateShape', p]); return m(); },
  reassert: () => ({ ok: true }),
  metrics: () => m(),
  detach: () => ({ ok: true }),
  detachAll: () => ({ ok: true }),
};
`;

let dir;
let origPlatform;
let backdrop;
let nextId = 1;

function fakeWindow({ dipW = 300, dipH = 300, clientW, clientH, dpi }) {
  globalThis.__qmBackdropWindow = { clientW, clientH, dpi };
  const id = nextId++;
  const handle = Buffer.alloc(8);
  handle.writeUInt32LE(0x1000 + id, 0);
  return {
    id,
    getNativeWindowHandle: () => handle,
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 400, y: 600, width: dipW, height: dipH }),
    on: () => {},
    removeListener: () => {},
  };
}

const sent = (kind) => (globalThis.__qmBackdropCalls || []).filter((c) => c[0] === kind).map((c) => c.slice(1));
const last = (kind) => sent(kind).at(-1);
const round = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)));

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'qm-backdrop-scale-'));
  const bin = path.join(dir, 'stub.js');
  writeFileSync(bin, STUB, 'utf8');
  process.env.QM_BACKDROP_BINARY = bin;
  origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  delete require_.cache[require_.resolve(FACADE)];
  globalThis.__qmBackdropCalls = [];
  backdrop = require_(FACADE);
});

afterEach(() => {
  try { backdrop.detachAll(); } catch { }
  delete require_.cache[require_.resolve(FACADE)];
  Object.defineProperty(process, 'platform', origPlatform);
  delete process.env.QM_BACKDROP_BINARY;
  delete globalThis.__qmBackdropCalls;
  delete globalThis.__qmBackdropWindow;
  rmSync(dir, { recursive: true, force: true });
});

const HOVER_GLASS = { x: 83, y: 245, w: 134, h: 48, radius: 24 };

describe('the glass is drawn at the scale the window really has', () => {
  it('Text size 117% on a 100% display: every number is drawn at 1.17 (the tester\'s window)', () => {
    const win = fakeWindow({ clientW: 351, clientH: 351, dpi: 96 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    backdrop.setShape(win, HOVER_GLASS);
    expect(round(last('setShape')[0])).toEqual({ x: 97.11, y: 286.65, w: 156.78, h: 56.16, radius: 28.08 });
    expect(last('setShape')[1]).toEqual({ units: 'logical' });
  });

  it('a plain 125% or 150% display is left exactly as it was (the window and the DPI agree)', () => {
    for (const [clientW, dpi] of [[375, 120], [450, 144], [300, 96]]) {
      globalThis.__qmBackdropCalls = [];
      const win = fakeWindow({ clientW, clientH: clientW, dpi });
      backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
      backdrop.setShape(win, HOVER_GLASS);
      expect(last('setShape')[0]).toEqual(HOVER_GLASS);
    }
  });

  it('Text size on a scaled display: the part Windows\' DPI does not cover (150% x 120% = 1.8 over 1.5)', () => {
    const win = fakeWindow({ clientW: 540, clientH: 540, dpi: 144 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    backdrop.setShape(win, HOVER_GLASS);
    expect(round(last('setShape')[0])).toEqual({ x: 99.6, y: 294, w: 160.8, h: 57.6, radius: 28.8 });
  });

  it('the shape given at attach is redrawn at the window\'s scale too', () => {
    const win = fakeWindow({ clientW: 351, clientH: 351, dpi: 96 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    const shapes = [...sent('attach').map((c) => c[0]), ...sent('setShape').map((c) => c[0])];
    expect(round(shapes.at(-1))).toEqual({ x: 0, y: 0, radius: 18.72 });
  });

  it('key frames, the corner clip\'s frames and from/to are all drawn at that scale; their timing is not', () => {
    const win = fakeWindow({ clientW: 351, clientH: 351, dpi: 96 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    backdrop.animateShape(win, {
      ms: 300,
      frames: [{ at: 0, x: 124, y: 281, w: 52, h: 11, radius: 5.5 }, { at: 1, ...HOVER_GLASS, easing: 'linear' }],
      cornerFrames: [{ at: 0, x: 100, y: 260, w: 100, h: 40, radius: 20 }, { at: 1, x: 80, y: 240, w: 140, h: 56, radius: 28 }],
    });
    const p = round(last('animateShape')[0]);
    expect(p.frames[0]).toEqual({ at: 0, x: 145.08, y: 328.77, w: 60.84, h: 12.87, radius: 6.44 });
    expect(p.frames[1]).toEqual({ at: 1, x: 97.11, y: 286.65, w: 156.78, h: 56.16, radius: 28.08, easing: 'linear' });
    expect(p.cornerFrames[1]).toEqual({ at: 1, x: 93.6, y: 280.8, w: 163.8, h: 65.52, radius: 32.76 });
    expect(p.ms).toBe(300);

    globalThis.__qmBackdropCalls = [];
    backdrop.animateShape(win, { ms: 200, from: { x: 124, y: 281, w: 52, h: 11, radius: 5.5 }, to: HOVER_GLASS });
    const q = round(last('animateShape')[0]);
    expect(q.to).toEqual({ x: 97.11, y: 286.65, w: 156.78, h: 56.16, radius: 28.08 });
    expect(q.from).toEqual({ x: 145.08, y: 328.77, w: 60.84, h: 12.87, radius: 6.44 });
  });

  it('a percentage radius and an omitted size stay as they are: the native side resolves both against the pixel box', () => {
    const win = fakeWindow({ clientW: 351, clientH: 351, dpi: 96 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    backdrop.setShape(win, { x: 10, y: 0, radius: '50%' });
    expect(round(last('setShape')[0])).toEqual({ x: 11.7, y: 0, radius: '50%' });
    backdrop.setShape(win, { x: 0, y: 0, w: 100, h: 40, radius: { tl: 8, tr: '50%', bl: 0, br: 4 } });
    expect(round(last('setShape')[0])).toEqual({ x: 0, y: 0, w: 117, h: 46.8, radius: { tl: 9.36, tr: '50%', bl: 0, br: 4.68 } });
  });

  it('a window caught mid-resize (its two axes disagree) is drawn as asked rather than at a guessed scale', () => {
    const win = fakeWindow({ clientW: 351, clientH: 300, dpi: 96 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    backdrop.setShape(win, HOVER_GLASS);
    expect(last('setShape')[0]).toEqual(HOVER_GLASS);
  });

  it('the shape is remembered as written (DIPs), so a later redraw is not scaled twice', () => {
    const win = fakeWindow({ clientW: 351, clientH: 351, dpi: 96 });
    backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: 16 } });
    backdrop.setShape(win, HOVER_GLASS);
    backdrop.setShape(win, HOVER_GLASS);
    expect(round(last('setShape')[0])).toEqual({ x: 97.11, y: 286.65, w: 156.78, h: 56.16, radius: 28.08 });
  });
});

describe('windowScale: the pure rule', () => {
  it('is the window\'s pixels per DIP over the native DPI scale, 1 when they agree or when it cannot tell', () => {
    const { windowScale } = backdrop;
    expect(windowScale({ clientW: 351, clientH: 351, dpi: 96 }, { width: 300, height: 300 })).toBeCloseTo(1.17, 5);
    expect(windowScale({ clientW: 375, clientH: 375, dpi: 120 }, { width: 300, height: 300 })).toBe(1);
    expect(windowScale({ clientW: 301, clientH: 301, dpi: 96 }, { width: 300, height: 300 })).toBe(1);
    expect(windowScale(null, { width: 300, height: 300 })).toBe(1);
    expect(windowScale({ clientW: 0, clientH: 0, dpi: 96 }, { width: 300, height: 300 })).toBe(1);
    expect(windowScale({ clientW: 351, clientH: 351, dpi: 96 }, { width: 0, height: 0 })).toBe(1);
    expect(windowScale({ clientW: 3000, clientH: 3000, dpi: 96 }, { width: 300, height: 300 })).toBe(1);
  });
});
