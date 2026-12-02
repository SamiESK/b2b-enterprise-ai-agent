'use strict';


function l2normalize(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function clusterEmbeddings(embs, { mergeSim = 0.5, maxSpeakers = 8 } = {}) {
  const n = embs.length;
  if (n <= 1) return n === 1 ? [0] : [];

  const norm = embs.map(l2normalize);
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
    let best = -Infinity, bi = -1, bj = -1;
    const arr = [...active];
    for (let x = 0; x < arr.length; x++) {
      for (let y = x + 1; y < arr.length; y++) {
        const i = arr[x], j = arr[y];
        if (sim[i][j] > best) { best = sim[i][j]; bi = i; bj = j; }
      }
    }
    if (active.size <= maxSpeakers && best < mergeSim) break;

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

  const labels = new Array(n).fill(0);
  let id = 0;
  for (const rep of active) {
    for (const m of members[rep]) labels[m] = id;
    id++;
  }
  return labels;
}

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

  const remap = new Map();
  for (const l of out) if (!remap.has(l)) remap.set(l, remap.size);
  return out.map((l) => remap.get(l));
}

function assignSpeakers(segments, { mergeSim = 0.5, maxSpeakers = 8, baseLabel = 'others', minCluster = 3 } = {}) {
  const baseIdx = [];
  for (let i = 0; i < segments.length; i++) if (segments[i].speaker === baseLabel) baseIdx.push(i);

  const withEmb = baseIdx.filter((i) => Array.isArray(segments[i].embedding) && segments[i].embedding.length);
  if (withEmb.length === 0) return { segments, speakers: 0, sizes: [] };

  let labels = clusterEmbeddings(withEmb.map((i) => segments[i].embedding), { mergeSim, maxSpeakers });

  labels = _absorbSmallClusters(withEmb.map((i) => segments[i].embedding), labels, minCluster);

  const labelByIdx = new Map();
  withEmb.forEach((i, k) => labelByIdx.set(i, labels[k]));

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

  const out = segments.map((s, i) =>
    labelByIdx.has(i) ? { ...s, speaker: `Speaker ${labelByIdx.get(i) + 2}` } : s
  );
  return { segments: out, speakers, sizes };
}

function createOnlineAssigner({ mergeSim = 0.5, maxSpeakers = 8 } = {}) {
  const centroids = [];
  const counts = [];
  return {
    assign(embedding) {
      if (!Array.isArray(embedding) || !embedding.length) return null;
      const v = l2normalize(embedding);
      let best = -1, bestSim = -Infinity;
      for (let i = 0; i < centroids.length; i++) {
        const s = dot(v, centroids[i]);
        if (s > bestSim) { bestSim = s; best = i; }
      }
      if (best >= 0 && bestSim >= mergeSim) {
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
      return best >= 0 ? best : 0;
    },
    get speakers() { return centroids.length; },
  };
}

function resegmentBySpeaker(others, regions, off = 0) {
  const bySource = new Map();
  if (!Array.isArray(others) || !Array.isArray(regions) || !regions.length) {
    return { segments: Array.isArray(others) ? others : [], speakers: 0, bySource };
  }
  const clusterAt = (t) => {
    const x = t - off;
    for (const r of regions) if (x >= r.start && x < r.end) return r.speaker;
    let best = null, bd = Infinity;
    for (const r of regions) { const d = Math.abs((r.start + r.end) / 2 - x); if (d < bd) { bd = d; best = r; } }
    return best ? best.speaker : null;
  };

  const runs = [];
  for (const s of others) {
    const finite = Number.isFinite(s.start) && Number.isFinite(s.end);
    const words = Array.isArray(s.words) && s.words.length ? s.words : null;
    if (!finite) { runs.push({ src: s, start: s.start, end: s.end, text: s.text, confidence: s.confidence, cluster: null }); continue; }
    if (!words) {
      const a = s.start - off, b = s.end - off;
      let best = null, bestOv = 0;
      for (const r of regions) { const ov = Math.min(b, r.end) - Math.max(a, r.start); if (ov > bestOv) { bestOv = ov; best = r; } }
      runs.push({ src: s, start: s.start, end: s.end, text: s.text, confidence: s.confidence, cluster: best ? best.speaker : clusterAt((s.start + s.end) / 2) });
      continue;
    }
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

  const rank = new Map();
  let next = 1;
  for (const r of runs.slice().sort((x, y) => x.start - y.start)) {
    if (r.cluster != null && !rank.has(r.cluster)) rank.set(r.cluster, next++);
  }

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
  return { segments, speakers: rank.size, bySource, rank };
}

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
