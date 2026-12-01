'use strict';

// diarize.js — post-hoc speaker diarization for the far-end ("others") channel.
//
// The local meeting engine already separates YOU (mic → "Me") from EVERYONE ELSE
// (system audio → "others") by physical channel. What it can't do on its own is
// tell the *others* apart. This module does that: given the far-end speech
// segments — each carrying a speaker x-vector embedding computed on-device during
// capture (see native/whisper-transcriber/embedder.js) — it clusters the
// embeddings into distinct voices and relabels each segment "Speaker 2/3/4…".
//
// Deliberately dependency-free and pure: takes segments in, returns segments out,
// so it's trivially unit-testable and can run at stop() with no I/O. The mic
// ("Me") segments pass through untouched.

/** L2-normalize a vector so cosine similarity is a plain dot product. */
function l2normalize(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

/** Cosine similarity of two ALREADY-normalized vectors (i.e. their dot product). */
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Agglomerative average-linkage (UPGMA) clustering on cosine similarity. Start
// with every embedding as its own cluster and repeatedly merge the two most
// similar clusters, stopping once the closest remaining pair is less similar than
// `mergeSim` (a new merge would fuse two genuinely different voices). `maxSpeakers`
// is a hard ceiling so a pathological meeting can't explode into dozens of labels.
// Returns an array of integer cluster ids aligned to `embs`.
function clusterEmbeddings(embs, { mergeSim = 0.5, maxSpeakers = 8 } = {}) {
  const n = embs.length;
  if (n <= 1) return n === 1 ? [0] : [];

  const norm = embs.map(l2normalize);
  // Pairwise cluster-similarity matrix (average linkage). sim[i][j] is maintained
  // as the average similarity between the two clusters currently rooted at i / j.
  const sim = Array.from({ length: n }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const s = dot(norm[i], norm[j]);
      sim[i][j] = s; sim[j][i] = s;
    }
  }

  const active = new Set(Array.from({ length: n }, (_, i) => i));
  const size = new Array(n).fill(1);
  const members = Array.from({ length: n }, (_, i) => [i]);

  while (active.size > 1) {
    // Find the most-similar active pair.
    let best = -Infinity, bi = -1, bj = -1;
    const arr = [...active];
    for (let x = 0; x < arr.length; x++) {
      for (let y = x + 1; y < arr.length; y++) {
        const i = arr[x], j = arr[y];
        if (sim[i][j] > best) { best = sim[i][j]; bi = i; bj = j; }
      }
    }
    // Stop once we're at/under the ceiling AND the best merge is too weak.
    if (active.size <= maxSpeakers && best < mergeSim) break;

    // Merge bj into bi; Lance-Williams average-linkage update of bi's similarities.
    const ni = size[bi], nj = size[bj];
    for (const k of active) {
      if (k === bi || k === bj) continue;
      const s = (ni * sim[bi][k] + nj * sim[bj][k]) / (ni + nj);
      sim[bi][k] = s; sim[k][bi] = s;
    }
    size[bi] = ni + nj;
    members[bi] = members[bi].concat(members[bj]);
    active.delete(bj);
  }

  // Assign compact ids (0..k-1) in order of first appearance for stable labels.
  const labels = new Array(n).fill(0);
  let id = 0;
  for (const rep of active) {
    for (const m of members[rep]) labels[m] = id;
    id++;
  }
  return labels;
}

/**
 * Fold clusters smaller than `minCluster` into the nearest surviving one.
 *
 * "Nearest" is cosine similarity to the cluster CENTROID (the mean of its
 * normalized embeddings), not to a single member — one outlier member would
 * otherwise decide where a whole group lands.
 *
 * Every cluster being small (a two-person call with three segments each) is a
 * real case, so if NOTHING clears the bar the labels are returned untouched
 * rather than collapsing the meeting to one speaker.
 *
 * Returns compacted ids, 0..k-1, in order of first appearance.
 */
function _absorbSmallClusters(embs, labels, minCluster) {
  if (!(minCluster > 1) || !labels.length) return labels;
  const counts = new Map();
  for (const l of labels) counts.set(l, (counts.get(l) || 0) + 1);
  const big = [...counts.keys()].filter((l) => counts.get(l) >= minCluster);
  if (!big.length || big.length === counts.size) return labels;

  const norm = embs.map(l2normalize);
  const dim = norm[0] ? norm[0].length : 0;
  const centroid = new Map();
  for (const l of big) {
    const c = new Float32Array(dim);
    let n = 0;
    for (let i = 0; i < labels.length; i++) {
      if (labels[i] !== l) continue;
      for (let d = 0; d < dim; d++) c[d] += norm[i][d];
      n++;
    }
    if (n) for (let d = 0; d < dim; d++) c[d] /= n;
    centroid.set(l, l2normalize(c));
  }

  const out = labels.slice();
  for (let i = 0; i < labels.length; i++) {
    if (counts.get(labels[i]) >= minCluster) continue;
    let best = big[0], bestS = -Infinity;
    for (const l of big) {
      const s = dot(norm[i], centroid.get(l));
      if (s > bestS) { bestS = s; best = l; }
    }
    out[i] = best;
  }

  // Compact so the caller's "Speaker N" numbering has no gaps.
  const remap = new Map();
  for (const l of out) if (!remap.has(l)) remap.set(l, remap.size);
  return out.map((l) => remap.get(l));
}

// Relabel the far-end segments of a meeting by voice.
//   segments : [{ speaker, start, end, embedding? }]  (sorted or not)
//   opts.baseLabel : the label to split (default 'others'); everything else
//                    (e.g. 'Me') passes through untouched.
// Segments whose speaker !== baseLabel are returned unchanged. Base segments that
// carry an embedding are clustered; base segments too short to have one inherit
// the nearest-in-time labeled neighbor. Returns { segments, speakers, sizes }.
function assignSpeakers(segments, { mergeSim = 0.5, maxSpeakers = 8, baseLabel = 'others', minCluster = 3 } = {}) {
  const baseIdx = [];
  for (let i = 0; i < segments.length; i++) if (segments[i].speaker === baseLabel) baseIdx.push(i);

  const withEmb = baseIdx.filter((i) => Array.isArray(segments[i].embedding) && segments[i].embedding.length);
  if (withEmb.length === 0) return { segments, speakers: 0, sizes: [] };

  let labels = clusterEmbeddings(withEmb.map((i) => segments[i].embedding), { mergeSim, maxSpeakers });

  // ── A SPEAKER HAS TO SAY MORE THAN ONE THING ────────────────────────────
  // Clustering alone will happily mint a whole person out of a single odd
  // segment — a cough, a notification chime, one clipped word, a moment of two
  // people talking over each other. That error is far worse than the opposite
  // one: an extra "Speaker 4" puts a name on a decision nobody made, while
  // merging a rare voice into a neighbour only under-splits a transcript that
  // still reads correctly. So a cluster below `minCluster` segments is not a
  // speaker; its segments are folded into the nearest REAL cluster by
  // embedding similarity, which is where they most likely belonged.
  labels = _absorbSmallClusters(withEmb.map((i) => segments[i].embedding), labels, minCluster);

  const labelByIdx = new Map();
  withEmb.forEach((i, k) => labelByIdx.set(i, labels[k]));

  // Base segments without an embedding (too short to fingerprint reliably) inherit
  // the closest labeled base segment by start time — speech is locally contiguous,
  // so the nearest neighbor is almost always the same speaker.
  for (const i of baseIdx) {
    if (labelByIdx.has(i)) continue;
    let bestD = Infinity, bestL = 0;
    for (const j of withEmb) {
      const d = Math.abs(segments[j].start - segments[i].start);
      if (d < bestD) { bestD = d; bestL = labelByIdx.get(j); }
    }
    labelByIdx.set(i, bestL);
  }

  const sizes = [];
  for (const v of labelByIdx.values()) sizes[v] = (sizes[v] || 0) + 1;
  const speakers = sizes.filter((x) => x > 0).length;

  // "Speaker 2/3/4…" for the far-end voices; "Me" (mic) is conceptually Speaker 1.
  const out = segments.map((s, i) =>
    labelByIdx.has(i) ? { ...s, speaker: `Speaker ${labelByIdx.get(i) + 2}` } : s
  );
  return { segments: out, speakers, sizes };
}

// ── ONLINE (LIVE) SPEAKER ASSIGNMENT ─────────────────────────────────────────
// The clustering above is post-hoc: it needs every embedding at once, so it can
// only run at stop(). The LIVE transcript therefore shows "others" for the whole
// far end until the meeting ends. This assigner gives a PROVISIONAL label the
// moment a segment arrives, by matching its embedding against the running
// speakers seen so far and spinning up a new one when nothing is close enough.
//
// It is greedy and order-dependent — the first segment of a voice defines that
// voice, and a noisy early segment can mis-seed — so it is deliberately NOT the
// authority: assignSpeakers still re-clusters globally at stop and that is what
// the saved transcript uses. The live labels are a hint, and may renumber when
// the final pass lands. Same math (cosine on L2-normalized vectors), same
// mergeSim threshold, so live and final agree in the common case.
function createOnlineAssigner({ mergeSim = 0.5, maxSpeakers = 8 } = {}) {
  const centroids = [];   // L2-normalized running means, one per live speaker
  const counts = [];
  return {
    /** @returns {number|null} 0-based speaker index, or null for no embedding. */
    assign(embedding) {
      if (!Array.isArray(embedding) || !embedding.length) return null;
      const v = l2normalize(embedding);
      let best = -1, bestSim = -Infinity;
      for (let i = 0; i < centroids.length; i++) {
        const s = dot(v, centroids[i]);
        if (s > bestSim) { bestSim = s; best = i; }
      }
      if (best >= 0 && bestSim >= mergeSim) {
        // Fold into the running centroid so it tracks the voice over the meeting.
        const n = counts[best] + 1;
        const c = centroids[best];
        for (let d = 0; d < c.length; d++) c[d] = (c[d] * counts[best] + v[d]) / n;
        centroids[best] = l2normalize(c);
        counts[best] = n;
        return best;
      }
      if (centroids.length < maxSpeakers) {
        centroids.push(v); counts.push(1);
        return centroids.length - 1;
      }
      return best >= 0 ? best : 0;   // at the ceiling — nearest wins
    },
    get speakers() { return centroids.length; },
  };
}

// Map far-end segments to the diarization REGIONS produced by the sherpa-onnx
// pipeline (segmentation + embedding + self-calibrated clustering, ADR 0009),
// which is the authoritative diarizer both live and at stop — ONE function for
// both callers, so the live view can never disagree with the saved transcript.
//
// WORD-LEVEL re-segmentation (whisperX-style). A whisper window is ~4-6s and can
// span a speaker change ("Look, he's back now." | "You want a train?"), so
// labelling the whole segment with one speaker is wrong. When a far-end segment
// carries per-word times (`words`), split it at the word where the diarization
// region (speaker) changes, so each piece gets the RIGHT speaker. Segments
// without word times get the region they OVERLAP most (nearest region by
// midpoint if a gap dropped them).
//
// Voices are numbered by WHEN EACH FIRST SPEAKS IN THE TRANSCRIPT — the order
// clusters first appear among the runs that actually carry text, NOT among all
// diarization regions. Most regions never get an emitted whisper segment
// (dropped as silence or low confidence), so numbering by region appearance
// leaves gaps and makes the live numbers climb out of step with the final
// (2, 4, 8, 11, … instead of 2, 3, 4). The server compacts the final labels the
// same way (by appearance among segments), so this keeps LIVE and FINAL in sync
// and contiguous, from Speaker 1 (the mic side is "Me", not a number). It is
// also stable across the live re-runs: we always diarize from t=0, so
// who-speaks-first-in-the-transcript does not change as audio grows.
//
// `others` are the far-end segments; `regions` are {start,end,speaker} on the
// far-end PCM clock; `off` is the segment→PCM clock offset (0 for whisper, the
// dump start for mac-native). Returns
// { segments: [{speaker:"Speaker N", text, start, end, confidence}], speakers,
//   bySource: Map(source segment → its emitted pieces, in order) }
// and does NOT mutate the inputs, so the live pass can relabel the UI while the
// stored segments stay "others" until the authoritative pass at stop. `bySource`
// is what the LIVE view needs: it relabels lines already on screen by their
// source segment, so it has to know which pieces came from which line.
function resegmentBySpeaker(others, regions, off = 0) {
  const bySource = new Map();
  if (!Array.isArray(others) || !Array.isArray(regions) || !regions.length) {
    return { segments: Array.isArray(others) ? others : [], speakers: 0, bySource };
  }
  // Cluster a point in time (segment clock) → region speaker id: the region that
  // contains it, else the nearest region by midpoint.
  const clusterAt = (t) => {
    const x = t - off;
    for (const r of regions) if (x >= r.start && x < r.end) return r.speaker;
    let best = null, bd = Infinity;
    for (const r of regions) { const d = Math.abs((r.start + r.end) / 2 - x); if (d < bd) { bd = d; best = r; } }
    return best ? best.speaker : null;
  };

  // 1. Turn each far-end segment into one or more single-speaker RUNS.
  const runs = [];
  for (const s of others) {
    const finite = Number.isFinite(s.start) && Number.isFinite(s.end);
    const words = Array.isArray(s.words) && s.words.length ? s.words : null;
    if (!finite) { runs.push({ src: s, start: s.start, end: s.end, text: s.text, confidence: s.confidence, cluster: null }); continue; }
    if (!words) {
      // No per-word times → whole-segment overlap assignment (prior behaviour).
      const a = s.start - off, b = s.end - off;
      let best = null, bestOv = 0;
      for (const r of regions) { const ov = Math.min(b, r.end) - Math.max(a, r.start); if (ov > bestOv) { bestOv = ov; best = r; } }
      runs.push({ src: s, start: s.start, end: s.end, text: s.text, confidence: s.confidence, cluster: best ? best.speaker : clusterAt((s.start + s.end) / 2) });
      continue;
    }
    // Split the words into consecutive same-speaker runs. A word is placed by its
    // ANCHOR: the midpoint for interior words, but the inner edge for the first
    // and last word of the segment. whisper.cpp pins a segment's first token to
    // the window start and its last token to the window end, so on a hard-cut
    // window the first word "starts" inside the previous speaker's re-fed tail
    // and the last word "ends" inside the next speaker's turn — "I do." came
    // back as "I" (them) + "do." (him). The edge a word shares with its
    // neighbour is the model's own estimate and is not stretched.
    const timed = words.filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end));
    const anchorOf = (w, i) => {
      if (timed.length < 2) return (w.start + w.end) / 2;
      if (i === 0) return w.end;
      if (i === timed.length - 1) return w.start;
      return (w.start + w.end) / 2;
    };
    let cur = null;
    for (let i = 0; i < timed.length; i++) {
      const w = timed[i];
      const cl = clusterAt(anchorOf(w, i));
      if (cur && cl === cur.cluster) { cur.end = w.end; cur.text += w.text; }
      else { if (cur) runs.push(cur); cur = { src: s, start: w.start, end: w.end, text: w.text, confidence: s.confidence, cluster: cl }; }
    }
    if (cur) runs.push(cur);
    else runs.push({ src: s, start: s.start, end: s.end, text: s.text, confidence: s.confidence, cluster: clusterAt((s.start + s.end) / 2) });
  }

  // 2. Number clusters by first appearance in the transcript (time order), from
  //    Speaker 1. The mic channel is labelled "Me" everywhere the user sees it
  //    live, so a far end that starts at 2 reads as a missing person ("where is
  //    speaker 1?" — a podcast with the user silent showed only 2 and 3). The
  //    server compacts these numbers again on save (server/meetingSpeakers.js),
  //    among the ANONYMOUS labels only — "Me" is not one of them, so nothing
  //    downstream depends on the start value and nothing renumbers the user.
  const rank = new Map();
  let next = 1;
  for (const r of runs.slice().sort((x, y) => x.start - y.start)) {
    if (r.cluster != null && !rank.has(r.cluster)) rank.set(r.cluster, next++);
  }

  // 3. Emit clean segments (trim; drop empties).
  const segments = [];
  for (const r of runs) {
    const text = String(r.text || '').trim();
    if (!text) continue;
    const speaker = (r.cluster != null && rank.has(r.cluster)) ? `Speaker ${rank.get(r.cluster)}` : 'others';
    const out = { speaker, text, start: r.start, end: r.end, confidence: r.confidence };
    segments.push(out);
    const pieces = bySource.get(r.src);
    if (pieces) pieces.push(out); else bySource.set(r.src, [out]);
  }
  // `rank` — cluster id → N in "Speaker N" — is what lets a caller map a final
  // label back to the diarizer's cluster (its centroid, for voice profiles).
  return { segments, speakers: rank.size, bySource, rank };
}

// The far end earns each speaker: a voice founds one only with at least
// `founderSec` of self-consistent audio (speaker-cluster.js MIN_FOUNDER_SEC,
// reported by the diarizer with its regions); anything shorter follows an
// existing speaker and never becomes a person. The mic side got "Me" for free —
// so a 0.3 s "I." the mic caught at 0:02 of a three-host podcast, with nothing
// else on the mic for 159 s, was saved as a FOURTH person. Hold the mic to the
// same bar: the VAD's voiced count under its surviving lines (after the echo
// gate and the text dedup), summed over the meeting, must reach founderSec, or
// the mic was not a participant and its fragments go.
//
// Fail-open like the voice gate: no bar (diarizer did not run, or fell back to
// the fixed cut, which founds nothing) or a line without a voiced count (mac-
// native, no VAD) keeps everything. Returns { segments, dropped, voicedMs }.
function unfoundedMic(segments, founderSec) {
  const me = segments.filter((s) => s.speaker === 'Me');
  if (!me.length || !(founderSec > 0) || me.some((s) => !Number.isFinite(s.voicedMs))) {
    return { segments, dropped: [], voicedMs: null };
  }
  const voicedMs = me.reduce((n, s) => n + s.voicedMs, 0);
  if (voicedMs >= founderSec * 1000) return { segments, dropped: [], voicedMs };
  return { segments: segments.filter((s) => s.speaker !== 'Me'), dropped: me, voicedMs };
}

module.exports = { assignSpeakers, clusterEmbeddings, l2normalize, _absorbSmallClusters, createOnlineAssigner, resegmentBySpeaker, unfoundedMic };
