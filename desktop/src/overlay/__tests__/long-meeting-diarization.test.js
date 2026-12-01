import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { clusterSpeakers, MAX_FOUNDERS, MIN_FOUNDER_SEC, _internal } =
  require_(path.resolve(DESKTOP, 'native', 'whisper-transcriber', 'speaker-cluster.js'));
const { silhouette, chooseFounders } = _internal;

/**
 * A LONG MEETING STILL GETS ITS VOICES.
 *
 * A 38-minute, five-person Google Meet came back with names on the lines the
 * screen could name by itself and "Others" on the rest: not one far-end line
 * carried a voice label. That is the transcript of a stop-time diarization
 * that returned nothing. Measured here: the pass that decides how many voices
 * there are (speaker-cluster.js, ADR 0009) partitioned again for every
 * founder it demoted and scored every possible count each time — 0.3 s at 300
 * regions, 6.7 s at 1,000, 37 s at 1,500, past eight minutes at 1,200 noisier
 * ones — while the parent kills the diarizer at ~0.6× the audio's length and
 * a killed pass returns no regions at all. The same pass is what kept one core
 * busy for the whole "processing" after End.
 *
 * Pinned: the search is bounded (MAX_FOUNDERS, chosen from every part of the
 * meeting), under the bound nothing changes, the scoring is the same number to
 * the last bit, and a pass out of time answers with the count it has.
 */

// The physics of speaker-cluster.test.js (whole = mean of halves, seeded
// isotropic noise), at meeting scale.
const DIM = 32;
function prng(seed) {
  let s = (seed * 2654435761 + 1013904223) >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const axis = (a) => { const v = new Array(DIM).fill(0); v[a % DIM] = 1; return v; };
const noise = (seed, sc) => { const r = prng(seed); return Array.from({ length: DIM }, () => sc * (r() * 2 - 1)); };
/** `n` back-to-back regions of `voices` voices, 0.6–12 s each; `truth[i]` is region i's voice. */
function longMeeting(n, voices, spread = 0.35, seed = 7) {
  const pick = prng(seed);
  const units = [], truth = [];
  let t = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(pick() * voices), dur = 0.6 + pick() * 11.4;
    const A = axis(a).map((x, j) => x + noise(i * 7 + 1, spread)[j]), B = axis(a).map((x, j) => x + noise(i * 7 + 2, spread)[j]);
    units.push({ start: t, end: t + dur, emb: A.map((x, j) => (x + B[j]) / 2), embA: dur >= 1 ? A : null, embB: dur >= 1 ? B : null });
    truth.push(a);
    t += dur + 0.4;
  }
  return { units, truth };
}
/** Share of speech whose label's majority voice is its own voice. */
function purity(units, truth, labels) {
  const by = new Map();
  units.forEach((u, i) => { const m = by.get(labels[i]) || new Map(); m.set(truth[i], (m.get(truth[i]) || 0) + (u.end - u.start)); by.set(labels[i], m); });
  let right = 0, all = 0;
  for (const m of by.values()) { const v = [...m.values()]; right += Math.max(...v); all += v.reduce((x, y) => x + y, 0); }
  return right / all;
}

describe('a long meeting', () => {
  it('1,500 regions are clustered in seconds, into the right voices', () => {
    const { units, truth } = longMeeting(1500, 4);
    const t0 = Date.now();
    const res = clusterSpeakers(units);
    const ms = Date.now() - t0;
    expect(ms, 'was 37 s before the search was bounded').toBeLessThan(8000);
    expect(res.k).toBe(4);
    expect(purity(units, truth, res.labels)).toBeGreaterThan(0.98);
    expect(res.eligible).toBeGreaterThan(MAX_FOUNDERS);
    expect(res.founders).toBe(MAX_FOUNDERS);
    expect(res.timedOut).toBe(false);
    expect(res.trace[0]).toBe(`searched ${MAX_FOUNDERS} of ${res.eligible} founders (the longest from every part of the meeting)`);
  }, 120000);

  it('under the bound every founder is searched — the answer is the unbounded one', () => {
    const { units } = longMeeting(250, 4);
    const res = clusterSpeakers(units);
    const unbounded = clusterSpeakers(units, { maxFounders: Infinity });
    expect(res.eligible).toBeLessThanOrEqual(MAX_FOUNDERS);
    expect(res.founders).toBe(res.eligible);
    expect(Array.from(res.labels)).toEqual(Array.from(unbounded.labels));
    expect(res.trace).toEqual(unbounded.trace);
    expect(res.trace.some((l) => l.startsWith('searched '))).toBe(false);
  });

  it('the founders kept are the longest from every stretch of the meeting', () => {
    const { units } = longMeeting(1200, 3);
    const F = units.map((u) => ({ w: u.end - u.start }));
    const idx = units.map((u, i) => i).filter((i) => F[i].w >= MIN_FOUNDER_SEC);
    const kept = chooseFounders(units, F, idx, 200);
    expect(kept).toHaveLength(200);
    expect(kept).toEqual(kept.slice().sort((a, b) => a - b));   // meeting order, as the search has always seen them
    // Every twentieth of the meeting gives up its share…
    const end = units[units.length - 1].end;
    const perBin = new Array(20).fill(0);
    for (const i of kept) perBin[Math.min(19, Math.floor((units[i].start / end) * 20))]++;
    expect(Math.min(...perBin)).toBeGreaterThanOrEqual(9);
    // …and within its stretch, nothing kept is shorter than anything left out.
    const keptSet = new Set(kept);
    for (let b = 0; b < 20; b++) {
      const inBin = idx.filter((i) => Math.min(19, Math.floor((units[i].start / end) * 20)) === b);
      const shortestKept = Math.min(...inBin.filter((i) => keptSet.has(i)).map((i) => F[i].w));
      const longestLeft = Math.max(-Infinity, ...inBin.filter((i) => !keptSet.has(i)).map((i) => F[i].w));
      expect(shortestKept, `bin ${b}`).toBeGreaterThanOrEqual(longestLeft);
    }
    // Under the cap it is the same array.
    expect(chooseFounders(units, F, idx, idx.length)).toBe(idx);
  });

  it('a pass out of time answers with the count it has, instead of being killed with nothing', () => {
    const { units, truth } = longMeeting(240, 3, 0.2);
    const res = clusterSpeakers(units, { deadline: Date.now() - 1 });
    expect(res.timedOut).toBe(true);
    expect(res.trace[res.trace.length - 1]).toBe('time budget reached: the count is the one validated so far');
    expect(res.k).toBeGreaterThanOrEqual(1);
    const set = new Set(Array.from(res.labels));
    for (let i = 0; i < res.k; i++) expect(set.has(i)).toBe(true);   // dense 0..k-1, every region labelled
    expect(Array.from(res.labels).every((l) => l >= 0 && l < res.k)).toBe(true);
    expect(purity(units, truth, res.labels)).toBeGreaterThan(0.9);
    // With time to spare the same meeting is not marked.
    expect(clusterSpeakers(units, { deadline: Date.now() + 600000 }).timedOut).toBe(false);
  });
});

describe('the scoring is the same number', () => {
  // The silhouette as it was, allocations and all: the reference.
  function silhouetteBefore(D, n, labels, k, w) {
    if (k < 2) return -1;
    const cnt = new Array(k).fill(0); for (let i = 0; i < n; i++) cnt[labels[i]]++;
    let sum = 0, wsum = 0;
    for (let i = 0; i < n; i++) {
      const li = labels[i]; let s = 0;
      if (cnt[li] > 1) {
        const acc = new Array(k).fill(0), accw = new Array(k).fill(0);
        for (let j = 0; j < n; j++) if (j !== i) { acc[labels[j]] += D[i * n + j] * w[j]; accw[labels[j]] += w[j]; }
        const a = acc[li] / accw[li];
        let b = Infinity; for (let c = 0; c < k; c++) if (c !== li && accw[c] > 0) b = Math.min(b, acc[c] / accw[c]);
        s = (b - a) / Math.max(a, b);
      }
      sum += s * w[i]; wsum += w[i];
    }
    return wsum ? sum / wsum : 0;
  }

  it('to the last bit, over random partitions and weights', () => {
    const r = prng(99);
    for (let trial = 0; trial < 60; trial++) {
      const n = 2 + Math.floor(r() * 60), k = 1 + Math.floor(r() * Math.min(n, 12));
      const D = new Float64Array(n * n);
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { const d = r() * 2; D[i * n + j] = d; D[j * n + i] = d; }
      const labels = Int32Array.from({ length: n }, (_, i) => (i < k ? i : Math.floor(r() * k)));
      const w = Array.from({ length: n }, () => 0.5 + r() * 10);
      expect(Object.is(silhouette(D, n, labels, k, w), silhouetteBefore(D, n, labels, k, w)), `trial ${trial}`).toBe(true);
    }
  });
});

describe('the diarizer settles its count inside the parent\'s time', () => {
  it('the parent sends its timeout; the sidecar hands the clusterer a deadline inside it', () => {
    const LMS = read('lib', 'localMeetingStream.js');
    const fn = LMS.slice(LMS.indexOf('async _runDiarizeSidecar('), LMS.indexOf('_labelFromRegions(others, regions)'));
    expect(fn).toMatch(/segModel: models\.segModel, embModel: models\.embModel, threshold, budgetMs: timeoutMs,/);
    const SIDE = read('native', 'whisper-transcriber', 'diarize-audio.js');
    expect(SIDE).toMatch(/const COUNT_BUDGET_SHARE = 0\.85;/);
    expect(SIDE).toMatch(/^const STARTED_AT = Date\.now\(\);$/m);   // the parent's clock starts at the spawn
    expect(SIDE).toMatch(/const deadline = budgetMs > 0 \? STARTED_AT \+ budgetMs \* COUNT_BUDGET_SHARE : null;/);
    expect(SIDE).toMatch(/diarizeSelfCalibrated\(sherpa, segs, samples, sampleRate, embModel, deadline\)/);
    expect(SIDE).toMatch(/clusterSpeakers\(units, \{ deadline \}\)/);
    // and the receipt says when it was bounded or out of time
    expect(SIDE).toMatch(/self-calibrated from \$\{searched\} founders\$\{r\.timedOut \? ' \(out of time: the count validated so far\)' : ''\}/);
  });
});
