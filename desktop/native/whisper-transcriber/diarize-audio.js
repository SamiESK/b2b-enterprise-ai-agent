#!/usr/bin/env node
'use strict';


const fs = require('fs');
const { clusterSpeakers, MIN_FOUNDER_SEC, LAMBDA, _internal: { l2 } } = require('./speaker-cluster');
const { _internal: _sc } = require('./speaker-cluster');
const { splitRegions, cutsFromCurves, contrastCurve } = require('./region-split');
const { clipToOwn, stitch, pieceKey, regionLine, pieceLine, appendStore, readStore, pruneStore } = require('./chunk-diarize');

const BOUNDARY_THRESHOLD = 0.3;
const MIN_HALVES_SEC = 1.0;
const MIN_EMBED_SEC = 0.25;
const MAX_EMBED_SEC = 60;
const SPLIT_HOP_SEC = 0.25;
const COUNT_BUDGET_SHARE = 0.85;
const RELEASE_SEC = 120;
const PIECE_ENV = process.env.QM_DIARIZE_PIECE_SEC;
const CHUNK_PIECE_SEC = PIECE_ENV != null && PIECE_ENV !== '' && Number(PIECE_ENV) >= 0 ? Number(PIECE_ENV) : 10;
const PROVIDER = /^(cpu|coreml)$/.test(String(process.env.QM_DIARIZE_PROVIDER || '').toLowerCase()) ? String(process.env.QM_DIARIZE_PROVIDER).toLowerCase() : 'cpu';
const SHIFT = Number(process.env.QM_DIARIZE_SHIFT) > 0 && Number(process.env.QM_DIARIZE_SHIFT) < 1 ? Number(process.env.QM_DIARIZE_SHIFT) : null;
let collect = null;
try { require('v8').setFlagsFromString('--expose-gc'); collect = require('vm').runInNewContext('gc'); } catch { }
function settle() { if (collect) collect(); return new Promise((resolve) => setImmediate(resolve)); }

const STARTED_AT = Date.now();

function usage() {
  const out = { wallMs: Date.now() - STARTED_AT };
  try {
    const u = process.resourceUsage();
    out.cpuMs = Math.round((u.userCPUTime + u.systemCPUTime) / 1000);
    out.maxRssMB = Math.round(u.maxRSS / 1024);
  } catch { }
  return out;
}

function peakMB() {
  try { return Math.round(process.resourceUsage().maxRSS / 1024); } catch { return null; }
}

function emit(o) { try { process.stdout.write(JSON.stringify(o && o.type === 'regions' ? { ...o, usage: usage() } : o) + '\n'); } catch {} }
function dbg(m) { try { process.stderr.write(`[diarize-audio] ${m}\n`); } catch {} }

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => resolve(buf));
  });
}

function readPcmFloat(path) {
  const buf = fs.readFileSync(path);
  const n = Math.floor(buf.length / 2);
  const f32 = new Float32Array(n);
  for (let i = 0; i < n; i++) f32[i] = buf.readInt16LE(i * 2) / 32768;
  return f32;
}

function readSpan(fd, a, b, sampleRate) {
  const s0 = Math.max(0, Math.floor(a * sampleRate)), s1 = Math.max(s0, Math.floor(b * sampleRate));
  const buf = Buffer.alloc((s1 - s0) * 2);
  const got = buf.length ? fs.readSync(fd, buf, 0, buf.length, s0 * 2) : 0;
  const n = got >> 1, f32 = new Float32Array(n);
  for (let i = 0; i < n; i++) f32[i] = buf.readInt16LE(i * 2) / 32768;
  return { samples: f32, baseSample: s0 };
}

function embedSpan(ext, samples, sampleRate, baseSample, a, b, pieceSec = 0) {
  const n = samples.length;
  let s0 = Math.max(0, Math.floor(a * sampleRate) - baseSample), s1 = Math.min(n, Math.floor(b * sampleRate) - baseSample);
  if (s1 - s0 < sampleRate * MIN_EMBED_SEC) return null;
  if (s1 - s0 > sampleRate * MAX_EMBED_SEC) { const mid = (s0 + s1) >> 1, half = Math.floor(sampleRate * MAX_EMBED_SEC / 2); s0 = mid - half; s1 = mid + half; }
  const piece = pieceSec > 0 ? Math.floor(pieceSec * sampleRate) : 0;
  if (piece && s1 - s0 > piece) {
    const k = Math.ceil((s1 - s0) / piece), len = Math.floor((s1 - s0) / k);
    let sum = null, got = 0;
    for (let i = 0; i < k; i++) {
      const p0 = s0 + i * len, p1 = i === k - 1 ? s1 : p0 + len;
      const v = computeEmbedding(ext, samples.subarray(p0, p1), sampleRate);
      if (!v || !v.length) continue;
      const u = l2(v);
      if (!sum) sum = new Float32Array(u.length);
      for (let j = 0; j < u.length; j++) sum[j] += u[j];
      got++;
    }
    return got ? { v: sum.map((x) => x / got), sec: (s1 - s0) / sampleRate } : null;
  }
  const v = computeEmbedding(ext, samples.subarray(s0, s1), sampleRate);
  return v ? { v, sec: (s1 - s0) / sampleRate } : null;
}

function computeEmbedding(ext, samples, sampleRate) {
  const st = ext.createStream();
  st.acceptWaveform({ samples, sampleRate });
  st.inputFinished();
  return ext.isReady(st) ? ext.compute(st, false) : null;
}

function onProvider(make) {
  if (PROVIDER !== 'cpu') {
    try { return { obj: make(PROVIDER), provider: PROVIDER }; } catch (e) { dbg(`${PROVIDER} unavailable (${e.message}); running on the CPU`); }
  }
  return { obj: make('cpu'), provider: 'cpu' };
}

function unitFor(s, embed) {
  const emb = embed(s.start, s.end);
  if (!emb) return null;
  const dur = s.end - s.start;
  let embA = null, embB = null;
  if (dur >= MIN_HALVES_SEC) { const mid = s.start + dur / 2; embA = embed(s.start, mid); embB = embed(mid, s.end); }
  return { start: s.start, end: s.end, emb, embA: embA && embB ? embA : null, embB: embA && embB ? embB : null };
}

function labelRegions(segs, units, unitOf, deadline) {
  const { labels, k, founders, eligible, timedOut, trace } = clusterSpeakers(units, { deadline });
  const centroids = [];
  for (let ci = 0; ci < k; ci++) {
    const vecs = [], w = [];
    units.forEach((u, i) => { if (labels[i] === ci && u.emb && u.emb.length) { vecs.push(_sc.l2(u.emb)); w.push(Math.max(0.01, u.end - u.start)); } });
    centroids.push(vecs.length ? Array.from(_sc.centroid(vecs, w), (x) => Math.round(x * 1e4) / 1e4) : null);
  }
  const regions = segs.map((s, i) => {
    let u = unitOf[i];
    if (u < 0) {
      let bd = Infinity;
      units.forEach((x, j) => { const d = Math.min(Math.abs(x.start - s.end), Math.abs(x.end - s.start)); if (d < bd) { bd = d; u = j; } });
    }
    return { start: s.start, end: s.end, speaker: labels[u] };
  });
  return { regions, k, founders, eligible, timedOut, trace, centroids };
}

function describeTurns(cut) {
  return cut.cuts.length
    ? `cut ${cut.split} region(s) at ${cut.cuts.length} turn(s) the boundary pass merged (${cut.cuts.map((c) => `${c.t.toFixed(2)}s d${c.d.toFixed(2)}`).join(', ')}; same-voice floor ${cut.floor.toFixed(3)} over ${cut.points} steps)`
    : `no merged turns (same-voice floor ${Number.isFinite(cut.floor) ? cut.floor.toFixed(3) : 'n/a'} over ${cut.points} steps)`;
}

async function diarizeSelfCalibrated(sherpa, segs, samples, sampleRate, embModel, deadline = null) {
  const t0 = Date.now();
  const ext = onProvider((provider) => new sherpa.SpeakerEmbeddingExtractor({ model: embModel, numThreads: 2, provider })).obj;
  let unreleased = 0;
  const release = async () => {
    if (unreleased < RELEASE_SEC) return;
    unreleased = 0;
    await settle();
  };
  const ahead = new Map();
  const embed = (a, b) => {
    const known = ahead.get(`${a} ${b}`);
    if (known !== undefined) return known;
    const r = embedSpan(ext, samples, sampleRate, 0, a, b);
    if (!r) return null;
    unreleased += r.sec;
    return r.v;
  };

  const windows = [];
  splitRegions(segs, (a, b) => { windows.push([a, b]); return null; }, { W: MIN_FOUNDER_SEC, H: SPLIT_HOP_SEC, lambda: LAMBDA });
  for (const [a, b] of windows) { await release(); ahead.set(`${a} ${b}`, embed(a, b)); }
  const cut = splitRegions(segs, (a, b) => { const v = embed(a, b); return v ? l2(v) : null; }, { W: MIN_FOUNDER_SEC, H: SPLIT_HOP_SEC, lambda: LAMBDA });
  ahead.clear();
  segs = cut.regions;
  const tSplit = Date.now();
  const peaks = { split: peakMB() };

  const units = []; const unitOf = new Int32Array(segs.length).fill(-1);
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    await release();
    const u = unitFor(s, embed);
    if (!u) continue;
    unitOf[i] = units.length;
    units.push(u);
  }
  const t1 = Date.now();
  peaks.embed = peakMB();
  const turns = describeTurns(cut);
  if (!units.length) return { regions: segs.map((s) => ({ start: s.start, end: s.end, speaker: 0 })), k: segs.length ? 1 : 0, note: 'no embeddable regions', turns, splitMs: tSplit - t0, embedMs: t1 - tSplit, peakMB: peaks };

  const { regions, k, founders, eligible, timedOut, trace, centroids } = labelRegions(segs, units, unitOf, deadline);
  peaks.cluster = peakMB();
  return { regions, k, founders, eligible, timedOut, trace, turns, centroids, splitMs: tSplit - t0, embedMs: t1 - tSplit, clusterMs: Date.now() - t1, peakMB: peaks };
}

async function runChunk(req, sherpa, { sampleRate, segModel, embModel, minOn, minOff, deadline }) {
  const t0 = Date.now();
  const storePath = req.storePath;
  const final = req.final === true;
  const overlap = Math.max(0, Number(req.overlapSec) || 0);
  const fd = fs.openSync(req.pcmPath, 'r');
  try {
    const fileSec = fs.fstatSync(fd).size / 2 / sampleRate;
    const ownFrom = Math.max(0, Number(req.ownFrom) || 0);
    const ownTo = final || !Number.isFinite(Number(req.ownTo)) ? fileSec : Math.min(fileSec, Number(req.ownTo));
    const pending = req.pending && Number.isFinite(req.pending.start) && Number.isFinite(req.pending.end) ? { start: req.pending.start, end: req.pending.end } : null;
    const peaks = {};
    let provider = PROVIDER;
    const threads = (n, dflt) => (Number.isInteger(n) && n >= 1 && n <= 8 ? n : dflt);
    const boundaryThreads = threads(req.boundaryThreads, 1);
    const embedThreads = threads(req.embedThreads, 2);

    let segs = [];
    if (ownTo > ownFrom) {
      const win = readSpan(fd, Math.max(0, ownFrom - overlap), final ? fileSec : Math.min(fileSec, ownTo + overlap), sampleRate);
      peaks.audio = peakMB();
      if (win.samples.length >= sampleRate) {
        let sd;
        ({ obj: sd, provider } = onProvider((p) => new sherpa.OfflineSpeakerDiarization({
          segmentation: { pyannote: { model: segModel, ...(SHIFT ? { windowShiftRatio: SHIFT } : {}) }, numThreads: boundaryThreads, provider: p },
          embedding: { model: embModel, numThreads: boundaryThreads, provider: p },
          clustering: { numClusters: -1, threshold: BOUNDARY_THRESHOLD },
          minDurationOn: minOn,
          minDurationOff: minOff,
        })));
        segs = clipToOwn(sd.process(win.samples) || [], win.baseSample / sampleRate, ownFrom, ownTo);
        peaks.boundaries = peakMB();
        sd = null; await settle();
      }
    }
    const { commit, pending: next } = stitch(segs, pending, { ownFrom, ownTo, final });
    const tBoundaries = Date.now();

    const ext = onProvider((p) => new sherpa.SpeakerEmbeddingExtractor({ model: embModel, numThreads: embedThreads, provider: p })).obj;
    let unreleased = 0;
    const release = async () => { if (unreleased >= RELEASE_SEC) { unreleased = 0; await settle(); } };
    const embedder = (span) => (a, b) => {
      const r = embedSpan(ext, span.samples, sampleRate, span.baseSample, a, b, CHUNK_PIECE_SEC);
      if (!r) return null;
      unreleased += r.sec;
      return r.v;
    };
    pruneStore(storePath, ownFrom);
    if (commit.length) {
      const span = readSpan(fd, Math.min(...commit.map((r) => r.start)), Math.max(...commit.map((r) => r.end)), sampleRate);
      const embed = embedder(span);
      const unit = (a, b) => { const v = embed(a, b); return v ? l2(v) : null; };
      const lines = [];
      for (const r of commit) {
        await release();
        const u = unitFor(r, embed) || { start: r.start, end: r.end, emb: null, embA: null, embB: null };
        u.curve = r.end - r.start >= 2 * MIN_FOUNDER_SEC - 1e-9 ? contrastCurve(r, unit, MIN_FOUNDER_SEC, SPLIT_HOP_SEC) : [];
        lines.push(regionLine(ownFrom, u));
      }
      appendStore(storePath, lines);
    }
    const tEmbed = Date.now();
    peaks.embed = peakMB();

    const store = readStore(storePath);
    const stored = new Set(store.regions);
    const cut = cutsFromCurves(store.regions, store.regions.map((r) => r.curve), { W: MIN_FOUNDER_SEC, H: SPLIT_HOP_SEC, lambda: LAMBDA });
    const out = cut.regions;
    const units = [], unitOf = new Int32Array(out.length).fill(-1), newPieces = [];
    for (let i = 0; i < out.length; i++) {
      const r = out[i];
      let u;
      if (stored.has(r)) u = r.emb ? { start: r.start, end: r.end, emb: r.emb, embA: r.embA, embB: r.embB } : null;
      else {
        const known = store.pieces.get(pieceKey(r.start, r.end));
        if (known) u = known.emb ? { start: r.start, end: r.end, emb: known.emb, embA: known.embA, embB: known.embB } : null;
        else {
          await release();
          u = unitFor(r, embedder(readSpan(fd, r.start, r.end, sampleRate)));
          newPieces.push(pieceLine(u || { start: r.start, end: r.end, emb: null, embA: null, embB: null }));
        }
      }
      if (u) { unitOf[i] = units.length; units.push(u); }
    }
    appendStore(storePath, newPieces);
    const tPieces = Date.now();

    const coveredSec = next ? next.start : ownTo;
    const chunk = { ownFrom, ownTo, pending: next, coveredSec, committed: commit.length, final };
    const stats = (extra) => ({ mode: 'chunk', provider, boundaryThreads, embedThreads, pieceSec: CHUNK_PIECE_SEC, audioSec: +(ownTo - ownFrom).toFixed(1), boundariesMs: tBoundaries - t0, embedMs: tEmbed - tBoundaries, piecesMs: tPieces - tEmbed, regions: out.length, units: units.length, ...extra, peakMB: peaks });
    if (!units.length) {
      emit({ type: 'regions', regions: out.map((r) => ({ start: r.start, end: r.end, speaker: 0 })), speakers: out.length ? 1 : 0, chunk, stats: stats({}) });
      return;
    }
    const lab = labelRegions(out, units, unitOf, deadline);
    peaks.cluster = peakMB();
    dbg(`chunk ${ownFrom.toFixed(1)}–${ownTo.toFixed(1)}s${final ? ' (final)' : ''}: ${commit.length} committed${next ? `, ${(next.end - next.start).toFixed(1)}s pending` : ''}; the meeting so far: ${out.length} regions, ${lab.k} speaker(s) from ${lab.founders} founders${lab.timedOut ? ' (out of time: the count validated so far)' : ''}; boundaries ${tBoundaries - t0}ms, embed ${tEmbed - tBoundaries}ms, pieces ${tPieces - tEmbed}ms, cluster ${Date.now() - tPieces}ms — ${describeTurns(cut)}`);
    emit({ type: 'regions', regions: lab.regions, speakers: lab.k, founderSec: MIN_FOUNDER_SEC, centroids: lab.centroids, chunk, stats: stats({ clusterMs: Date.now() - tPieces, founders: lab.founders, eligible: lab.eligible, timedOut: !!lab.timedOut, cutRegions: cut.split }) });
  } finally {
    try { fs.closeSync(fd); } catch { }
  }
}

async function main() {
  let req;
  try { req = JSON.parse(await readStdin()); } catch (e) { emit({ type: 'error', error: `bad request: ${e.message}` }); process.exit(1); }

  const { pcmPath, segModel, embModel } = req || {};
  const sampleRate = Number(req && req.sampleRate) || 16000;
  const budgetMs = Number(req && req.budgetMs);
  const deadline = budgetMs > 0 ? STARTED_AT + budgetMs * COUNT_BUDGET_SHARE : null;
  const mode = (req && req.mode) || process.env.QM_DIARIZE_MODE || 'self';
  const threshold = Number.isFinite(Number(req && req.threshold)) ? Number(req.threshold) : 0.7;
  const minOn = Number.isFinite(Number(req && req.minOn)) ? Number(req.minOn) : 0.5;
  const minOff = Number.isFinite(Number(req && req.minOff)) ? Number(req.minOff) : 0.3;

  if (!pcmPath || !segModel || !embModel || !fs.existsSync(pcmPath) || !fs.existsSync(segModel) || !fs.existsSync(embModel)) {
    emit({ type: 'error', error: 'missing pcm or model files' });
    emit({ type: 'regions', regions: [], speakers: 0 });
    return;
  }

  let sherpa;
  try { sherpa = require('sherpa-onnx-node'); }
  catch (e) { emit({ type: 'error', error: `sherpa-onnx-node unavailable: ${e.message}` }); emit({ type: 'regions', regions: [], speakers: 0 }); return; }

  if (mode === 'chunk') {
    if (!req.storePath) { emit({ type: 'error', error: 'chunk without a store' }); emit({ type: 'regions', regions: [], speakers: 0 }); return; }
    try { await runChunk(req, sherpa, { sampleRate, segModel, embModel, minOn, minOff, deadline }); }
    catch (e) { emit({ type: 'error', error: `chunk failed: ${e.message}` }); emit({ type: 'regions', regions: [], speakers: 0 }); }
    return;
  }

  let samples;
  try { samples = readPcmFloat(pcmPath); }
  catch (e) { emit({ type: 'error', error: `cannot read audio: ${e.message}` }); emit({ type: 'regions', regions: [], speakers: 0 }); return; }

  if (samples.length < sampleRate * 1.0) { emit({ type: 'regions', regions: [], speakers: 0 }); return; }
  const peakAudio = peakMB();

  try {
    const t0 = Date.now();
    const selfCal = mode !== 'threshold';
    let sd, sdProvider;
    ({ obj: sd, provider: sdProvider } = onProvider((provider) => new sherpa.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: segModel }, provider },
      embedding: { model: embModel, provider },
      clustering: { numClusters: -1, threshold: selfCal ? BOUNDARY_THRESHOLD : threshold },
      minDurationOn: minOn,
      minDurationOff: minOff,
    })));
    if (sd.sampleRate && sd.sampleRate !== sampleRate) {
      dbg(`sample-rate mismatch: diarizer wants ${sd.sampleRate}, audio is ${sampleRate}`);
    }
    const segs = (sd.process(samples) || []).slice().sort((a, b) => a.start - b.start);
    const peakBoundaries = peakMB();
    if (selfCal) { sd = null; await settle(); }
    const t1 = Date.now();
    const audioSec = (samples.length / sampleRate).toFixed(1);

    if (selfCal) {
      try {
        const r = await diarizeSelfCalibrated(sherpa, segs, samples, sampleRate, embModel, deadline);
        const searched = r.eligible > r.founders ? `${r.founders} of ${r.eligible}` : `${r.founders ?? 0}`;
        dbg(`${r.regions.length} regions (sherpa @${BOUNDARY_THRESHOLD}: ${segs.length} regions, ${new Set(segs.map((s) => s.speaker)).size} raw), ${r.k} speaker(s) self-calibrated from ${searched} founders${r.timedOut ? ' (out of time: the count validated so far)' : ''}, ${audioSec}s: boundaries ${t1 - t0}ms, split ${r.splitMs ?? 0}ms, embed ${r.embedMs ?? 0}ms, cluster ${r.clusterMs ?? 0}ms${r.trace && r.trace.length ? ` [${r.trace.join(' | ')}]` : ''}${r.note ? ` (${r.note})` : ''} — ${r.turns}`);
        const stats = { audioSec: +audioSec, boundariesMs: t1 - t0, splitMs: r.splitMs ?? 0, embedMs: r.embedMs ?? 0, clusterMs: r.clusterMs ?? 0, sherpaRegions: segs.length, founders: r.founders ?? 0, eligible: r.eligible ?? r.founders ?? 0, timedOut: !!r.timedOut, peakMB: { audio: peakAudio, boundaries: peakBoundaries, ...(r.peakMB || {}) }, provider: sdProvider };
        emit({ type: 'regions', regions: r.regions, speakers: r.k, founderSec: MIN_FOUNDER_SEC, centroids: r.centroids || null, stats });
        return;
      } catch (e) {
        dbg(`self-calibration failed (${e.message}); falling back to fixed threshold ${threshold}`);
        const sd2 = new sherpa.OfflineSpeakerDiarization({
          segmentation: { pyannote: { model: segModel } },
          embedding: { model: embModel },
          clustering: { numClusters: -1, threshold },
          minDurationOn: minOn,
          minDurationOff: minOff,
        });
        const segs2 = sd2.process(samples) || [];
        const regions = segs2.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker }));
        const speakers = new Set(regions.map((r) => r.speaker)).size;
        dbg(`${regions.length} regions, ${speakers} speaker(s) @${threshold}, ${audioSec}s in ${Date.now() - t0}ms`);
        emit({ type: 'regions', regions, speakers, stats: { audioSec: +audioSec, boundariesMs: Date.now() - t0, mode: 'threshold-fallback', peakMB: { audio: peakAudio, boundaries: peakMB() } } });
        return;
      }
    }

    const regions = segs.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker }));
    const speakers = new Set(regions.map((r) => r.speaker)).size;
    dbg(`${regions.length} regions, ${speakers} speaker(s) @${threshold}, ${audioSec}s in ${Date.now() - t0}ms`);
    emit({ type: 'regions', regions, speakers, stats: { audioSec: +audioSec, boundariesMs: t1 - t0, mode: 'threshold', peakMB: { audio: peakAudio, boundaries: peakBoundaries } } });
  } catch (e) {
    emit({ type: 'error', error: `diarization failed: ${e.message}` });
    emit({ type: 'regions', regions: [], speakers: 0 });
  }
}

if (require.main === module) main().catch((e) => { emit({ type: 'error', error: String((e && e.message) || e) }); process.exit(1); });

module.exports = { _internal: { embedSpan, computeEmbedding, unitFor, onProvider, PROVIDER, CHUNK_PIECE_SEC, MAX_EMBED_SEC } };
