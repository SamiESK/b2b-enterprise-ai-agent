import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { splitRegions, contrastCurve, pickCuts, median } =
  require_(path.resolve(DESKTOP, 'native', 'whisper-transcriber', 'region-split.js'));

/**
 * TURN RECOVERY (ADR 0009, addendum 6).
 *
 * The boundary pass can fold two close voices into one region: A asks, B
 * answers, A continues — one region, one blended embedding, and the second
 * voice is gone before clustering starts. region-split.js slides two adjacent
 * windows along every region and cuts where their distance jumps past the
 * recording's own same-voice scale (the median left/right distance) × LAMBDA.
 * These tests synthesise audio as a timeline of voices, hand the splitter an
 * `embed(a, b)` that averages the voices inside [a, b), and check the cuts.
 */

// TitaNet's width. The dimension is load-bearing here, not cosmetic: the same-voice
// left/right distance is a sum over the dimensions, so its spread relative to its
// median falls as 1/sqrt(DIM). At 32 dims isotropic noise alone clears LAMBDA × median
// a few times per hundred points and a pure region gets an (harmless, relabelled-back)
// over-cut; at 192 the margin is many sigmas and a cut means a turn.
const DIM = 192;
const W = 1.5, H = 0.25, LAMBDA = 1.5;

function prng(seed) {
  let s = (seed * 2654435761 + 1013904223) >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function axisVec(axis) { const v = new Array(DIM).fill(0); v[axis % DIM] = 1; return v; }
function l2(v) { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); }

/**
 * An embedder over a timeline of `[start, end, voice]` turns: the unit vector
 * of the time-weighted mean voice inside [a, b), plus a little isotropic noise
 * seeded by the window position so the same window always embeds the same way
 * and no two windows share a noise vector. Outside every turn is silence (null).
 */
function embedderFor(turns, spread = 0.05) {
  return (a, b) => {
    const v = new Array(DIM).fill(0); let covered = 0;
    for (const [s, e, voice] of turns) {
      const o = Math.max(0, Math.min(b, e) - Math.max(a, s));
      if (o <= 0) continue;
      covered += o;
      const ax = axisVec(voice);
      for (let i = 0; i < DIM; i++) v[i] += o * ax[i];
    }
    if (covered <= 0) return null;
    const r = prng(Math.round(a * 1000) * 7919 + Math.round(b * 1000));
    for (let i = 0; i < DIM; i++) v[i] += spread * (r() * 2 - 1);
    return l2(v);
  };
}

describe('turn recovery cuts a region where the voice changes', () => {
  it('[A 5s][B 2.5s][A 4s] in one region comes out as three pieces cut at the turns', () => {
    // Two more single-voice regions give the median a same-voice scale to work with.
    const regions = [
      { start: 0, end: 11.5, speaker: 0 },
      { start: 12, end: 18, speaker: 0 },
      { start: 18.5, end: 25, speaker: 1 },
    ];
    const turns = [[0, 5, 0], [5, 7.5, 1], [7.5, 11.5, 0], [12, 18, 0], [18.5, 25, 1]];
    const r = splitRegions(regions, embedderFor(turns), { W, H, lambda: LAMBDA });
    expect(r.split).toBe(1);
    expect(r.cuts.map((c) => c.t)).toHaveLength(2);
    expect(Math.abs(r.cuts[0].t - 5.0)).toBeLessThanOrEqual(H + 1e-9);
    expect(Math.abs(r.cuts[1].t - 7.5)).toBeLessThanOrEqual(H + 1e-9);
    expect(r.regions).toHaveLength(5);
    // pieces keep the parent's label and tile the parent exactly, in order
    const pieces = r.regions.slice(0, 3);
    expect(pieces.every((p) => p.speaker === 0)).toBe(true);
    expect(pieces[0].start).toBe(0);
    expect(pieces[2].end).toBe(11.5);
    expect(pieces[0].end).toBe(pieces[1].start);
    expect(pieces[1].end).toBe(pieces[2].start);
    // the untouched regions come through as they were
    expect(r.regions[3]).toEqual(regions[1]);
    expect(r.regions[4]).toEqual(regions[2]);
    expect(r.floor).toBeGreaterThan(0);
    expect(r.floor).toBeLessThan(r.cuts[0].d / LAMBDA);
  });

  it('single-voice regions are not cut, even when the voice wanders a lot', () => {
    const regions = [{ start: 0, end: 10, speaker: 0 }, { start: 10.5, end: 22, speaker: 1 }, { start: 23, end: 30, speaker: 0 }];
    const turns = [[0, 10, 0], [10.5, 22, 1], [23, 30, 0]];
    const r = splitRegions(regions, embedderFor(turns, 0.2), { W, H, lambda: LAMBDA });
    expect(r.split).toBe(0);
    expect(r.cuts).toEqual([]);
    expect(r.regions).toEqual(regions);
    expect(r.points).toBeGreaterThan(0);
  });

  it('a region shorter than two windows is never cut — no piece could found a speaker', () => {
    // A hard A→B turn inside a 2.9 s region: with W=1.5 there is no room for two pieces.
    const regions = [{ start: 0, end: 2.9, speaker: 0 }, { start: 3, end: 13, speaker: 0 }, { start: 13.5, end: 24, speaker: 1 }];
    const turns = [[0, 1.45, 0], [1.45, 2.9, 1], [3, 13, 0], [13.5, 24, 1]];
    const r = splitRegions(regions, embedderFor(turns), { W, H, lambda: LAMBDA });
    expect(r.regions[0]).toEqual(regions[0]);
    expect(r.cuts).toEqual([]);
    expect(contrastCurve(regions[0], embedderFor(turns), W, H)).toEqual([]);
  });

  it('when the embedder yields nothing the input is returned unchanged', () => {
    const regions = [{ start: 0, end: 12, speaker: 0 }, { start: 12, end: 20, speaker: 1 }];
    const r = splitRegions(regions, () => null, { W, H, lambda: LAMBDA });
    expect(r.regions).toEqual(regions);
    expect(r.regions).not.toBe(regions);
    expect(r.cuts).toEqual([]);
    expect(Number.isNaN(r.floor)).toBe(true);
    expect(r.points).toBe(0);
    expect(r.split).toBe(0);
  });
});

describe('the pieces of the curve', () => {
  it('pickCuts keeps the highest peaks that clear the bar, never closer than minGap', () => {
    const pts = [
      { t: 1.5, d: 0.10 }, { t: 1.75, d: 0.62 }, { t: 2.0, d: 0.80 }, { t: 2.25, d: 0.70 },
      { t: 3.0, d: 0.20 }, { t: 3.25, d: 0.55 }, { t: 3.5, d: 0.75 }, { t: 3.75, d: 0.66 },
      { t: 6.0, d: 0.90 },
    ];
    const cuts = pickCuts(pts, 0.5, 1.5);
    // 0.90@6.0 first, then 0.80@2.0; 0.75@3.5 is exactly 1.5 from 2.0 (allowed), the rest are too close
    expect(cuts.map((c) => c.t)).toEqual([2.0, 3.5, 6.0]);
    expect(pickCuts(pts, 0.95, 1.5)).toEqual([]);
  });

  it('contrastCurve grids from W in to W before the end, one point per hop', () => {
    const turns = [[0, 10, 0]];
    const pts = contrastCurve({ start: 0, end: 10 }, embedderFor(turns), W, H);
    expect(pts[0].t).toBeCloseTo(W, 9);
    expect(pts[pts.length - 1].t).toBeCloseTo(10 - W, 9);
    expect(pts).toHaveLength(Math.round((10 - 2 * W) / H) + 1);
    // same voice throughout: every point sits inside the margin of the median
    const ds = pts.map((p) => p.d), med = median(ds);
    expect(med).toBeGreaterThan(0);
    expect(Math.max(...ds)).toBeLessThan(LAMBDA * med);
  });

  it('median: middle of odd, mean of the two middles of even, NaN of nothing', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(Number.isNaN(median([]))).toBe(true);
  });
});

describe('the sidecar runs turn recovery before it builds units', () => {
  const SIDE = read('native', 'whisper-transcriber', 'diarize-audio.js');

  it('the split uses the clusterer\'s own window and margin — one evidence rule at two scales', () => {
    expect(SIDE).toMatch(/require\('\.\/region-split'\)/);
    expect(SIDE).toMatch(/splitRegions\(segs, [^]*?\{ W: MIN_FOUNDER_SEC, H: SPLIT_HOP_SEC, lambda: LAMBDA \}\)/);
    const at = SIDE.indexOf('splitRegions(segs');
    const units = SIDE.indexOf('const units = []');
    expect(at).toBeGreaterThan(0);
    expect(units).toBeGreaterThan(at);
  });

  it('the split embeds unit vectors — cosine distance means nothing on raw TitaNet output', () => {
    expect(SIDE).toMatch(/splitRegions\(segs, \(a, b\) => \{ const v = embed\(a, b\); return v \? l2\(v\) : null; \}/);
  });

  it('no embedding window is ever longer than the model\'s fixed mask', () => {
    // The exported TitaNet takes at most 12288 frames (122.88 s); one frame more is a C++
    // exception that kills the sidecar. A monologue without a 0.3 s pause is one region.
    const m = SIDE.match(/const MAX_EMBED_SEC = (\d+);/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(120);
    expect(SIDE).toMatch(/if \(s1 - s0 > sampleRate \* MAX_EMBED_SEC\)/);
  });

  it('the log line carries a receipt for the turns it recovered', () => {
    expect(SIDE).toMatch(/the boundary pass merged/);
    expect(SIDE).toMatch(/no merged turns/);
    expect(SIDE).toMatch(/split \$\{r\.splitMs/);
  });

  it('region-split.js ships with the helper bundle', () => {
    const stage = read('scripts', 'stage-whisper-helper.js');
    const m = stage.match(/const HELPER_FILES = \[([^\]]*)\]/);
    expect(m).toBeTruthy();
    expect(m[1]).toContain("'region-split.js'");
  });
});
