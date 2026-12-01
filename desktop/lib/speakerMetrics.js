'use strict';

/**
 * speakerMetrics — the numbers that say whether who-said-what got better.
 *
 * Reliability is a measurement, not a feeling. Every phase of the speaker work
 * (ADR 0009 count, the bounds, the screen repair, the profiles) changes what
 * the pipeline decides; these four numbers say by how much, against a TRUTH:
 * a list of turns `[{ start, end, name }]` on the same clock as the output.
 *
 *   COUNT ERROR        |k − N|: labels the output used vs people in the truth
 *   PURITY             of the labelled speech, the share attributed to the
 *                      majority true speaker of each label — 1.0 when no label
 *                      mixes two people (over-splitting does not hurt purity)
 *   ATTRIBUTION ERROR  the share of truth speech whose label does not map to
 *                      its speaker under the best one-to-one label↔person
 *                      mapping — the DER-style number that over-splitting DOES
 *                      hurt (a person split across two labels loses the smaller)
 *   NAME ACCURACY      when the output carries names: the share of truth
 *                      speech whose output name is the true name
 *
 * All time-weighted, all pure. A REGION or SEGMENT is `{ start, end, speaker }`.
 */

const EPS = 1e-9;

function overlap(a0, a1, b0, b1) { return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)); }
const dur = (r) => Math.max(0, r.end - r.start);
const valid = (r) => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start && r.speaker != null && r.speaker !== '';

/** label → (true name → seconds), over the truth turns each labelled span overlaps. */
function confusion(output, truth) {
  const m = new Map();
  for (const r of output) {
    if (!valid(r)) continue;
    let row = m.get(r.speaker);
    if (!row) { row = new Map(); m.set(r.speaker, row); }
    for (const t of truth) {
      if (!valid(t)) continue;
      const ov = overlap(r.start, r.end, t.start, t.end);
      if (ov > 0) row.set(t.speaker, (row.get(t.speaker) || 0) + ov);
    }
  }
  return m;
}

function countError(output, truth) {
  const k = new Set(output.filter(valid).map((r) => r.speaker)).size;
  const n = new Set(truth.filter(valid).map((t) => t.speaker)).size;
  return { k, n, error: Math.abs(k - n) };
}

function purity(output, truth) {
  const conf = confusion(output, truth);
  let total = 0, majority = 0;
  for (const row of conf.values()) {
    let sum = 0, best = 0;
    for (const s of row.values()) { sum += s; if (s > best) best = s; }
    total += sum; majority += best;
  }
  return total > EPS ? +(majority / total).toFixed(4) : 1;
}

/**
 * Best one-to-one mapping label → person by total overlap (exhaustive for
 * ≤ 8 labels, greedy above that), and the share of truth speech it misses.
 */
function attributionError(output, truth) {
  const conf = confusion(output, truth);
  const labels = [...conf.keys()];
  const people = [...new Set(truth.filter(valid).map((t) => t.speaker))];
  const truthSec = truth.filter(valid).reduce((n, t) => n + dur(t), 0);
  if (truthSec < EPS) return { error: 0, mapping: {}, truthSec: 0 };
  const w = (l, p) => (conf.get(l) && conf.get(l).get(p)) || 0;

  let best = { score: -1, map: {} };
  if (labels.length <= 8 && people.length <= 8) {
    // exhaustive over injective assignments of labels to people (or none)
    const rec = (i, used, score, map) => {
      if (i === labels.length) { if (score > best.score) best = { score, map: { ...map } }; return; }
      rec(i + 1, used, score, map);   // this label maps to nobody
      for (const p of people) {
        if (used.has(p)) continue;
        used.add(p); map[labels[i]] = p;
        rec(i + 1, used, score + w(labels[i], p), map);
        used.delete(p); delete map[labels[i]];
      }
    };
    rec(0, new Set(), 0, {});
  } else {
    const pairs = [];
    for (const l of labels) for (const p of people) pairs.push([w(l, p), l, p]);
    pairs.sort((a, b) => b[0] - a[0]);
    const usedL = new Set(), usedP = new Set(); const map = {}; let score = 0;
    for (const [s, l, p] of pairs) { if (usedL.has(l) || usedP.has(p) || s <= 0) continue; usedL.add(l); usedP.add(p); map[l] = p; score += s; }
    best = { score, map };
  }
  return { error: +Math.max(0, 1 - best.score / truthSec).toFixed(4), mapping: best.map, truthSec: +truthSec.toFixed(1) };
}

/** Share of truth speech whose output label IS the true name (case-insensitive). */
function nameAccuracy(output, truth) {
  const key = (s) => String(s).trim().toLowerCase();
  let truthSec = 0, right = 0;
  for (const t of truth) {
    if (!valid(t)) continue;
    truthSec += dur(t);
    for (const r of output) {
      if (!valid(r)) continue;
      const ov = overlap(r.start, r.end, t.start, t.end);
      if (ov > 0 && key(r.speaker) === key(t.speaker)) right += ov;
    }
  }
  return truthSec > EPS ? +(right / truthSec).toFixed(4) : 1;
}

/** All four for one recording. */
function evaluate(output, truth) {
  const out = Array.isArray(output) ? output : [];
  const tr = Array.isArray(truth) ? truth : [];
  const c = countError(out, tr);
  const a = attributionError(out, tr);
  return { labels: c.k, people: c.n, countError: c.error, purity: purity(out, tr), attributionError: a.error, nameAccuracy: nameAccuracy(out, tr), mapping: a.mapping, truthSec: a.truthSec };
}

/** Across recordings: exact counts, summed |Δk|, means. */
function summarize(results) {
  const rs = (Array.isArray(results) ? results : []).filter(Boolean);
  if (!rs.length) return { recordings: 0 };
  const mean = (k) => +(rs.reduce((n, r) => n + (r[k] || 0), 0) / rs.length).toFixed(4);
  return {
    recordings: rs.length,
    countExact: rs.filter((r) => r.countError === 0).length,
    countErrorSum: rs.reduce((n, r) => n + (r.countError || 0), 0),
    purity: mean('purity'),
    attributionError: mean('attributionError'),
    nameAccuracy: mean('nameAccuracy'),
  };
}

/**
 * Is `now` no worse than `baseline`, within tolerances? Returns the list of
 * regressions (empty = pass). Count must not get worse at all; the rates may
 * slip by `tol`.
 */
function regressions(now, baseline, { tol = 0.02 } = {}) {
  const out = [];
  if (!baseline || !now) return out;
  if ((now.countErrorSum || 0) > (baseline.countErrorSum || 0)) out.push(`count error sum ${baseline.countErrorSum} → ${now.countErrorSum}`);
  if ((now.purity || 0) < (baseline.purity || 0) - tol) out.push(`purity ${baseline.purity} → ${now.purity}`);
  if ((now.attributionError || 0) > (baseline.attributionError || 0) + tol) out.push(`attribution error ${baseline.attributionError} → ${now.attributionError}`);
  if ((now.nameAccuracy || 0) < (baseline.nameAccuracy || 0) - tol) out.push(`name accuracy ${baseline.nameAccuracy} → ${now.nameAccuracy}`);
  return out;
}

module.exports = { evaluate, summarize, regressions, countError, purity, attributionError, nameAccuracy, confusion };
