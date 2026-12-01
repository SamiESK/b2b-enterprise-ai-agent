import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

// ── One material, two windows ────────────────────────────────────────────────
//
// "I noticed that the mini strip has a different color than the main app."
//
// It did, on both platforms, and the difference was density rather than hue:
//
//   Windows   strip  rgba(20,20,24, 0.35)   overlay  rgba(14,14,18, 0.68)
//   macOS     strip  rgba(18,18,18, 0.52)   overlay  rgba(14,14,18, 0.55)
//
// Acrylic at 0.35 lets the desktop through as texture; at 0.68 it is paint.
// That is what made the overlay read as a flat panel beside the strip's glass,
// and it is why matching the hue alone would not have fixed what the eye saw.
//
// The values are now shared — one constant on Windows, and pinned across the
// two stylesheets on macOS, because two files cannot share a custom property.
// A drift here is invisible in code review and obvious on screen.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');

describe('the overlay and the strip are the same glass', () => {
  const WM = read('lib', 'windowManager.js');

  it('Windows: one tint constant, used by every WCA apply site', () => {
    // The value lives in backdrop.js now — the composition engine needs the
    // same colour, and a literal here was one of the two that drifted. The
    // packing itself is asserted at the bottom of this file.
    // CALLED, not cached: the Settings glass slider moves the alpha at runtime,
    // and a value captured at module load would leave this path painting the
    // old colour while the composition path painted the new one.
    expect(WM).toMatch(/const wcaTint = \(\) => backdrop\.wcaGradientColor\(\);/);
    // Both windows go through it: the strip's apply, and the overlay's two
    // (Win11 native path + Win10 legacy path).
    const uses = WM.match(/GradientColor: wcaTint\(\)/g) || [];
    expect(uses.length, 'strip + overlay(Win11) + overlay(Win10)').toBe(3);
    // The overlay's old, denser tint is gone entirely — including from prose,
    // where a stale value is a trap for the next reader.
    expect(WM, 'no lingering 0xAD0E0E12 anywhere').not.toMatch(/0xAD0E0E12/);
  });

  /**
   * SAME HUE, DIFFERENT AMOUNT — and the difference is the point.
   *
   * This used to demand the two values be IDENTICAL, and that is what put
   * rgba(18,18,18,0.52) on the overlay: 48% transmission. On a 300px capsule
   * over a small patch of desktop that is a material. On a full window it is
   * the entire wallpaper averaged across every surface in the product — the
   * app went teal, and eight builds of fixes looked everywhere but here.
   *
   * So the tint still has to match (they are one product) and the overlay is
   * required to be MORE opaque than the strip (it covers vastly more desktop).
   */
  it('macOS: the overlay wears the strip\'s tint, at a full window\'s opacity', () => {
    const stripTok = read('css', 'strip', '01-tokens.css');
    const overlayTok = read('css', 'overlay', '01-tokens.css');
    const parse = (m) => {
      const p = m[1].replace(/\s+/g, '').match(/rgba\((\d+),(\d+),(\d+),([\d.]+)\)/);
      return { rgb: `${p[1]},${p[2]},${p[3]}`, a: Number(p[4]) };
    };
    const stripVal = /\[data-platform=darwin\]\s*\{\s*--bg:\s*(rgba\([^)]*\))/.exec(stripTok);
    expect(stripVal, 'strip declares a darwin --bg').toBeTruthy();
    // The overlay's darwin --bg-base carries its alpha as var(--bg-alpha) —
    // one number, declared beside it, so the fullscreen rule can derive from
    // the same value the slider writes. Resolve it here rather than relaxing
    // the assertion: the parity claim is about the resolved colour.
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
    // …and enough that a wallpaper cannot wash it. Alpha is the ONLY control on
    // this path — a CSS filter cannot reach the vibrancy (see 01-tokens.css) —
    // so the floor has to be carried here rather than compensated elsewhere.
    expect(overlay.a).toBeGreaterThanOrEqual(0.80);
  });

  it('Windows: the overlay paints the same CSS layer the strip does', () => {
    // Acrylic is only HALF the colour on Windows. The strip is acrylic plus
    // `.strip { background: var(--bg) }`; the overlay was acrylic and nothing
    // else, one fewer 30% layer — which is why it still read lighter after the
    // acrylic tints were unified. Compare the two files rather than restating
    // the number, so the assertion is "they agree", not "they are 24,24,27".
    const stripTok = read('css', 'strip', '01-tokens.css');
    const overlayTok = read('css', 'overlay', '01-tokens.css');
    const norm = (v) => v.replace(/\s+/g, '');
    // The strip's BASE --bg (its darwin override is a separate rule).
    const stripBase = /--bg:\s*(rgba\([^)]*\))/.exec(stripTok);
    expect(stripBase, 'strip declares a base --bg').toBeTruthy();
    const winBase = /\[data-platform=win32\]\s*\{\s*--bg-base:\s*(rgba\([^)]*\)|transparent)/.exec(overlayTok);
    expect(winBase, 'overlay declares a win32 --bg-base').toBeTruthy();
    expect(norm(winBase[1]), 'win32 --bg-base must equal the strip\'s base --bg')
      .toBe(norm(stripBase[1]));
  });

  it('neither window double-blurs on Windows — DWM already did it', () => {
    // The CSS layer is a TINT, not a second blur. Stacking backdrop-filter on
    // top of WCA acrylic is the double-glass bug this app has already fixed
    // once (task 20).
    const overlayTok = read('css', 'overlay', '01-tokens.css').replace(/\s+/g, '');
    expect(overlayTok).toContain('[data-platform=win32].app{backdrop-filter:none;');
    expect(read('css', 'strip', '02-layout.css').slice(
      read('css', 'strip', '02-layout.css').indexOf('.strip {'),
      read('css', 'strip', '02-layout.css').indexOf('.strip::before'),
    )).not.toMatch(/backdrop-filter/);
  });
});

// ── …AND THE SAME MATERIAL WHEN THERE IS NO GLASS ────────────────────────────
//
// The report came back a second time. The tints above were still in agreement —
// what was not was the fallback the strip paints when the renderer has not been
// told the glass is live:
//
//     body:not(.qm-glass) .surface > .strip.layer { background: rgba(26,26,32,.88) }
//
// A literal, at a hue matching neither platform's --bg nor the overlay's
// --bg-base, and at a specificity of (0,4,1) that beats `.strip`'s (0,1,0). The
// overlay has no fallback at all, so it never darkens. Whenever that flag was
// missing — and windowManager carries a comment about exactly how it goes
// missing on a first expand — the strip was not a dimmer version of the main
// window. It was a different surface beside it.
//
// The fallback is now `--bg-solid`: the SAME rgb as --bg, more opaque. Dimmer
// is fine; a different colour is not.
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

// ── AND THE SAME TINT ON WINDOWS, WHERE THE ENGINES DIFFER ───────────────────
//
// Third report of "the strip is a different colour", and the first two fixes
// could not have closed it: they aligned the CSS tokens, which were already
// aligned. On Windows the two windows glass themselves with different engines,
// and each carried its own tint UNDER that identical CSS layer:
//
//   main window   WCA acrylic, GradientColor 0x59141418 → rgba(24,20,20,0.35)
//   strip         composition host-backdrop + a colour sprite at
//                                              rgba(10,10,14,0.62)
//
// Darker hue, nearly double the alpha. One number now, in two representations.
describe('Windows: both engines wear the same tint', () => {
  const require_ = createRequire(import.meta.url);
  const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const bd = require_(path.join(DESKTOP, 'lib', 'backdrop.js'));

  it('packs the tint into the ABGR word WCA actually wants', () => {
    // 0xAABBGGRR — red in the LOW byte. Getting this backwards yields a
    // plausible-looking wrong colour rather than an error, so it is asserted
    // against a hand-built value rather than against itself.
    const t = { r: 0x18, g: 0x14, b: 0x14, a: 0x59 / 255 };
    expect(bd.wcaGradientColor(t) >>> 0).toBe(0x59141418);
    // Red and blue must not be interchangeable, or the test proves nothing.
    expect(bd.wcaGradientColor({ r: 255, g: 0, b: 0, a: 1 }) >>> 0).toBe(0xff0000ff);
    expect(bd.wcaGradientColor({ r: 0, g: 0, b: 255, a: 1 }) >>> 0).toBe(0xffff0000);
  });

  it('the composition tint IS the main window’s WCA tint', () => {
    // The literal the main window carried before this was unified. If the
    // shared value changes, it must change for BOTH engines or not at all.
    expect(bd.wcaGradientColor() >>> 0).toBe(0x59141418);
  });

  it('windowManager derives its constant instead of restating it', () => {
    const wm = read('lib', 'windowManager.js');
    expect(wm).toMatch(/const wcaTint = \(\) => backdrop\.wcaGradientColor\(\)/);
    expect(wm, 'no literal left to drift').not.toMatch(/wcaTint\s*=\s*\(\)\s*=>\s*0x/);
  });

  it('and the old strip-only tint is gone', () => {
    const b = read('lib', 'backdrop.js').replace(/\/\*[\s\S]*?\*\//g, '');
    // `let`, not `const`: the slider reassigns it. Still exactly one declaration.
    const decl = /let _glassTint = [^;]*;/.exec(b);
    expect(decl, '_glassTint is declared').toBeTruthy();
    expect(decl[0], 'the 0.62 default was the difference').not.toMatch(/0\.62/);
  });
});
