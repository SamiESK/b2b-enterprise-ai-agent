'use strict';
/**
 * Self-calibrating speaker clustering for meeting diarization.
 *
 * Input: one unit per single-speaker region (from the segmentation model), each with a speaker
 * embedding of the whole region and of its two halves. Output: a 0-based speaker label per unit
 * and the speaker count. No similarity threshold is configured — the recording calibrates itself:
 *
 *   1. Founders are the regions long enough to carry a stable embedding (>= MIN_FOUNDER_SEC, with
 *      both half embeddings). Shorter regions are followers and are labelled at the end. A long
 *      meeting searches at most MAX_FOUNDERS of them; the rest are labelled like followers.
 *   2. Average-linkage agglomerative clustering over the founders; the partition is the one with the
 *      best duration-weighted silhouette (a relative, per-meeting choice of k, k >= 2).
 *   3. Validation with the recording's own noise floor. Each cluster's split-half noise is the
 *      distance between the centroid of its regions' first halves and the centroid of their second
 *      halves — how far apart *the same speaker* lands in this audio. Two clusters are distinct only
 *      when their centroid distance exceeds that noise by a margin (LAMBDA). A cluster that is
 *      further from itself than from its neighbour (ratio < 1) is not a speaker: its regions are
 *      demoted to followers and the founders are re-partitioned. A coherent-but-close pair
 *      (1 <= ratio < LAMBDA) is the same speaker and is merged. When nothing survives the test the
 *      answer is one speaker — that case is decided by evidence, not by a fixed cut.
 *   4. Refinement: each surviving cluster is re-clustered on its own; a sub-partition is accepted
 *      when it passes the same validation — the split-half noise test is the whole gate. This
 *      recovers small speakers that a global, duration-weighted criterion glosses over in large
 *      meetings. (A fixed silhouette floor of 0.5 used to sit on top of the noise test. On the
 *      truth-labelled corpus it never rejected a wrong split and twice rejected a right one — a
 *      six-voice meeting lost its sixth speaker at s0.48, and a podcast's two hosts stayed one
 *      speaker at s0.32 while their ad narrator got a label of his own — so it is gone.)
 *   5. Followers (and demoted regions) join the nearest centroid.
 *
 * The three constants below are dimensionless evidence rules, not voice-similarity thresholds; the
 * similarity scale that varies from meeting to meeting (microphone, room, number of voices, TTS vs
 * human) is measured from the audio every time. See docs/adr/0009-self-calibrating-diarization.md.
 */

const MIN_FOUNDER_SEC = 1.5; // a region shorter than this cannot found a speaker (its embedding is unreliable)
const LAMBDA = 1.5; // two clusters are distinct when their distance is >= LAMBDA x the split-half noise
const MIN_SUB_MEMBERS = 4; // don't try to split a cluster with fewer founders than this
// The count is searched over at most this many founders. The search partitions again for every
// founder it demotes, and each partition scores every possible count, so its cost grows far
// faster than the meeting: milliseconds for the ADR's 7-minute meetings, 37 s at 1,400 founders,
// minutes past that — and a pass the parent kills at its time limit returns no regions, which
// leaves every far-end line "others". Under the cap every founder is searched, exactly as before;
// over it, chooseFounders keeps the longest from every part of the meeting and the rest are
// labelled with the followers. 300 founders is twenty-odd minutes of steady speech; on noisy
// synthetic voices the search over them takes under 5 s (it was 19 s at 400).
const MAX_FOUNDERS = 300;
const FOUNDER_BINS = 20;   // chooseFounders: the meeting is cut into this many stretches of time

function l2(v) { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i]; s = Math.sqrt(s) || 1; const out = new Float64Array(v.length); for (let i = 0; i < v.length; i++) out[i] = v[i] / s; return out; }
function finite(v) { if (!v || !v.length) return false; for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) return false; return true; }
function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
function cosDist(a, b) { return 1 - dot(a, b); }

/** duration-weighted, re-normalised centroid of the given vectors */
function centroid(vecs, weights) {
  const c = new Float64Array(vecs[0].length);
  for (let i = 0; i < vecs.length; i++) { const w = weights[i]; const v = vecs[i]; for (let j = 0; j < c.length; j++) c[j] += v[j] * w; }
  return l2(c);
}

function distMatrix(vecs) {
  const n = vecs.length; const D = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { const d = cosDist(vecs[i], vecs[j]); D[i * n + j] = d; D[j * n + i] = d; }
  return D;
}

/** Average-linkage agglomerative clustering. Leaves are 0..n-1; merge m creates cluster id n+m. */
function ahcAverage(D, n) {
  const size = new Array(2 * n).fill(1);
  const active = []; for (let i = 0; i < n; i++) active.push(i);
  const cd = new Array(2 * n);
  for (let i = 0; i < n; i++) { cd[i] = new Float64Array(2 * n); for (let j = 0; j < n; j++) cd[i][j] = D[i * n + j]; }
  const merges = []; let next = n;
  while (active.length > 1) {
    let best = Infinity, bx = -1, by = -1;
    for (let x = 0; x < active.length; x++) for (let y = x + 1; y < active.length; y++) { const d = cd[active[x]][active[y]]; if (d < best) { best = d; bx = x; by = y; } }
    if (bx < 0) { bx = 0; by = 1; best = cd[active[0]][active[1]]; }   // no finite distance left: merge anything, never index active[-1]
    const bi = active[bx], bj = active[by]; const k = next++;
    const si = size[bi], sj = size[bj]; size[k] = si + sj;
    const row = new Float64Array(2 * n);
    for (const m of active) { if (m === bi || m === bj) continue; const d = (cd[bi][m] * si + cd[bj][m] * sj) / (si + sj); row[m] = d; cd[m][k] = d; }
    cd[k] = row;
    active.splice(by, 1); active.splice(bx, 1); active.push(k);
    merges.push({ a: bi, b: bj, dist: best, id: k });
  }
  return merges;
}

/** labels (0..k-1) for the k-cluster cut of the dendrogram */
function cutK(merges, n, k) {
  const parent = new Int32Array(2 * n); for (let i = 0; i < 2 * n; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let m = 0; m < Math.max(0, n - k); m++) { const { a, b, id } = merges[m]; parent[find(a)] = id; parent[find(b)] = id; }
  const map = new Map(); const labels = new Int32Array(n);
  for (let i = 0; i < n; i++) { const r = find(i); if (!map.has(r)) map.set(r, map.size); labels[i] = map.get(r); }
  return labels;
}

/**
 * duration-weighted mean silhouette; singleton clusters contribute 0 (no evidence either way).
 * Each point's sums are taken cluster by cluster over the members in index order, the order
 * a single pass over j adds them in, so the value is the same to the last bit. It used to
 * allocate two k-long arrays per point per k, which at a thousand founders was most of the
 * clustering time.
 */
function silhouette(D, n, labels, k, w) {
  if (k < 2) return -1;
  const members = Array.from({ length: k }, () => []);
  for (let j = 0; j < n; j++) members[labels[j]].push(j);
  let sum = 0, wsum = 0;
  for (let i = 0; i < n; i++) {
    const li = labels[i]; let s = 0;
    if (members[li].length > 1) {
      const row = i * n;
      let a = 0, b = Infinity;
      for (let c = 0; c < k; c++) {
        const mc = members[c];
        let acc = 0, accw = 0;
        for (let t = 0; t < mc.length; t++) { const j = mc[t]; if (j !== i) { acc += D[row + j] * w[j]; accw += w[j]; } }
        if (c === li) a = acc / accw;
        else if (accw > 0) b = Math.min(b, acc / accw);
      }
      s = (b - a) / Math.max(a, b);
    }
    sum += s * w[i]; wsum += w[i];
  }
  return wsum ? sum / wsum : 0;
}

/** silhouette-best partition (k >= 2) of the founders `idx`; returns { groups: idx[][], s } */
function bestPartition(F, idx) {
  const n = idx.length;
  if (n < 2) return { groups: [idx.slice()], s: -1 };
  const D = distMatrix(idx.map((i) => F[i].v)); const w = idx.map((i) => F[i].w);
  const merges = ahcAverage(D, n);
  let bestK = 2, bestS = -Infinity, bestLab = null;
  for (let k = 2; k <= n; k++) { const lab = cutK(merges, n, k); const s = silhouette(D, n, lab, k, w); if (s > bestS) { bestS = s; bestK = k; bestLab = lab; } }
  const groups = Array.from({ length: bestK }, () => []); bestLab.forEach((l, j) => groups[l].push(idx[j]));
  return { groups, s: bestS };
}

function clusterStats(F, g) {
  const w = g.map((i) => F[i].w);
  const c = centroid(g.map((i) => F[i].v), w);
  const noise = cosDist(centroid(g.map((i) => F[i].a), w), centroid(g.map((i) => F[i].b), w));
  return { g, m: g.length, dur: w.reduce((x, y) => x + y, 0), c, noise };
}

/**
 * Partition + validate the founders `idx`. Returns { clusters, demoted, s, timedOut } where clusters
 * are clusterStats and `demoted` lists founders that were judged unreliable (to be labelled as
 * followers). `late()` says the time budget is spent: a demote then drops its cluster and the
 * partition in hand is validated to the end, instead of being searched again from the start.
 */
function partitionAndValidate(F, idx, trace, late = () => false) {
  let founders = idx.slice(); const demoted = []; let clusters = []; let s = -1; let timedOut = false;
  for (let guard = 0; guard < 1000; guard++) {
    if (founders.length < 2) { clusters = founders.length ? [clusterStats(F, founders)] : []; s = -1; break; }
    const part = bestPartition(F, founders); s = part.s; clusters = part.groups.map((g) => clusterStats(F, g));
    let repartition = false;
    for (let inner = 0; inner < 1000; inner++) {
      let worst = null;
      for (let a = 0; a < clusters.length; a++) for (let b = a + 1; b < clusters.length; b++) {
        const dd = cosDist(clusters[a].c, clusters[b].c); const ratio = dd / Math.max(clusters[a].noise, clusters[b].noise, 1e-6);
        if (!worst || ratio < worst.ratio) worst = { a, b, ratio };
      }
      if (!worst || worst.ratio >= LAMBDA) break;
      const A = clusters[worst.a], B = clusters[worst.b];
      const dd = cosDist(A.c, B.c);
      if (worst.ratio < 1) {
        // one side is further from itself than from the other: not a speaker, demote it
        const loser = A.noise >= B.noise ? A : B;
        trace.push(`demote m${loser.m} r${worst.ratio.toFixed(2)} (d${dd.toFixed(3)} noise ${A.noise.toFixed(3)}/${B.noise.toFixed(3)} dur ${A.dur.toFixed(1)}/${B.dur.toFixed(1)}s)`);
        demoted.push(...loser.g); founders = founders.filter((i) => !loser.g.includes(i));
        if (late()) { timedOut = true; clusters = clusters.filter((c) => c !== loser); continue; }
        repartition = true; break;
      }
      // coherent but not separated: same speaker
      trace.push(`merge m${A.m}+m${B.m} r${worst.ratio.toFixed(2)} (d${dd.toFixed(3)} noise ${A.noise.toFixed(3)}/${B.noise.toFixed(3)} dur ${A.dur.toFixed(1)}/${B.dur.toFixed(1)}s)`);
      clusters = clusters.filter((c) => c !== A && c !== B).concat([clusterStats(F, A.g.concat(B.g))]);
    }
    if (!repartition) break;
  }
  return { clusters, demoted, s, timedOut };
}

/**
 * At most `max` founders for the search, from every part of the meeting: the time span is cut
 * into FOUNDER_BINS equal bins, and the bins take turns giving up their longest founder still
 * unchosen. Returned in index order, as the search has always seen them. Under the cap it is
 * `idx` itself.
 */
function chooseFounders(units, F, idx, max) {
  if (!(idx.length > max)) return idx;
  let t0 = Infinity, t1 = -Infinity;
  for (const i of idx) { t0 = Math.min(t0, units[i].start); t1 = Math.max(t1, units[i].end); }
  const span = t1 - t0 > 0 ? t1 - t0 : 1;
  const bins = Array.from({ length: FOUNDER_BINS }, () => []);
  for (const i of idx) bins[Math.min(FOUNDER_BINS - 1, Math.floor(((units[i].start - t0) / span) * FOUNDER_BINS))].push(i);
  for (const b of bins) b.sort((x, y) => F[y].w - F[x].w || x - y);
  const chosen = [];
  for (let round = 0; chosen.length < max; round++) {
    let took = false;
    for (const b of bins) if (round < b.length && chosen.length < max) { chosen.push(b[round]); took = true; }
    if (!took) break;
  }
  return chosen.sort((x, y) => x - y);
}

/**
 * @param {Array<{start:number,end:number,emb:ArrayLike<number>,embA?:ArrayLike<number>|null,embB?:ArrayLike<number>|null}>} units
 * @param {{deadline?: number|null, maxFounders?: number}} [opts]
 *   deadline     epoch ms; past it, nothing is searched again — the count validated so far is
 *                the answer (timedOut), so a slow pass still returns speakers
 *   maxFounders  the most founders the search uses (MAX_FOUNDERS)
 * @returns {{ labels: Int32Array, k: number, founders: number, eligible: number, timedOut: boolean, trace: string[] }}
 */
function clusterSpeakers(units, { deadline = null, maxFounders = MAX_FOUNDERS } = {}) {
  const trace = [];
  const late = () => Number.isFinite(deadline) && Date.now() > deadline;
  // A non-finite embedding (a degenerate frame out of the extractor) can neither
  // found a speaker nor be measured against one; it falls to label 0 as a follower.
  const F = units.map((u) => ({
    v: finite(u.emb) ? l2(u.emb) : null, w: Math.max(0, u.end - u.start),
    a: finite(u.embA) ? l2(u.embA) : null, b: finite(u.embB) ? l2(u.embB) : null,
  }));
  const labels = new Int32Array(units.length).fill(-1);
  const eligible = F.map((f, i) => i).filter((i) => F[i].v && F[i].w >= MIN_FOUNDER_SEC && F[i].a && F[i].b);
  // Founders past the cap are labelled at the end with the followers.
  const founderIdx = chooseFounders(units, F, eligible, maxFounders);
  if (founderIdx.length < eligible.length) trace.push(`searched ${founderIdx.length} of ${eligible.length} founders (the longest from every part of the meeting)`);
  let { clusters, demoted, timedOut } = partitionAndValidate(F, founderIdx, trace, late);
  // refinement: try to split each cluster on its own evidence
  const final = []; const queue = clusters.slice();
  while (queue.length) {
    const cl = queue.shift();
    if (cl.m < MIN_SUB_MEMBERS) { final.push(cl); continue; }
    // Out of time, a cluster stays whole: an unvalidated split would only add voices.
    if (late()) { timedOut = true; final.push(cl); continue; }
    const subTrace = [];
    const sub = partitionAndValidate(F, cl.g, subTrace, late);
    if (sub.timedOut) {
      timedOut = true;
      trace.push(`keep m${cl.m}: out of time${subTrace.length ? ` [${subTrace.join(', ')}]` : ''}`);
      final.push(cl);
      continue;
    }
    if (sub.clusters.length >= 2) {
      trace.push(`split m${cl.m} -> ${sub.clusters.map((c) => `m${c.m}`).join('+')} s${sub.s.toFixed(2)} [${subTrace.join(', ')}]`);
      demoted = demoted.concat(sub.demoted); queue.push(...sub.clusters);
    } else {
      // A rejected refinement is the one outcome the log could not explain: a
      // podcast whose two hosts came back as ONE speaker next to a clearly
      // different ad narrator showed "2 speaker(s)" and nothing else. Say why
      // the noise test held — its merge/demote lines are the receipt. (It was
      // this receipt, `keep m5 k2 s0.32`, that showed the old silhouette floor
      // was the blocker: the halves had passed the noise test and were thrown
      // away anyway.)
      trace.push(`keep m${cl.m} k${sub.clusters.length} s${sub.s.toFixed(2)}${subTrace.length ? ` [${subTrace.join(', ')}]` : ''}`);
      final.push(cl);
    }
  }
  clusters = final;
  if (timedOut) trace.push('time budget reached: the count is the one validated so far');
  const out = { founders: founderIdx.length, eligible: eligible.length, timedOut, trace };
  if (!clusters.length) { labels.fill(0); return { labels, k: 1, ...out }; }
  clusters.forEach((cl, ci) => cl.g.forEach((i) => { labels[i] = ci; }));
  for (let i = 0; i < units.length; i++) {
    if (labels[i] >= 0) continue;
    let best = 0, bd = Infinity;
    if (F[i].v) clusters.forEach((cl, ci) => { const d = cosDist(F[i].v, cl.c); if (d < bd) { bd = d; best = ci; } });
    labels[i] = best;
  }
  return { labels, k: clusters.length, ...out };
}

module.exports = { clusterSpeakers, MIN_FOUNDER_SEC, LAMBDA, MIN_SUB_MEMBERS, MAX_FOUNDERS, _internal: { l2, dot, centroid, distMatrix, ahcAverage, cutK, silhouette, bestPartition, partitionAndValidate, chooseFounders } };
