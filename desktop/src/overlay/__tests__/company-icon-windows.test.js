// @vitest-environment node
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync, mkdtempSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import os from 'os';
import path from 'path';

// "The app icon has a black border around it … i do not want to see a black
// border around the app icon when on the bottom of the apps running like on
// windows, and on the running apps as a tray" (the owner, 2026-11-09). Both
// companies' builds logged "icon on #16181d, inset 16%": a light logo drawn on
// transparency, put on a near-black tile with 16% of it all round, for the
// taskbar and the tray as for the Mac. scripts/company-build.js now draws the
// Windows icon as the logo itself, every size at its size, in one .ico.
// The real makeArt, the real .ico, electron-builder's own converter.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const CB = require_(path.join(D, 'scripts', 'company-build.js'));
const { readIco } = require_(path.join(D, 'scripts', 'ico.js'));
const { decodePng, naiveShrink, over } = require_(path.join(HERE, 'fixtures', 'pngRaw.js'));
const { createCanvas } = require_('@napi-rs/canvas');
const PKG = JSON.parse(readFileSync(path.join(D, 'package.json'), 'utf8'));
const ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';

const LIGHT = [243, 243, 243]; // Windows 11's taskbar, light mode
const DARK = [32, 32, 32]; //    …and dark mode
const lin = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

const logo = (draw, w = 900, h = 400) => {
  const cv = createCanvas(w, h);
  draw(cv.getContext('2d'), w, h);
  return cv.toBuffer('image/png');
};
// The reported kind: a white mark and a "wordmark" on transparency, padded.
const WHITE = logo((x) => {
  x.fillStyle = '#ffffff';
  x.beginPath(); x.arc(200, 200, 110, 0, Math.PI * 2); x.fill();
  for (const [left, w] of [[360, 90], [480, 110], [620, 120]]) x.fillRect(left, 140, w, 120);
});
// A coloured mark that shows on both taskbars, and a dark one.
const BLUE = logo((x) => {
  x.fillStyle = '#4fc3f7';
  x.beginPath(); x.moveTo(400, 60); x.lineTo(680, 560); x.lineTo(120, 560); x.closePath(); x.fill();
}, 800, 640);
const NAVY = logo((x) => {
  x.fillStyle = '#1a2b4c';
  x.beginPath(); x.arc(300, 300, 220, 0, Math.PI * 2); x.fill();
  x.fillStyle = '#d33'; x.fillRect(250, 120, 100, 360);
}, 600, 600);
// A logo with its own background.
const SQUARE = logo((x, w, h) => { x.fillStyle = '#00bb55'; x.fillRect(0, 0, w, h); x.fillStyle = '#fff'; x.fillRect(150, 150, 212, 212); }, 512, 512);

const frameOf = (art, size) => decodePng(readIco(art.files['icon-win.ico']).find((f) => f.size === size).buf);
const pixels = ({ data }) => { const out = []; for (let i = 0; i < data.length; i += 4) out.push([data[i], data[i + 1], data[i + 2], data[i + 3]]); return out; };
// The extent of the pixels `keep` picks (by default anything visible).
const bounds = ({ width, height, data }, keep = (r, g, b, a) => a >= 26) => {
  let x0 = width, x1 = -1, y0 = height, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    if (!keep(data[i], data[i + 1], data[i + 2], data[i + 3])) continue;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return { w: x1 - x0 + 1, h: y1 - y0 + 1 };
};
const whiteOnly = (r, g, b, a) => a >= 128 && lum([r, g, b]) > 0.8;

let white, blue, navy, square;
beforeAll(async () => {
  [white, blue, navy, square] = await Promise.all([WHITE, BLUE, NAVY, SQUARE].map((l) => CB.makeArt(l)));
});

describe('a light logo on transparency, the reported kind: no tile on Windows', () => {
  it('the logo is the icon: not one solid dark pixel in the taskbar and tray picture', () => {
    // The tile was #16181d, solid, all round the logo: thousands of these.
    const solidDark = (pic) => pixels(pic).filter(([r, g, b, a]) => a >= 230 && lum([r, g, b]) < 0.5).length;
    expect(solidDark(decodePng(white.files['icon-win.png'])), 'icon-win.png').toBe(0);
    for (const size of [256, 32, 24, 16]) expect(solidDark(frameOf(white, size)), `${size}px`).toBe(0);
    expect(white.winPlan.tile).toBe(false);
  });

  it('as large as the frame allows: its empty margin trimmed (the tile kept it to 64% of the width)', () => {
    // the logo's own (white) pixels: 64% of the picture on its tile, 88% now
    expect(bounds(decodePng(white.files['icon-win.png']), whiteOnly).w / 512, 'icon-win.png').toBeGreaterThanOrEqual(0.85);
    for (const size of [16, 24, 32, 256]) {
      expect(bounds(frameOf(white, size)).w / size, `${size}px`).toBeGreaterThanOrEqual(0.85);
    }
  });

  it('still seen on a light taskbar (a thin edge that follows its shape), and on a dark one nothing but the logo', () => {
    expect(white.winPlan).toEqual({ tile: false, edge: '#202020', for: 'light' }); // the dark taskbar's colour
    for (const size of [16, 20, 24, 32, 36]) {
      const f = frameOf(white, size);
      // On the light taskbar the shape is there: a white logo alone is not (contrast 1.1).
      const onLight = over(f, LIGHT);
      expect(Math.max(...onLight.map((p) => contrast(p, LIGHT))), `${size}px on light`).toBeGreaterThanOrEqual(2);
      // On the dark taskbar the edge is that taskbar's own colour: no pixel is
      // darker than the taskbar (a black edge left a faint ring there).
      const onDark = over(f, DARK);
      const ring = onDark.filter((p) => lum(p) < lum(DARK) && contrast(p, DARK) > 1.02);
      expect(ring.length, `${size}px on dark`).toBe(0);
    }
  });

  it('Windows shrinking a frame its own way puts no dark ring back: invisible pixels carry the logo\'s colour', () => {
    // The light-blue mark has no edge, so any darkness at its rim is a fringe.
    expect(blue.winPlan).toEqual({ tile: false, edge: null });
    const big = frameOf(blue, 256);
    const logoLum = lum([0x4f, 0xc3, 0xf7]);
    for (const size of [30, 24, 20]) { // sizes Windows may derive itself
      const onLight = over(naiveShrink(big, size), LIGHT);
      const darker = onLight.filter((p) => lum(p) < Math.min(logoLum, lum(LIGHT)) - 0.04);
      expect(darker.length, `${size}px`).toBe(0);
    }
    // …because a transparent pixel next to the logo is stored in its colour, not black.
    const f = frameOf(blue, 32);
    const px = pixels(f);
    const rim = px.filter(([, , , a], i) => a === 0 && [-1, 1, -32, 32].some((d) => px[i + d] && px[i + d][3] > 0));
    expect(rim.length).toBeGreaterThan(0);
    for (const [r, g, b] of rim) expect(Math.abs(r - 0x4f) + Math.abs(g - 0xc3) + Math.abs(b - 0xf7)).toBeLessThan(60);
  });
});

describe('other logos', () => {
  it('a dark logo gets the light edge, which only a dark taskbar shows', () => {
    expect(navy.winPlan).toEqual({ tile: false, edge: '#f3f3f3', for: 'dark' }); // the light taskbar's colour
    for (const size of [16, 24, 32]) {
      // On a light taskbar a white edge could only show as pixels lighter than it.
      const onLight = over(frameOf(navy, size), LIGHT);
      expect(onLight.filter((p) => lum(p) > lum(LIGHT) && contrast(p, LIGHT) > 1.02).length, `${size}px`).toBe(0);
      // On a dark one the navy disc has its outline.
      const onDark = over(frameOf(navy, size), DARK);
      expect(Math.max(...onDark.map((p) => contrast(p, DARK))), `${size}px`).toBeGreaterThanOrEqual(2);
    }
  });

  it('a logo with its own background keeps it as its tile, as before', () => {
    expect(square.winPlan).toMatchObject({ tile: true, background: '#00bb55', inset: 0 });
    const f = frameOf(square, 256);
    const at = (x, y) => Array.from(f.data.slice((y * 256 + x) * 4, (y * 256 + x) * 4 + 4));
    expect(at(30, 128)).toEqual([0, 187, 85, 255]); // its own green out to the tile's edge
    expect(at(1, 1)[3]).toBe(0); // the corner rounded off
  });
});

describe('the .ico, end to end', () => {
  it('every size the tray and the taskbar ask for at 100 to 200%, each drawn at its size', () => {
    const frames = readIco(white.files['icon-win.ico']);
    expect(frames.map((f) => f.size)).toEqual(CB.WIN_ICO_SIZES);
    for (const s of [16, 20, 24, 30, 32, 36, 40, 48, 64, 256]) expect(CB.WIN_ICO_SIZES).toContain(s);
    for (const f of frames) {
      expect(f.png && f.bpp === 32).toBe(true);
      const d = decodePng(f.buf);
      expect([d.width, d.height]).toEqual([f.size, f.size]);
    }
  });

  it('electron-builder takes it as it is for the exe (it made a one-picture .ico from the PNG before)', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-company-ico-'));
    const file = path.join(dir, 'icon-win.ico');
    writeFileSync(file, white.files['icon-win.ico']);
    const bin = require_('app-builder-bin').appBuilderPath;
    const out = JSON.parse(execFileSync(bin, ['icon', '--format', 'ico', '--root', dir, '--input', file, '--out', path.join(dir, 'out')], { encoding: 'utf8' }));
    expect(out.isFallback).toBe(false);
    expect(readFileSync(out.icons[0].file).equals(white.files['icon-win.ico'])).toBe(true);
  });

  it('the build config names it for the exe and ships it beside the app for the tray', () => {
    const c = CB.companyConfig(PKG.build, { companyId: ID, name: 'Acme' });
    expect(c.win.icon).toBe('build/company/icon-win.ico');
    expect(c.win.extraResources).toEqual(expect.arrayContaining([
      { from: 'build/company/icon-win.png', to: 'company-icon.png' },
      { from: 'build/company/icon-win.ico', to: 'company-icon.ico' },
    ]));
    // the Mac keeps Apple's tile (macOS draws every app icon on one)
    expect(c.mac.icon).toBe('build/company/icon-mac.png');
  });
});

describe('the tray takes the .ico as it is', () => {
  const B = require_(path.join(D, 'lib', 'brand.js'));
  const E = require_(path.join(D, 'lib', 'edition.js'));

  it('a company build finds company-icon.ico beside its company file; an older build has none', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-ed-ico-'));
    writeFileSync(path.join(dir, 'company.json'), JSON.stringify({ companyId: ID, name: 'Acme' }));
    expect(E.detect({ env: {}, resourcesPath: dir }).company.icoFile).toBe(null);
    writeFileSync(path.join(dir, 'company-icon.ico'), white.files['icon-win.ico']);
    const ed = E.detect({ env: {}, resourcesPath: dir });
    expect(ed.company.icoFile).toBe(path.join(dir, 'company-icon.ico'));
    B._reset({ edition: ed });
    expect(B.appIco()).toBe(path.join(dir, 'company-icon.ico'));
    B._reset();
    expect(B.appIco()).toBe(null); // QuickMind's own app: its own tray icon
  });

  it('createTray hands Windows the path (it picks the size for the screen\'s scaling), the older PNG only without one', () => {
    const src = readFileSync(path.join(D, 'lib', 'windowManager.js'), 'utf8');
    const tray = src.slice(src.indexOf('function createTray('), src.indexOf('function activateOverlay('));
    expect(tray).toMatch(/const ico = _brand\.appIco\(\);/);
    expect(tray).toMatch(/new Tray\(ico \|\| \(/);
    expect(tray).toMatch(/const own = ico \? null : _brand\.appImage\(null\);/);
  });
});
