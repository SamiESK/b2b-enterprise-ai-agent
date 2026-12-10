import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');

describe('the overlay and the strip are the same glass', () => {
  const WM = read('lib', 'windowManager.js');

  it('Windows: one tint constant, used by every WCA apply site', () => {
    expect(WM).toMatch(/const wcaTint = \(\) => backdrop\.wcaGradientColor\(\);/);
    const uses = WM.match(/GradientColor: wcaTint\(\)/g) || [];
    expect(uses.length, 'strip + overlay(Win11) + overlay(Win10)').toBe(3);
    expect(WM, 'no lingering 0xAD0E0E12 anywhere').not.toMatch(/0xAD0E0E12/);
  });

  it('macOS: the overlay wears the strip\'s tint, at a full window\'s opacity', () => {
    const stripTok = read('css', 'strip', '01-tokens.css');
    const overlayTok = read('css', 'overlay', '01-tokens.css');
    const parse = (m) => {
      const p = m[1].replace(/\s+/g, '').match(/rgba\((\d+),(\d+),(\d+),([\d.]+)\)/);
      return { rgb: `${p[1]},${p[2]},${p[3]}`, a: Number(p[4]) };
    };
    const stripVal = /\[data-platform=darwin\]\s*\{\s*--bg:\s*(rgba\([^)]*\))/.exec(stripTok);
    expect(stripVal, 'strip declares a darwin --bg').toBeTruthy();
    const overlayVal = /\[data-platform=darwin\]\s*\{[\s\S]*?--bg-base:\s*(rgba\([^;]*\))/.exec(overlayTok);
    expect(overlayVal, 'overlay declares a darwin --bg-base').toBeTruthy();
    const alphaVar = /\[data-platform=darwin\]\s*\{[\s\S]*?--bg-alpha:\s*([\d.]+)/.exec(overlayTok);
    if (/var\(--bg-alpha\)/.test(overlayVal[1])) {
      expect(alphaVar, 'darwin --bg-base uses var(--bg-alpha) but no --bg-alpha is declared').toBeTruthy();
      overlayVal[1] = overlayVal[1].replace('var(--bg-alpha)', alphaVar[1]);
    }
    const strip = parse(stripVal), overlay = parse(overlayVal);

    expect(overlay.rgb, 'the two windows must be the same colour').toBe(strip.rgb);
    expect(overlay.a, 'a full window cannot transmit as much as a 300px capsule')
      .toBeGreaterThan(strip.a);
    expect(overlay.a).toBeGreaterThanOrEqual(0.80);
  });

  it('Windows: the overlay paints the same CSS layer the strip does', () => {
    const stripTok = read('css', 'strip', '01-tokens.css');
    const overlayTok = read('css', 'overlay', '01-tokens.css');
    const norm = (v) => v.replace(/\s+/g, '');
    const stripBase = /--bg:\s*(rgba\([^)]*\))/.exec(stripTok);
    expect(stripBase, 'strip declares a base --bg').toBeTruthy();
    const winBase = /\[data-platform=win32\]\s*\{\s*--bg-base:\s*(rgba\([^;]*\)|transparent);/.exec(overlayTok);
    expect(winBase, 'overlay declares a win32 --bg-base').toBeTruthy();
    const atDefault = winBase[1].replace(/var\(--qm-win-shade,\s*([\d.]+)\)/, '$1');
    expect(norm(atDefault), 'win32 --bg-base must equal the strip\'s base --bg')
      .toBe(norm(stripBase[1]));
  });

  it('neither window double-blurs on Windows — DWM already did it', () => {
    const overlayTok = read('css', 'overlay', '01-tokens.css').replace(/\s+/g, '');
    expect(overlayTok).toContain('[data-platform=win32].app{backdrop-filter:none;');
    expect(read('css', 'strip', '02-layout.css').slice(
      read('css', 'strip', '02-layout.css').indexOf('.strip {'),
      read('css', 'strip', '02-layout.css').indexOf('.strip::before'),
    )).not.toMatch(/backdrop-filter/);
  });
});

describe('the no-glass fallback is the same material, only denser', () => {
  const stripTok = read('css', 'strip', '01-tokens.css');
  const rgb = (v) => v.replace(/\s+/g, '').replace(/^rgba?\(/, '').split(',').slice(0, 3).join(',');
  const alpha = (v) => parseFloat(v.replace(/\s+/g, '').replace(/^rgba?\(/, '').split(',')[3] ?? '1');

  const pair = (scope) => {
    const block = scope === 'base'
      ? stripTok.slice(0, stripTok.indexOf('[data-platform=darwin]'))
      : /\[data-platform=darwin\]\s*\{([^}]*)\}/.exec(stripTok)?.[1] || '';
    return {
      bg: /--bg:\s*(rgba\([^)]*\))/.exec(block)?.[1],
      solid: /--bg-solid:\s*(rgba\([^)]*\))/.exec(block)?.[1],
    };
  };

  for (const scope of ['base', 'darwin']) {
    it(`${scope}: --bg-solid shares --bg's colour and only raises the alpha`, () => {
      const { bg, solid } = pair(scope);
      expect(bg, `${scope} declares --bg`).toBeTruthy();
      expect(solid, `${scope} declares --bg-solid`).toBeTruthy();
      expect(rgb(solid), 'same colour as the glass tint').toBe(rgb(bg));
      expect(alpha(solid), 'denser, so it reads over a bare desktop').toBeGreaterThan(alpha(bg));
    });
  }

  it('the fallback rule reads the token instead of restating a colour', () => {
    const morph = read('css', 'surface-morph.css');
    const rule = /body:not\(\.qm-glass\)[^{]*\{([^}]*)\}/.exec(morph);
    expect(rule, 'the no-glass rule still exists').toBeTruthy();
    expect(rule[1]).toMatch(/var\(--bg-solid\)/);
    expect(rule[1], 'no literal to drift from the token').not.toMatch(/rgba?\(/);
  });

  it('and that literal is gone from every stylesheet', () => {
    for (const f of ['css/surface-morph.css', 'css/strip/01-tokens.css', 'css/strip/02-layout.css']) {
      const css = read(...f.split('/')).replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css, `${f} still names the old fallback colour`).not.toMatch(/rgba\(\s*26\s*,\s*26\s*,\s*32/);
    }
  });
});

describe('Windows: both engines wear the same tint', () => {
  const require_ = createRequire(import.meta.url);
  const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const bd = require_(path.join(DESKTOP, 'lib', 'backdrop.js'));

  it('packs the tint into the ABGR word WCA actually wants', () => {
    const t = { r: 0x18, g: 0x14, b: 0x14, a: 0x59 / 255 };
    expect(bd.wcaGradientColor(t) >>> 0).toBe(0x59141418);
    expect(bd.wcaGradientColor({ r: 255, g: 0, b: 0, a: 1 }) >>> 0).toBe(0xff0000ff);
    expect(bd.wcaGradientColor({ r: 0, g: 0, b: 255, a: 1 }) >>> 0).toBe(0xffff0000);
  });

  it('the composition tint IS the main window’s WCA tint', () => {
    expect(bd.wcaGradientColor() >>> 0).toBe(0x59141418);
  });

  it('windowManager derives its constant instead of restating it', () => {
    const wm = read('lib', 'windowManager.js');
    expect(wm).toMatch(/const wcaTint = \(\) => backdrop\.wcaGradientColor\(\)/);
    expect(wm, 'no literal left to drift').not.toMatch(/wcaTint\s*=\s*\(\)\s*=>\s*0x/);
  });

  it('and the old strip-only tint is gone', () => {
    const b = read('lib', 'backdrop.js').replace(/\/\*[\s\S]*?\*\//g, '');
    const decl = /let _glassTint = [^;]*;/.exec(b);
    expect(decl, '_glassTint is declared').toBeTruthy();
    expect(decl[0], 'the 0.62 default was the difference').not.toMatch(/0\.62/);
  });
});
