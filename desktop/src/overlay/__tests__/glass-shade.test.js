import { describe, it, expect } from 'vitest';
import * as esm from '../../shared/glassShade.js';
import cjsMod from '../../../lib/glassShade.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const read = (rel) => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..', rel), 'utf8');

/**
 * The Glass tint slider runs from 0, the bare glass ("just keep the 0 be a
 * liquid glass"; a white frost below 0 was tried and removed), to darker than
 * the old 0.55 ceiling under Liquid Glass. One function decides the
 * colour for every surface; main uses lib/glassShade.js, the renderers its
 * copy in src/shared, and the two must never disagree.
 */
const cjs = cjsMod;
const ts = [];
for (let v = -40; v <= 100; v++) ts.push(v / 100);

describe('glass shade', () => {
  it('main and renderer copies agree at every slider position, Liquid Glass on and off', () => {
    for (const t of ts) {
      for (const liquid of [false, true]) {
        expect(esm.css(t, { liquid }), `t=${t} liquid=${liquid}`).toBe(cjs.css(t, { liquid }));
        expect(esm.shade(t, { liquid })).toEqual(cjs.shade(t, { liquid }));
      }
    }
  });

  it('0 is bare glass and nothing goes below it: the white frost is gone, a stored negative clamps to 0', () => {
    expect(cjs.shade(0).a).toBe(0);
    expect(cjs.css(-0.4)).toBe('rgba(18,18,18,0)');
    expect(cjs.shade(-0.2, { liquid: true }).darkA).toBe(0);
    expect(cjs.T_MIN).toBe(0);
    expect(esm.T_MIN).toBe(0);
    expect(read('lib/glassShade.js')).not.toMatch(/255,\s*255,\s*255|FROST/);
  });

  it('nobody\'s current look moves: at or below the default position Liquid Glass keeps the old 0.55 slope', () => {
    for (const t of [0.1, 0.3, 0.5, 0.6]) expect(cjs.shade(t, { liquid: true }).a).toBeCloseTo(t * 0.55, 3);
  });

  it('the dark end reaches further: near-solid under Liquid Glass, solid without', () => {
    expect(cjs.shade(1, { liquid: true }).a).toBe(0.92);
    expect(cjs.shade(1).a).toBe(1);
    // Monotonic: every step right is at least as dark.
    let prev = -1;
    for (const t of ts.filter((x) => x >= 0)) {
      const a = cjs.shade(t, { liquid: true }).a;
      expect(a).toBeGreaterThanOrEqual(prev);
      prev = a;
    }
  });

  it('clamps out-of-range and rejects non-numbers', () => {
    expect(cjs.clampT(-5)).toBe(0);
    expect(cjs.clampT(5)).toBe(1);
    expect(cjs.clampT('x')).toBeNull();
    expect(cjs.css(undefined)).toBeNull();
  });
});
