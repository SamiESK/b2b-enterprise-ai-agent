import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  SCALE_MIN, SCALE_MAX, scaleFromPercent, percentFromScale,
} from '../../shared/strip-scale.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');


describe('converting between the two units', () => {
  it('puts 0% at the smallest size and 100% at the largest', () => {
    expect(scaleFromPercent(0)).toBe(SCALE_MIN);
    expect(scaleFromPercent(100)).toBe(SCALE_MAX);
  });

  it('round-trips every position the slider can produce', () => {
    for (let p = 0; p <= 100; p++) {
      expect(percentFromScale(scaleFromPercent(p)), `position ${p}`).toBe(p);
    }
  });

  it('is monotonic — bigger position, bigger window', () => {
    let prev = -Infinity;
    for (let p = 0; p <= 100; p++) {
      const s = scaleFromPercent(p);
      expect(s).toBeGreaterThan(prev);
      prev = s;
    }
  });

  it('clamps a position outside the track instead of extrapolating', () => {
    expect(scaleFromPercent(-40)).toBe(SCALE_MIN);
    expect(scaleFromPercent(400)).toBe(SCALE_MAX);
    expect(percentFromScale(0.1)).toBe(0);
    expect(percentFromScale(9)).toBe(100);
  });

  it('answers something usable when handed nonsense', () => {
    expect(Number.isFinite(scaleFromPercent(undefined))).toBe(true);
    expect(Number.isFinite(scaleFromPercent(NaN))).toBe(true);
    expect(Number.isFinite(percentFromScale(undefined))).toBe(true);
    expect(Number.isFinite(percentFromScale('abc'))).toBe(true);
  });

  it('returns whole positions, never fractions', () => {
    for (const s of [0.83, 1.0, 1.117, 1.39]) {
      expect(Number.isInteger(percentFromScale(s))).toBe(true);
    }
  });

  it('does not pretend the design size is the midpoint', () => {
    expect(percentFromScale(1)).not.toBe(50);
  });
});

describe('the two halves cannot drift apart', () => {
  it('the shared range is the range main actually clamps to', () => {
    const wm = read('lib/windowManager.js');
    const min = wm.match(/const STRIP_SCALE_MIN = ([\d.]+);/);
    const max = wm.match(/const STRIP_SCALE_MAX = ([\d.]+);/);
    expect(min, 'windowManager still declares a floor').toBeTruthy();
    expect(max, 'windowManager still declares a ceiling').toBeTruthy();
    expect(Number(min[1])).toBe(SCALE_MIN);
    expect(Number(max[1])).toBe(SCALE_MAX);
  });

  it('the slider element is in position units', () => {
    expect(read('overlay.html')).toMatch(/id="qmStripScale"[^>]*min="0"[^>]*max="100"[^>]*step="1"/);
  });

  it('main is never handed a percentage', () => {
    const s = read('src/overlay/settings.js');
    const _at = s.indexOf("const slider = $('qmStripScale')");
    const _end = s.indexOf('(async () => {', _at);
    expect(_at).toBeGreaterThan(-1);
    expect(_end).toBeGreaterThan(_at);
    const fn = s.slice(_at, _end);
    expect(fn).toMatch(/setStripScale\(scale, true\)/);
    expect(fn).toMatch(/scaleLive\(scale\)/);
    expect(fn).toMatch(/setStripScale\(scaleFromPercent\(slider\.value\), false, true\)/);
    expect(fn).not.toMatch(/Number\(slider\.value\) \/ 100/);
  });

  it('what main answers goes back through the same mapping', () => {
    const s = read('src/overlay/settings.js');
    expect(s).toMatch(/label\.textContent = percentFromScale\(applied\) \+ '%'/);
    expect(s).not.toMatch(/Math\.round\(applied \* 100\) \+ '%'/);
  });

  it('seeds the slider in position units', () => {
    const s = read('src/overlay/settings.js');
    expect(s).toMatch(/const pct = percentFromScale\(s\);/);
    expect(s).toMatch(/slider\.value = String\(pct\);/);
  });
});
