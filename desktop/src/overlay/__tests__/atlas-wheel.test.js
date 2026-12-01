/**
 * The memory map and the wheel. 2026-10-22: "moving two fingers around
 * rotates it, two fingers apart and together zooms in". 2026-10-24: "if I
 * have a mouse and I use the mouse wheel, it won't zoom".
 *
 * Three clicks of a mouse wheel on a Mac zoomed it 1.4%: the zoom went by
 * the pixel, and Chrome on a Mac sends a click as 4 px against Windows' 100.
 * In a zoomed window (the app zooms its UI on large displays) a click was not
 * a whole 120 any more, so a mouse wheel turned the map instead, on a Mac
 * and on Windows; a smooth (high-resolution) Windows wheel always did.
 *
 * The events below are built the way Chromium builds them:
 * web_input_event_builders_mac.mm and _win.cc, the ui ScrollEvent of a
 * Windows precision touchpad, touchpad_pinch_event_queue.cc; blink's
 * wheel_event.cc divides deltaY and wheelDeltaY by the window's zoom and
 * truncates wheelDeltaY to a whole number. Scrolling down; z = the zoom.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { wheelGesture, wheelNotches, createWheelReader, wheelStep } from '../atlas-canvas.js';

const trunc = Math.trunc;
const SLOW_CLICK = 0.100006103515625;   // macOS: a slow click is 0.1 line, in 16.16 fixed point
const macClick = (z = 1, lines = SLOW_CLICK) => ({ deltaY: 40 * lines / z, wheelDeltaY: -trunc(120 / z) });
const macPad = (px, z = 1) => ({ deltaY: px / z, wheelDeltaY: -trunc(3 * px / z) });
const winWheel = (units = 120, z = 1, lines = 3) => ({ deltaY: (units / 120) * lines * (100 / 3) / z, wheelDeltaY: -trunc(units / z) });
const winPad = (px, z = 1) => ({ deltaY: px / z, wheelDeltaY: -trunc(px / z) });
const pinch = (scale, z = 1) => ({ ctrlKey: true, deltaY: -100 * Math.log(scale) / z, wheelDeltaY: trunc((scale > 1 ? 120 : -120) / z) });

const every = (ms, list, t0 = 1000) => list.map((ev, i) => ({ ...ev, t: t0 + i * ms }));
const times = (n, make) => Array.from({ length: n }, make);
const SWIPE = [1, 2, 3, 5, 7, 9, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 36, 30, 24, 18, 12, 8, 5, 3, 1];
const FLICK = [10, 16, 24, 30, 30, 24, 16, 10, 6, 3];   // starts fast
const SPIN = [0.1, 0.1, 0.3, 0.7, 1.0, 1.6, 2.4, 1.2, 0.5].map((l) => l * 1.00006103515625);

/** The map's onWheel without the DOM: the reader, its 40 ms flush, wheelStep. */
function play(events, { mac }) {
  const reader = createWheelReader({ mac });
  let view = { yaw: 0, pitch: 0, zoom: 1 };
  let flushAt = null;
  for (const e of events) {
    if (flushAt != null && flushAt <= e.t) { view = wheelStep(view, reader.flush()); flushAt = null; }
    view = wheelStep(view, reader.read(e, e.t));
    flushAt = e.t + 40;
  }
  if (flushAt != null) view = wheelStep(view, reader.flush());
  return view;
}

const CLICKS_3 = Math.exp(-0.36);   // three clicks out, about 11% each

describe('a mouse wheel zooms the map', () => {
  it('about 11% a click, on a Mac as on Windows', () => {
    const mac = play(every(150, times(3, () => macClick())), { mac: true });
    expect(mac.zoom).toBeCloseTo(CLICKS_3, 3);
    expect(mac.pitch).toBe(0);
    const win = play(every(150, times(3, () => winWheel())), { mac: false });
    expect(win.zoom).toBeCloseTo(CLICKS_3, 3);
    expect(win.pitch).toBe(0);
  });

  it('in a zoomed window too, never turning it', () => {
    for (const [mac, click] of [[true, () => macClick(1.2)], [true, () => macClick(0.8)], [false, () => winWheel(120, 1.25)], [false, () => winWheel(120, 1.1)]]) {
      const v = play(every(150, times(3, click)), { mac });
      expect(v.zoom).toBeLessThan(0.78);
      expect(v.zoom).toBeGreaterThan(0.6);
      expect(v.pitch).toBe(0);
    }
  });

  it('a Mac wheel spun fast zooms all the way, never turning it', () => {
    for (const z of [1, 1.2]) {
      const v = play(every(25, SPIN.map((l) => macClick(z, l))), { mac: true });
      expect(v.zoom).toBeLessThan(0.4 + 0.11);   // nine clicks: down to the floor
      expect(v.pitch).toBe(0);
    }
  });

  it('a smooth (high-resolution) Windows wheel zooms by its parts of a click', () => {
    for (const [ms, z] of [[16, 1], [7, 1], [16, 1.25]]) {
      const v = play(every(ms, times(8, () => winWheel(15, z))), { mac: false });   // one click in 8 parts
      expect(v.zoom).toBeLessThan(0.93);
      expect(v.pitch).toBe(0);
    }
    // one part alone zooms at once: its ratio is a wheel's
    expect(createWheelReader({ mac: false }).read(winWheel(15), 1000).map((m) => m.kind)).toEqual(['zoom']);
  });

  it('a Windows step nothing tells waits 40 ms; a quick, small follow-up makes it fingers', () => {
    const lone = createWheelReader({ mac: false });
    expect(lone.read({ deltaY: 25 }, 1000)).toEqual([]);
    expect(lone.flush().map((m) => m.kind)).toEqual(['zoom']);
    const pair = createWheelReader({ mac: false });
    expect(pair.read({ deltaY: 6 }, 1000)).toEqual([]);
    expect(pair.read({ deltaY: 8 }, 1016).map((m) => m.kind)).toEqual(['turn', 'turn']);
    expect(pair.flush()).toEqual([]);
  });

  it('Windows clicks set to scroll 5 lines still zoom by the click', () => {
    const v = play(every(150, times(3, () => winWheel(120, 1, 5))), { mac: false });
    expect(v.zoom).toBeCloseTo(CLICKS_3, 3);
  });

  it('Ctrl with a Windows wheel zooms by the click, not as a pinch (it jumped 2.7× a click)', () => {
    const v = play(every(150, times(3, () => ({ ...winWheel(), ctrlKey: true }))), { mac: false });
    expect(v.zoom).toBeCloseTo(CLICKS_3, 3);
  });

  it('a wheel right after a trackpad zooms at once', () => {
    const momentum = every(16, [20, 16, 12, 8, 5, 3, 2, 1].map((px) => macPad(px)));
    const clicks = every(150, times(3, () => macClick()), 1212);   // within the trackpad's 400 ms
    const v = play([...momentum, ...clicks], { mac: true });
    expect(v.zoom).toBeCloseTo(CLICKS_3, 3);
  });
});

describe('fingers still turn it, and a pinch still zooms', () => {
  it('a two-finger swipe turns it, slow or fast, at any window zoom', () => {
    for (const [mac, pad, z] of [[true, macPad, 1], [true, macPad, 1.2], [true, macPad, 0.8], [false, winPad, 1], [false, winPad, 1.25]]) {
      for (const strokes of [SWIPE, FLICK]) {
        const v = play(every(16, strokes.map((px) => pad(px, z))), { mac });
        expect(v.zoom).toBe(1);
        expect(v.pitch).toBeLessThan(-0.5);
      }
    }
  });

  it('a pinch zooms by its own small steps', () => {
    for (const [mac, z] of [[true, 1], [true, 1.2], [false, 1], [false, 1.25]]) {
      const v = play(every(16, times(10, () => pinch(1.04, z))), { mac });
      expect(v.zoom).toBeCloseTo(Math.exp(10 * 100 * Math.log(1.04) / z * 0.01), 3);
      expect(v.pitch).toBe(0);
    }
  });
});

describe('one event at a time', () => {
  it('what each says alone', () => {
    const mac = { mac: true }, win = { mac: false };
    expect(wheelGesture(macClick(), mac)).toBe('zoom');
    expect(wheelGesture(macClick(1.2), mac)).toBe('zoom');
    expect(wheelGesture(macClick(1, 2.4), mac)).toBe('zoom');   // a click sped up: deltaY grows, wheelDeltaY stays one click
    expect(wheelGesture(macPad(6), mac)).toBe('turn');
    expect(wheelGesture(macPad(2, 1.2), mac)).toBe('turn');
    expect(wheelGesture(macPad(30), mac)).toBe(null);           // as big as a click: the gesture decides
    expect(wheelGesture({ deltaX: -4, deltaY: 0.5, wheelDeltaY: -1 }, mac)).toBe('turn');
    expect(wheelGesture(winWheel(), win)).toBe('zoom');
    expect(wheelGesture(winWheel(120, 1.25), win)).toBe('zoom');
    expect(wheelGesture(winWheel(15), win)).toBe('zoom');
    expect(wheelGesture(winWheel(120, 1.25, 5), win)).toBe('zoom');
    expect(wheelGesture(winPad(7), win)).toBe('turn');
    expect(wheelGesture(winPad(120), win)).toBe('turn');        // a whole 120 px step is still fingers
    expect(wheelGesture(pinch(1.04), win)).toBe('zoom');
    expect(wheelGesture({ deltaY: 3, deltaMode: 1 }, win)).toBe('zoom');
  });

  it('a click counts as one, whatever the platform', () => {
    expect(wheelNotches(macClick())).toBe(1);
    expect(wheelNotches(winWheel())).toBe(1);
    expect(wheelNotches(winWheel(120, 1, 5))).toBe(1);
    expect(wheelNotches(winWheel(15))).toBe(0.125);
    expect(wheelNotches({ deltaY: 3, deltaMode: 1 })).toBe(1);
    expect(wheelNotches({ deltaY: 1, deltaMode: 2 })).toBe(1);
    expect(wheelNotches({ deltaY: 4.000244140625 })).toBe(1);
    expect(wheelNotches({ deltaY: 100 })).toBe(1);
  });
});

describe('the map wires it in', () => {
  const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const js = readFileSync(path.join(D, 'src', 'overlay', 'atlas-canvas.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const onWheel = js.slice(js.indexOf('function onWheel(e)'), js.indexOf('const onPointerEnter'));

  it('reads each event with the platform, holds an unclear one 40 ms, and stops the timer on teardown', () => {
    expect(js).toMatch(/const wheel = createWheelReader\(\{ mac: window\.electronAPI\?\.platform === 'darwin' \}\);/);
    expect(js).toMatch(/\(\{ yaw, pitch, zoom \} = wheelStep\(\{ yaw, pitch, zoom \}, moves\)\);/);
    expect(onWheel).toMatch(/e\.preventDefault\(\);/);   // never the page's own zoom or scroll
    expect(onWheel).toMatch(/applyWheel\(wheel\.read\(e, e\.timeStamp \|\| performance\.now\(\)\)\);/);
    expect(onWheel).toMatch(/wheelHold = setTimeout\(\(\) => applyWheel\(wheel\.flush\(\)\), 40\);/);
    expect(js).toMatch(/canvasEl\.removeEventListener\('wheel', onWheel\);\s*clearTimeout\(wheelHold\);/);
  });
});
