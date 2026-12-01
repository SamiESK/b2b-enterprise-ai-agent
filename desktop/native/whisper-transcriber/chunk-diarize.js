'use strict';
/**
 * Chunked diarization, the pure half: which regions a chunk keeps, how a region that runs across
 * a chunk's edge is joined to its continuation, and the store the chunks of one meeting share.
 * No models and no native code here. diarize-audio.js (mode 'chunk') does the audio work around
 * it, and lib/localMeetingStream.js schedules the chunks (docs/adr/0026).
 *
 * WHY. The speaker pass read the whole meeting after End: a 38-minute meeting is 2,266 s of audio
 * in one pass, minutes of work and gigabytes of memory, all after the user pressed End. The live
 * view meanwhile re-ran it on the whole recording so far, again and again. In chunks, each stretch
 * of the meeting is read once, as it arrives, by a short-lived process whose memory goes when it
 * exits. What is kept is a few kB per region (its voiceprints and its turn-recovery curve), and
 * End has only the last chunk and the grouping left.
 *
 * A CHUNK owns [ownFrom, ownTo) of the far-end file and reads OVERLAP seconds either side, so the
 * boundary model (10 s windows) has full context at both edges of what the chunk keeps. It keeps
 * the boundary pass's regions clipped to what it owns. A region still running at ownTo is PENDING:
 * it is not embedded yet, and the next chunk joins it to its own first region when that one
 * starts at the edge (it was clipped there too). A monologue across chunks stays one region, as
 * the whole-file pass would see it.
 */

const fs = require('fs');

const CLIP_MIN_SEC = 0.25;   // a sliver left by clipping at a chunk's edge is not a region
const EDGE_EPS = 0.02;       // "at the edge": within this of it

/** A chunk's boundary-pass regions, on the file clock, clipped to [ownFrom, ownTo). */
function clipToOwn(segs, windowStart, ownFrom, ownTo) {
  const out = [];
  for (const s of Array.isArray(segs) ? segs : []) {
    if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    const a = Math.max(windowStart + s.start, ownFrom), b = Math.min(windowStart + s.end, ownTo);
    if (b - a >= CLIP_MIN_SEC) out.push({ start: a, end: b });
  }
  return out.sort((x, y) => (x.start - y.start) || (x.end - y.end));
}

/**
 * Joins a chunk's clipped regions to the region the chunk before left pending, and decides what
 * this chunk commits. `pending` ({start, end}, ending at this chunk's ownFrom) continues into the
 * first region when that one starts at ownFrom; otherwise it ends where it was clipped. The region
 * still running at ownTo is left pending, unless this is the final chunk.
 * Returns { commit: [{start, end}], pending: {start, end} | null }, commit in time order.
 */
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

// ── The store: one JSON line per region the meeting's chunks committed ({t:'r'}), and per piece
// of a cut region already embedded ({t:'p'}, so a piece is embedded once however many times the
// grouping runs). Voiceprints are Float32 in base64: exact, and a third the size of JSON numbers.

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

/** A committed region's store line. `chunk` is the ownFrom of the chunk that committed it. */
function regionLine(chunk, u) {
  return { t: 'r', c: chunk, s: u.start, e: u.end, v: encodeVec(u.emb), a: encodeVec(u.embA), b: encodeVec(u.embB), p: (u.curve || []).map((q) => [q.t, q.d]) };
}

function pieceLine(u) {
  return { t: 'p', s: u.start, e: u.end, v: encodeVec(u.emb), a: encodeVec(u.embA), b: encodeVec(u.embB) };
}

/** Every line in one write: a chunk killed mid-way leaves at most one torn line, which readStore skips. */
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
    try { out.push(JSON.parse(line)); } catch { /* a line torn by a killed chunk */ }
  }
  return out;
}

/**
 * The store's regions, in time order, with their voiceprints and curves, and the pieces already
 * embedded (key → {emb, embA, embB}).
 */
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

/**
 * Drops the regions committed by a chunk at or after `ownFrom` — what an earlier attempt at this
 * chunk wrote before it was killed — so a retried chunk does not count its regions twice.
 */
function pruneStore(file, ownFrom) {
  const lines = parseLines(file);
  const keep = lines.filter((l) => l && (l.t !== 'r' || !(Number(l.c) >= ownFrom - EDGE_EPS)));
  if (keep.length === lines.length) return 0;
  fs.writeFileSync(file, keep.length ? keep.map((l) => JSON.stringify(l)).join('\n') + '\n' : '');
  return lines.length - keep.length;
}

module.exports = { clipToOwn, stitch, encodeVec, decodeVec, pieceKey, regionLine, pieceLine, appendStore, readStore, pruneStore, CLIP_MIN_SEC, EDGE_EPS };
