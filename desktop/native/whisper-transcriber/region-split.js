'use strict';
/**
 * Turn recovery inside a region: cut a boundary-pass region where the voice changes.
 *
 * The segmentation pass (sherpa, diarize-audio.js) is asked for a low cut so that every speaker
 * change survives as a region boundary — but its own clustering can still fold two close voices
 * into one label, and then A→B→A comes out as ONE region. Nothing downstream could undo that: the
 * region's embedding is a blend, its two halves disagree, and the clusterer's noise test reads
 * that disagreement as "not a speaker" (demote) or "close to itself, so close to everyone" (merge).
 * Either way the region lands wholesale on the louder voice and the other voice's turn is gone.
 * A two-host podcast lost its second host exactly like this: every one of his short questions sat
 * inside the first host's regions (split-half noise 0.23–0.38 against a 0.05 same-speaker floor).
 *
 * The turn is still in the audio. Slide two adjacent windows of W seconds along the region; the
 * distance between the left and the right window is small while one voice talks and jumps where
 * the voice changes. What "small" is comes from the recording itself: the median left/right
 * distance over every region is the same-speaker scale at this window length (turns are rare
 * next to non-turns, so the median is same-speaker). A jump is a turn when it exceeds that scale
 * by the same margin, LAMBDA, that separates two speakers in speaker-cluster.js — one evidence
 * rule at two scales, nothing tuned to a recording.
 *
 * W is MIN_FOUNDER_SEC: the smallest stretch of audio the clusterer trusts as a voice. A shorter
 * window is noisier (its same-speaker distance rises) and a longer one is blind to the short
 * interjections this exists to recover — measured on a three-host podcast, 2 s windows already
 * missed most of them. Cuts are never closer than W, so every piece is long enough to found a
 * speaker of its own; over-cutting is cheap (pieces of one voice re-cluster together), a missed
 * cut is a lost speaker.
 */

/** cosine distance between two unit vectors */
function cosDist(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return 1 - s; }

function median(xs) {
  if (!xs.length) return NaN;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Left/right contrast curve of one region: at each grid point t (W in from the start, hop H),
 * the distance between the window ending at t and the window starting at t. Every window is
 * embedded once and serves as the right side of one point and the left side of a later one.
 * `embed(a, b)` returns a unit vector or null (too short, degenerate).
 */
function contrastCurve(region, embed, W, H) {
  const { start, end } = region;
  const perW = Math.max(1, Math.round(W / H));   // windows per W on the grid
  const wins = [];
  for (let k = 0; ; k++) {
    const t = start + k * H;
    if (t + W > end + 1e-9) break;
    wins.push(embed(t, t + W));
  }
  const pts = [];
  for (let k = perW; k < wins.length; k++) {
    const L = wins[k - perW], R = wins[k];
    if (!L || !R) continue;
    pts.push({ t: start + k * H, d: cosDist(L, R) });
  }
  return pts;
}

/**
 * Peaks of a curve that clear `bar`, greedily by height, never closer than `minGap` to an accepted
 * one — so two pieces of a cut region are each at least a window long.
 */
function pickCuts(pts, bar, minGap) {
  const cuts = [];
  for (const p of pts.filter((p) => p.d >= bar).sort((a, b) => b.d - a.d)) {
    if (cuts.every((c) => Math.abs(c.t - p.t) >= minGap - 1e-9)) cuts.push(p);
  }
  return cuts.sort((a, b) => a.t - b.t);
}

/**
 * @param {Array<{start:number,end:number,speaker?:number}>} regions
 * @param {(a:number,b:number)=>ArrayLike<number>|null} embed  unit-vector embedding of [a,b)
 * @param {{W:number,H:number,lambda:number}} o  window (s), hop (s), evidence margin
 * @returns {{ regions: Array<{start:number,end:number,speaker?:number}>, cuts: Array<{t:number,d:number}>, floor: number, points: number, split: number }}
 *   regions — the input with every cut region replaced by its pieces (same order, same labels)
 */
function splitRegions(regions, embed, o) {
  const W = o.W, H = o.H;
  const curves = regions.map((r) => (r.end - r.start >= 2 * W - 1e-9 ? contrastCurve(r, embed, W, H) : []));
  return cutsFromCurves(regions, curves, o);
}

/**
 * The cutting half of splitRegions, from curves measured earlier: chunked diarization measures
 * each region's curve as its stretch of the meeting arrives, and cuts at the end, against the
 * same-voice scale of every curve in the meeting (the median needs them all).
 * `curves[i]` is region i's contrastCurve, [] for a region too short to have one.
 */
function cutsFromCurves(regions, curves, o) {
  const W = o.W, lambda = o.lambda;
  const all = []; for (const c of curves) for (const p of c) all.push(p.d);
  const floor = median(all);
  const out = []; const cuts = []; let split = 0;
  if (!(floor > 0)) return { regions: regions.slice(), cuts, floor, points: all.length, split };
  const bar = lambda * floor;
  regions.forEach((r, i) => {
    const rc = pickCuts(curves[i], bar, W);
    if (!rc.length) { out.push(r); return; }
    split++;
    let a = r.start;
    for (const c of rc) { out.push({ ...r, start: a, end: c.t }); cuts.push(c); a = c.t; }
    out.push({ ...r, start: a, end: r.end });
  });
  return { regions: out, cuts, floor, points: all.length, split };
}

module.exports = { splitRegions, cutsFromCurves, contrastCurve, pickCuts, median, _internal: { cosDist } };
