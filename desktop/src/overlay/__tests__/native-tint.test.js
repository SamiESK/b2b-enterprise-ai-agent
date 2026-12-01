import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');

const MM     = read('native', 'qm-backdrop', 'src', 'vibrancy.mm');
const FACADE = read('native', 'qm-backdrop', 'index.js');
const BD     = read('lib', 'backdrop.js');
const WM     = read('lib', 'windowManager.js');

/**
 * THE TINT LIVES IN THE GLASS NOW.
 *
 * Every "two things on the pill" bug of this arc — the five surfaces the
 * slider could not reach, the vertical dock's cut sweep — was one disease: the
 * blur was native and the shade was CSS, two engines drawing one object, kept
 * congruent by carefully matched constants and rules that kept drifting.
 *
 * The tint is now a CALayer INSIDE the effect view's layer tree. Placement is
 * the entire design: a CALayer mask clips the layer AND its sublayers, so the
 * tint rides the same mask the blur does — setShape, animateShape, the ladder,
 * the mercury morph — congruent by construction. There is no second clock to
 * keep, so the bug class is unbuildable rather than fixed.
 */
describe('the native tint layer', () => {
  it('lives inside the material (the effect view, or Liquid Glass\'s masked container), where the mask clips it for free', () => {
    expect(MM).toMatch(/CALayer\* host = b\.vev \? b\.vev\.layer : \(\(b\.glass && b\.container\) \? b\.container\.layer : nil\);/);
    expect(MM).toMatch(/\[host addSublayer:b\.tint\]/);
  });

  it('disables its own implicit actions — a tint sliding a beat behind the glass is the artefact this ends', () => {
    const ensure = MM.slice(MM.indexOf('static void EnsureTintLayer'));
    expect(ensure.slice(0, 1600)).toMatch(/b\.tint\.actions = @\{/);
    expect(ensure.slice(0, 1600)).toMatch(/autoresizingMask = kCALayerWidthSizable \| kCALayerHeightSizable/);
  });

  it('survives a material rebuild — the colour is remembered on the Backdrop, not the layer', () => {
    expect(MM).toMatch(/CGFloat\s+tintRGBA\[4\]/);
    // The rebuild branch re-grows it; the teardown branch only drops the layer.
    const rebuild = MM.slice(MM.indexOf('b.vev = [[NSVisualEffectView alloc]'));
    expect(rebuild.slice(0, 2200)).toMatch(/EnsureTintLayer\(b\)/);
  });

  it('is exported, but NOT required — an old binary must stay valid', () => {
    expect(MM).toMatch(/exports\.Set\("setTint"/);
    expect(FACADE).toMatch(/typeof addon\.setTint !== 'function'\) return _fail\('unsupported-binary'\)/);
    // The facade's REQUIRED list is the stale-binary tripwire; putting setTint
    // in it would mark every pre-tint binary STALE and cost that session its
    // glass entirely — a much worse trade than keeping the CSS shade.
    const req = FACADE.slice(FACADE.indexOf('const REQUIRED'), FACADE.indexOf(']', FACADE.indexOf('const REQUIRED')));
    expect(req).not.toContain('setTint');
  });
});

describe('the fallback contract', () => {
  it('reports success only when the layer actually took the colour', () => {
    const fn = BD.slice(BD.indexOf('function applyNativeTint'));
    expect(fn.slice(0, 1000)).toMatch(/res\.ok && res\.applied !== false/);
  });

  it('a window that cannot take it keeps the CSS shade it always had', () => {
    // Native-first per window: when the layer takes it, the CSS var is pushed
    // DEFINED as transparent (routing every var(--qm-glass-shade, X) fallback
    // to nothing); when it cannot — old binary, not attached — the shade CSS
    // is pushed exactly as before. Per window, so a mixed set degrades window
    // by window rather than all-or-nothing.
    expect(WM).toMatch(/native \? 'transparent' : glassShade\.css\(a, \{ liquid: backdrop\.isMacLiquidGlass\(\) \}\)/);
  });

  it('seeds once at first live material, through the public entry', () => {
    // Boot is a race between settings-apply and the first attach; losing it
    // left the native layer dark until the first slider drag. Via
    // applyGlassTint, not _applyMacGlassTint — _setCollapsedGlass decides on
    // isNativeShape alone, never process.platform.
    expect(WM).toMatch(/state\._nativeTintSeeded = true;/);
    expect(WM).toMatch(/applyGlassTint\(backdrop\.GLASS_TINT\.a\)/);
  });
});
