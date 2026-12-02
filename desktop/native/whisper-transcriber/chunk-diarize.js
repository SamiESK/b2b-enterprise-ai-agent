'use strict';

const fs = require('fs');

const CLIP_MIN_SEC = 0.25;
const EDGE_EPS = 0.02;

function clipToOwn(segs, windowStart, ownFrom, ownTo) {
  const out = [];
  for (const s of Array.isArray(segs) ? segs : []) {
    if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    const a = Math.max(windowStart + s.start, ownFrom), b = Math.min(windowStart + s.end, ownTo);
    if (b - a >= CLIP_MIN_SEC) out.push({ start: a, end: b });
  }
  return out.sort((x, y) => (x.start - y.start) || (x.end - y.end));
}

function stitch(regions, pending, { ownFrom, ownTo, final = false }) {
  const rs = (Array.isArray(regions) ? regions : []).map((r) => ({ start: r.start, end: r.end }));
  const commit = [];
  if (pending && Number.isFinite(pending.start) && Number.isFinite(pending.end)) {
    const i = rs.findIndex((r) => r.start <= ownFrom + EDGE_EPS);
    if (i >= 0) rs[i] = { start: Math.min(pending.start, rs[i].start), end: Math.max(pending.end, rs[i].end) };
    else commit.push({ start: pending.start, end: pending.end });
  }
  let next = null;
  if (!final) {
    for (let k = rs.length - 1; k >= 0; k--) {
      if (rs[k].end >= ownTo - EDGE_EPS) { next = rs[k]; rs.splice(k, 1); break; }
    }
  }
  return { commit: commit.concat(rs).sort((x, y) => (x.start - y.start) || (x.end - y.end)), pending: next };
}


function encodeVec(v) {
  if (!v || !v.length) return null;
  const f = v instanceof Float32Array ? v : Float32Array.from(v);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64');
}

function decodeVec(s) {
  if (typeof s !== 'string' || !s) return null;
  const b = Buffer.from(s, 'base64');
  if (!b.length || b.length % 4) return null;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}

const pieceKey = (a, b) => `${a.toFixed(3)} ${b.toFixed(3)}`;

function regionLine(chunk, u) {
  return { t: 'r', c: chunk, s: u.start, e: u.end, v: encodeVec(u.emb), a: encodeVec(u.embA), b: encodeVec(u.embB), p: (u.curve || []).map((q) => [q.t, q.d]) };
}

function pieceLine(u) {
  return { t: 'p', s: u.start, e: u.end, v: encodeVec(u.emb), a: encodeVec(u.embA), b: encodeVec(u.embB) };
}

function appendStore(file, lines) {
  if (!lines.length) return;
  fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function parseLines(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { }
  }
  return out;
}

function readStore(file) {
  const regions = [], pieces = new Map();
  for (const l of parseLines(file)) {
    if (!l || !Number.isFinite(l.s) || !Number.isFinite(l.e)) continue;
    const u = { start: l.s, end: l.e, emb: decodeVec(l.v), embA: decodeVec(l.a), embB: decodeVec(l.b) };
    if (l.t === 'r') regions.push({ ...u, chunk: l.c, curve: Array.isArray(l.p) ? l.p.map(([t, d]) => ({ t, d })) : [] });
    else if (l.t === 'p') pieces.set(pieceKey(l.s, l.e), u);
  }
  regions.sort((x, y) => (x.start - y.start) || (x.end - y.end));
  return { regions, pieces };
}

function pruneStore(file, ownFrom) {
  const lines = parseLines(file);
  const keep = lines.filter((l) => l && (l.t !== 'r' || !(Number(l.c) >= ownFrom - EDGE_EPS)));
  if (keep.length === lines.length) return 0;
  fs.writeFileSync(file, keep.length ? keep.map((l) => JSON.stringify(l)).join('\n') + '\n' : '');
  return lines.length - keep.length;
}

module.exports = { clipToOwn, stitch, encodeVec, decodeVec, pieceKey, regionLine, pieceLine, appendStore, readStore, pruneStore, CLIP_MIN_SEC, EDGE_EPS };
