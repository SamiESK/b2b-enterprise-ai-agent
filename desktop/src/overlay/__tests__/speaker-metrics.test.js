import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const m = createRequire(import.meta.url)(path.join(DESKTOP, 'lib', 'speakerMetrics.js'));

/**
 * THE NUMBERS BEHAVE THE WAY THE WORDS SAY.
 *
 * Purity is not hurt by over-splitting; attribution error is. A perfect
 * output scores 0 / 1 / 0 / 1. Counts are exact. The regression gate lets
 * rates slip by the tolerance and the count not at all.
 */

const T = (rows) => rows.map(([start, end, speaker]) => ({ start, end, speaker }));
const truth = T([[0, 30, 'John'], [30, 60, 'Martin'], [60, 90, 'John']]);

describe('evaluate', () => {
  it('a perfect output', () => {
    const r = m.evaluate(T([[0, 30, 0], [30, 60, 1], [60, 90, 0]]), truth);
    expect(r).toMatchObject({ labels: 2, people: 2, countError: 0, purity: 1, attributionError: 0, nameAccuracy: 0 });
    expect(r.mapping).toEqual({ 0: 'John', 1: 'Martin' });
  });

  it('over-splitting one person: purity stays 1, attribution loses the smaller half, count is off by one', () => {
    const r = m.evaluate(T([[0, 30, 0], [30, 60, 1], [60, 90, 2]]), truth);
    expect(r.countError).toBe(1);
    expect(r.purity).toBe(1);
    expect(r.attributionError).toBeCloseTo(30 / 90, 4);
  });

  it('merging two people into one label: purity drops, attribution loses the minority', () => {
    const r = m.evaluate(T([[0, 90, 0]]), truth);
    expect(r.countError).toBe(1);
    expect(r.purity).toBeCloseTo(60 / 90, 4);
    expect(r.attributionError).toBeCloseTo(30 / 90, 4);
  });

  it('twelve phantom labels on a two-person call: count error 10, purity 1, attribution near 0', () => {
    const out = T([[0, 30, 0], [30, 60, 1], [60, 90, 0]]);
    for (let i = 0; i < 10; i++) out.push({ start: 90 + i, end: 90 + i + 0.5, speaker: 2 + i });   // outside truth speech
    const r = m.evaluate(out, truth);
    expect(r.countError).toBe(10);
    expect(r.purity).toBe(1);
    expect(r.attributionError).toBe(0);
  });

  it('name accuracy counts speech whose output name is the true name, case-insensitively', () => {
    const r = m.evaluate(T([[0, 30, 'john'], [30, 60, 'Speaker 2'], [60, 90, 'John']]), truth);
    expect(r.nameAccuracy).toBeCloseTo(60 / 90, 4);
  });

  it('is safe on junk and on empty truth', () => {
    expect(m.evaluate(null, null)).toMatchObject({ labels: 0, people: 0, countError: 0, purity: 1, attributionError: 0, nameAccuracy: 1 });
    expect(m.evaluate([{ start: NaN, end: 1, speaker: 0 }, null], truth).labels).toBe(0);
  });

  it('the exhaustive mapping is optimal where greedy is not', () => {
    // Greedy would take label A→John (20 s) first and leave B with Martin's 5 s;
    // optimal is A→Martin (18 s) + B→John (19 s) = 37 > 25.
    const tr = T([[0, 20, 'John'], [20, 38, 'Martin'], [38, 43, 'Martin'], [43, 62, 'John']]);
    const out = T([[0, 20, 'A'], [20, 38, 'A'], [38, 43, 'B'], [43, 62, 'B']]);
    const r = m.attributionError(out, tr);
    expect(r.mapping).toEqual({ A: 'Martin', B: 'John' });
    expect(r.error).toBeCloseTo(1 - 37 / 62, 4);
  });
});

describe('summarize + regressions', () => {
  const a = { countError: 0, purity: 1, attributionError: 0.05, nameAccuracy: 0.9 };
  const b = { countError: 2, purity: 0.9, attributionError: 0.15, nameAccuracy: 0.5 };
  it('aggregates', () => {
    expect(m.summarize([a, b])).toEqual({ recordings: 2, countExact: 1, countErrorSum: 2, purity: 0.95, attributionError: 0.1, nameAccuracy: 0.7 });
    expect(m.summarize([])).toEqual({ recordings: 0 });
  });
  it('gates: count may never get worse, rates may slip by the tolerance', () => {
    const base = m.summarize([a, b]);
    expect(m.regressions(base, base)).toEqual([]);
    expect(m.regressions({ ...base, purity: 0.935 }, base)).toEqual([]);                  // within 0.02
    expect(m.regressions({ ...base, purity: 0.92 }, base)).toEqual(['purity 0.95 → 0.92']);
    expect(m.regressions({ ...base, countErrorSum: 3 }, base)).toEqual(['count error sum 2 → 3']);
    expect(m.regressions({ ...base, attributionError: 0.13 }, base)).toEqual(['attribution error 0.1 → 0.13']);
    expect(m.regressions(null, base)).toEqual([]);
  });
});
