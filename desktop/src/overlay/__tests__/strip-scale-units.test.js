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

/**
 * THE SLIDER SPEAKS IN POSITION, THE WINDOW IN FACTORS.
 *
 * The window is sized by a factor of the design size, and putting that factor
 * on screen is what made the control read as arbitrary: "80% to 140%" asks the
 * reader to hold a hidden reference in their head and then reason about a
 * range with no visible ends. 0% is as small as the strip goes and 100% is as
 * large — a scale whose ends you can verify by dragging to them.
 */

describe('converting between the two units', () => {
  it('puts 0% at the smallest size and 100% at the largest', () => {
    expect(scaleFromPercent(0)).toBe(SCALE_MIN);
    expect(scaleFromPercent(100)).toBe(SCALE_MAX);
  });

  it('round-trips every position the slider can produce', () => {
    // The slider is integer-stepped, so every value it can emit must survive
    // the trip out to main and back into the label unchanged.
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
    // A stored value from an older build, or a hand-edited store.
    expect(Number.isFinite(scaleFromPercent(undefined))).toBe(true);
    expect(Number.isFinite(scaleFromPercent(NaN))).toBe(true);
    expect(Number.isFinite(percentFromScale(undefined))).toBe(true);
    expect(Number.isFinite(percentFromScale('abc'))).toBe(true);
  });

  it('returns whole positions, never fractions', () => {
    // The slider is integer-stepped; a fractional seed would snap and then
    // report a number the user never chose.
    for (const s of [0.83, 1.0, 1.117, 1.39]) {
      expect(Number.isInteger(percentFromScale(s))).toBe(true);
    }
  });

  it('does not pretend the design size is the midpoint', () => {
    // Factor 1.0 is not the middle of the range and nothing marks it as
    // special. This is documented rather than fixed — it stopped being a
    // landmark the moment the numbers stopped being factors.
    expect(percentFromScale(1)).not.toBe(50);
  });
});

describe('the two halves cannot drift apart', () => {
  it('the shared range is the range main actually clamps to', () => {
    // A renderer converting against a range main does not share would
    // mis-seed the slider forever, and silently: every value would still be
    // inside main's clamp, just not where the user put it.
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
    // Anchored FROM the slider, not from the top of the file: the glass-tint
    // slider above it seeds itself with the same comment, and an unanchored
    // search matched that one and sliced this range down to nothing.
    const _at = s.indexOf("const slider = $('qmStripScale')");
    const fn = s.slice(_at, s.indexOf('// Seed from the stored value', _at));
    // Every call out converts first.
    expect(fn).toMatch(/setStripScale\(scale, true\)/);
    expect(fn).toMatch(/scaleLive\(scale\)/);
    expect(fn).toMatch(/setStripScale\(scaleFromPercent\(slider\.value\), false, true\)/);
    // …and nothing divides the raw slider value by 100 any more, which is what
    // the old factor-shaped code did.
    expect(fn).not.toMatch(/Number\(slider\.value\) \/ 100/);
  });

  it('what main answers goes back through the same mapping', () => {
    // Echoing a factor straight into a label that says "%" is how two units
    // get confused.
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
