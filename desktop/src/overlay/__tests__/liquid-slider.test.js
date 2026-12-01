// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sliderFraction, enhanceSlider, enhanceAllSliders, lensMap, stretchFor, LENS } from '../../shared/liquid-slider.js';

/**
 * "Update all sliders to be fancy apple sliders with that native liquid
 * bubble." Every range input is drawn as a macOS 26 slider, and the real input
 * stays the control: the existing settings code must not notice.
 */
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const make = (attrs = 'min="0" max="100" value="25"') => {
  document.body.innerHTML = `<div class="row"><input type="range" ${attrs}></div>`;
  return document.querySelector('input');
};

describe('sliderFraction', () => {
  it('places the value along the track, clamped, and survives bad input', () => {
    expect(sliderFraction(25, 0, 100)).toBe(0.25);
    expect(sliderFraction(7, 2, 30)).toBeCloseTo(5 / 28, 6);
    expect(sliderFraction(-5, 0, 100)).toBe(0);
    expect(sliderFraction(500, 0, 100)).toBe(1);
    expect(sliderFraction('x', 0, 100)).toBe(0);
    expect(sliderFraction(5, 10, 10)).toBe(0);
  });
});

describe('enhanceSlider', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('wraps the real input, which stays in the page as the control', () => {
    const input = make();
    let heard = 0;
    input.addEventListener('input', () => heard++);
    const wrap = enhanceSlider(input);
    expect(wrap.classList.contains('lq-slider')).toBe(true);
    expect(wrap.contains(input)).toBe(true);
    expect(input.classList.contains('lq-input')).toBe(true);
    expect(wrap.querySelector('.lq-knob .lq-lens .lq-lens-track .lq-lens-fill')).not.toBeNull();
    input.dispatchEvent(new Event('input'));
    expect(heard).toBe(1);
    expect(wrap.style.getPropertyValue('--lq-p')).toBe('0.25');
  });

  it('follows a programmatic value, min or max write, which fires no event', () => {
    const input = make();
    const wrap = enhanceSlider(input);
    input.value = '75';
    expect(wrap.style.getPropertyValue('--lq-p')).toBe('0.75');
    input.min = '50';
    expect(wrap.style.getPropertyValue('--lq-p')).toBe('0.5');
    expect(input.value).toBe('75');
  });

  it('swells into the lens on a pointer press, and back on release anywhere', () => {
    const input = make();
    const wrap = enhanceSlider(input);
    input.dispatchEvent(new Event('pointerdown'));
    expect(wrap.classList.contains('is-active')).toBe(true);
    window.dispatchEvent(new Event('pointerup'));
    expect(wrap.classList.contains('is-active')).toBe(false);
  });

  it('reflects disabled, and does not swell when disabled', () => {
    const input = make();
    const wrap = enhanceSlider(input);
    input.disabled = true;
    expect(wrap.classList.contains('is-disabled')).toBe(true);
    input.dispatchEvent(new Event('pointerdown'));
    expect(wrap.classList.contains('is-active')).toBe(false);
  });

  it('keeps an inline width as written, so a full-width slider stays full width', () => {
    const input = make('min="0" max="100" value="100" style="width:100%"');
    expect(enhanceSlider(input).style.width).toBe('100%');
  });

  it('is idempotent, and data-lq="off" opts an input out', () => {
    const input = make();
    expect(enhanceSlider(input)).not.toBeNull();
    expect(enhanceSlider(input)).toBeNull();
    const off = make('min="0" max="1" value="0" data-lq="off"');
    expect(enhanceSlider(off)).toBeNull();
    expect(enhanceAllSliders()).toEqual([]);
  });
});

describe('both windows draw every slider this way', () => {
  it('the stylesheet is in both bundles, before the stop button that must stay last', () => {
    for (const f of ['overlay.css', 'mini-strip.css']) {
      const css = read(f);
      const at = css.indexOf("@import url('css/liquid-slider.css');");
      expect(at, f).toBeGreaterThan(-1);
      expect(at, f).toBeLessThan(css.indexOf("@import url('css/stop-button.css');"));
    }
  });
  it('each entry enhances the sliders after its init module', () => {
    for (const [f, init] of [['src/overlay/main.js', "import './init.js';"], ['src/strip/main.js', "import './strip-init.js';"]]) {
      const js = read(f);
      expect(js, f).toMatch(/import \{ enhanceAllSliders \} from '\.\.\/shared\/liquid-slider\.js';\s*enhanceAllSliders\(\);/);
      expect(js.indexOf('enhanceAllSliders();'), f).toBeGreaterThan(js.indexOf(init));
    }
  });
  it('the knob size is a registered property, so the swell animates instead of jumping', () => {
    const css = read('css/liquid-slider.css');
    expect(css).toMatch(/@property --lq-kw \{ syntax: '<length>'/);
    expect(css).toMatch(/\.lq-slider\.is-active \{ --lq-kw: 42px; --lq-kh: 28px; \}/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });
});

describe('the lens bends what is behind it', () => {
  const at = (map, i, j) => { const k = (j * LENS.w + i) * 4; return [map[k], map[k + 1]]; };
  const map = lensMap();
  it('is a full RGBA map of the lens size', () => {
    expect(map.length).toBe(LENS.w * LENS.h * 4);
  });
  it('outside the capsule nothing bends (128 = no offset)', () => {
    expect(at(map, 0, 0)).toEqual([128, 128]);
    expect(at(map, LENS.w - 1, LENS.h - 1)).toEqual([128, 128]);
  });
  it('inside, samples are pulled toward the centre: an even magnification by default', () => {
    const cy = LENS.h / 2, cx = LENS.w / 2;
    const [rL] = at(map, Math.round(cx * 0.55), Math.floor(cy));
    const [rR] = at(map, Math.round(cx * 1.45), Math.floor(cy));
    expect(rL).toBeGreaterThan(128);
    expect(rR).toBeLessThan(128);
    // Even: the pull grows in proportion to the distance from the centre.
    const pull = (dx) => Math.abs(at(map, Math.round(cx + dx), Math.floor(cy))[0] - 128) / dx;
    expect(LENS.edge).toBe(0);
    expect(pull(LENS.w * 0.4)).toBeCloseTo(pull(LENS.w * 0.15), 1);
  });
  it('an optional rim bevel bends harder toward the rim than in the middle', () => {
    const bev = lensMap(LENS.w, LENS.h, { edge: 0.2, bevel: 0.4 });
    const cy = Math.floor(LENS.h / 2), cx = LENS.w / 2;
    const pull = (dx) => Math.abs(at(bev, Math.round(cx + dx), cy)[0] - 128) / dx;
    expect(pull(LENS.w * 0.45)).toBeGreaterThan(pull(LENS.w * 0.1));
  });
  it('stays in range: no offset saturates the channel', () => {
    for (let k = 0; k < map.length; k += 4) { expect(map[k]).toBeGreaterThan(5); expect(map[k]).toBeLessThan(250); }
  });
  it('is anti-aliased: the map smoothed, the backdrop softened BEFORE the bend, the result after', () => {
    const js = read('src/shared/liquid-slider.js');
    const chain = js.slice(js.indexOf('<feImage'), js.indexOf('</filter>'));
    const iMap = chain.indexOf('<feGaussianBlur in="raw"');
    const iSrc = chain.indexOf('<feGaussianBlur in="SourceGraphic"');
    const iBend = chain.indexOf('<feDisplacementMap in="src" in2="map"');
    const iSoft = chain.indexOf('<feGaussianBlur in="bent"');
    expect(iMap).toBeGreaterThan(-1);
    expect(iSrc).toBeGreaterThan(-1);
    expect(iBend).toBeGreaterThan(Math.max(iMap, iSrc));
    expect(iSoft).toBeGreaterThan(iBend);
  });
  it('the CSS puts the filter on the lens, not the knob, and keeps the knob\'s own paint out from under it', () => {
    const css = read('css/liquid-slider.css');
    expect(css).toMatch(/html\.lq-refraction \.lq-lens \{\s*backdrop-filter: url\(#lq-lens\)/);
    expect(css).toMatch(/html\.lq-refraction \.lq-slider\.is-active \.lq-knob \{\s*background: transparent;\s*backdrop-filter: none;/);
    expect(css).toMatch(/html\.lq-refraction \.lq-lens-track \{ display: none; \}/);
  });
});

describe('the bubble stretches the way you drag', () => {
  it('a still knob is round; faster is longer and flatter, capped', () => {
    expect(stretchFor(0)).toEqual({ sx: 1, sy: 1 });
    const slow = stretchFor(0.2), fast = stretchFor(0.6);
    expect(fast.sx).toBeGreaterThan(slow.sx);
    expect(fast.sy).toBeLessThan(slow.sy);
    expect(stretchFor(-0.6)).toEqual(fast);
    expect(stretchFor(50).sx).toBe(1.35);
  });
  it('the knob wears it as a scale, 1 by default', () => {
    expect(read('css/liquid-slider.css')).toMatch(/transform: translate\(-50%, -50%\) scale\(var\(--lq-sx, 1\), var\(--lq-sy, 1\)\);/);
  });
});
