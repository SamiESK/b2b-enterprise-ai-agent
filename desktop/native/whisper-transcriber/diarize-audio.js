#!/usr/bin/env node
'use strict';

// diarize-audio.js — REAL speaker diarization for a finished meeting.
//
// ── WHY THIS REPLACES embed-segments.js ──────────────────────────────────────
// The old approach embedded each WHISPER segment and clustered those vectors.
// But a whisper segment spans whatever fit in its window, and in any real
// conversation that is MULTIPLE speakers — so its one fingerprint was a blend of
// voices, every segment's blend looked alike, and the whole meeting collapsed to
// one speaker ("all Speaker 2"). Clustering the wrong unit can't be tuned into
// working.
//
// This does proper diarization: a SEGMENTATION model (pyannote) finds the actual
// speaker-change boundaries and cuts the audio into single-speaker regions, each
// region is embedded (NeMo TitaNet — chosen because it separated voices cleanly
// and threshold-insensitively where CAM++ over-split), and those are clustered
// into speakers. Output is speaker-labeled time regions; the parent aligns the
// transcript to them by overlap.
//
// ── WHY THE SPEAKER COUNT IS SELF-CALIBRATED, NOT THRESHOLDED ────────────────
// sherpa's own clustering cuts the dendrogram at a fixed cosine-distance
// threshold. No single value works: the same-speaker spread depends on the
// microphone, the room, echo, music and how many voices there are, so a cut that
// is right for a clean 2-person call over-splits a noisy 8-person meeting (one
// person on three labels, "Speaker 12") or merges a 20-person one. Measured on
// synthetic and real-audio meetings — see docs/adr/0009-self-calibrating-
// diarization.md — the shipped 0.7 was right for N ≤ 8 and wrong above it; 0.3
// read a single speaker as 13.
//
// So sherpa is used ONLY for the region boundaries (a deliberately low threshold
// keeps every speaker change as a boundary), the standalone TitaNet extractor
// embeds each region whole AND as two halves, and speaker-cluster.js decides the
// count from the recording's own evidence: two clusters are different speakers
// only when they sit further apart than the same speaker sits from itself in
// this audio. There is no similarity threshold to tune.
//
// Even the low cut is not always low enough: two close voices can share a sherpa
// label, and then their turns come out as ONE region that no later step can
// split. region-split.js recovers those turns from the audio (a jump between the
// windows either side of the change, against the recording's own same-speaker
// scale) BEFORE the regions are embedded, so the clusterer sees one voice per
// region as it assumes.
//
// Runs as a sidecar under system Node, like transcribe.js: sherpa-onnx-node is a
// native addon built for Node's ABI, not Electron's.
//
// ── PROTOCOL ────────────────────────────────────────────────────────────────
// stdin (one JSON object):
//   { pcmPath, sampleRate, segModel, embModel, mode?, threshold?, minOn?, minOff? }
//     pcmPath    — raw 16 kHz mono s16le PCM of the FAR-END channel
//     segModel   — pyannote segmentation .onnx
//     embModel   — speaker-embedding .onnx (TitaNet)
//     mode       — 'self' (default: self-calibrated count) | 'threshold' (sherpa's
//                  fixed cut at `threshold`; also QM_DIARIZE_MODE=threshold) |
//                  'chunk' (one stretch of the file, with storePath, ownFrom,
//                  ownTo, overlapSec, pending, final — see runChunk)
// stdout (newline-delimited JSON):
//   { "type":"regions", "regions":[{ "start":<s>, "end":<s>, "speaker":<int> }], "speakers":<n> }
//     (+ "chunk": { ownFrom, ownTo, pending, coveredSec, committed, final } in mode 'chunk')
//   { "type":"error", "error":"..." }
//
// Any failure is non-fatal to the meeting: the parent keeps the single "others"
// label and the transcript is unchanged.

const fs = require('fs');
const { clusterSpeakers, MIN_FOUNDER_SEC, LAMBDA, _internal: { l2 } } = require('./speaker-cluster');
const { _internal: _sc } = require('./speaker-cluster');   // l2 + weighted centroid, for the per-speaker voiceprints
const { splitRegions, cutsFromCurves, contrastCurve } = require('./region-split');
const { clipToOwn, stitch, pieceKey, regionLine, pieceLine, appendStore, readStore, pruneStore } = require('./chunk-diarize');

// The boundary pass: sherpa's clustering is run at this cut so that adjacent
// regions of DIFFERENT local speakers are never merged into one region (which a
// merge-heavy cut does, and which no later step could undo). Over-splitting here
// is harmless — every region is re-embedded and re-clustered anyway.
const BOUNDARY_THRESHOLD = 0.3;
// A region needs this much audio for the split halves to each carry a usable
// embedding; shorter regions are embedded whole only and join a speaker as
// followers (see speaker-cluster.js).
const MIN_HALVES_SEC = 1.0;
// TitaNet gives nothing useful below this; such a region takes its neighbour's label.
const MIN_EMBED_SEC = 0.25;
// ...and the exported model cannot take more than 122.88s: its encoder mask is a
// fixed 12288 frames, and one frame past it ONNX Runtime throws a C++ exception
// that terminates the whole process ("Attempting to broadcast an axis ... 12288
// by 12298" — measured: 122s runs, 123s aborts). A two-minute monologue with no
// 0.3s pause is one sherpa region, so this is not theoretical. Anything longer is
// embedded from its middle: the voiceprint of a minute of speech is already stable.
const MAX_EMBED_SEC = 60;
// Turn recovery (region-split.js) walks each region in steps of this many seconds;
// a recovered boundary is placed to within half a step. The window it compares
// either side of a step is MIN_FOUNDER_SEC — not a second constant.
const SPLIT_HOP_SEC = 0.25;
// The parent kills this process at `budgetMs`, and a killed pass returns no
// regions at all: every far-end line stays "others". So the count must be
// decided by this share of the budget; past it the clusterer answers with the
// count it has validated so far (speaker-cluster.js `deadline`).
const COUNT_BUDGET_SHARE = 0.85;
// Native memory. Every embed() makes a sherpa stream that keeps its audio's features in native
// memory (~34 kB per second of audio, ~66 kB per split window) until its finalizer runs, and Node
// runs N-API finalizers only after a garbage collection AND on a later turn of the event loop
// (setImmediate). The split and embed loops are synchronous, and V8 cannot see these bytes, so it
// never collected: every stream of the pass stayed resident until the pass ended (+390 MB on a
// 20-minute meeting of long turns). Measured: a GC alone frees nothing, a yield alone frees
// nothing, both together keep it flat. So the loops settle() after this many seconds of audio.
const RELEASE_SEC = 120;
// onnxruntime keeps memory sized to the longest input it has embedded, about 14 MB per second, and
// never gives it back: one minute-long monologue held ~0.85 GB for the rest of the pass. The chunks
// (docs/adr/0026) embed a longer span as equal pieces of at most this, averaged. On a clip of 30–60 s
// monologues a chunk's peak went 890 → 605 MB with 10 s pieces (658 MB with 20 s), every label the
// same; TitaNet was trained on clips of a few seconds. The whole-file pass keeps one input per span.
const PIECE_ENV = process.env.QM_DIARIZE_PIECE_SEC;   // 0 measures every span whole, to compare
const CHUNK_PIECE_SEC = PIECE_ENV != null && PIECE_ENV !== '' && Number(PIECE_ENV) >= 0 ? Number(PIECE_ENV) : 10;
// Where the models run: 'cpu', or 'coreml' (Apple's ML hardware) on trial — QM_DIARIZE_PROVIDER.
// A provider that will not load falls back to the CPU, and the stats say which one ran.
const PROVIDER = /^(cpu|coreml)$/.test(String(process.env.QM_DIARIZE_PROVIDER || '').toLowerCase()) ? String(process.env.QM_DIARIZE_PROVIDER).toLowerCase() : 'cpu';
// The boundary model reads a 10 s window every windowShiftRatio × 10 s (sherpa's default 0.1: every
// second) and measures every speaker in every window: most of a chunk's work. QM_DIARIZE_SHIFT tries
// another step in the chunks (an experiment: unset, sherpa's own default stands). 0.2 cut a chunk's
// work by a third and found a fourth, phantom voice in a three-voice meeting (ADR 0026, Phase 5).
const SHIFT = Number(process.env.QM_DIARIZE_SHIFT) > 0 && Number(process.env.QM_DIARIZE_SHIFT) < 1 ? Number(process.env.QM_DIARIZE_SHIFT) : null;
// gc() without a command-line flag: the sidecar runs as Electron's own binary (ELECTRON_RUN_AS_NODE)
// and the parent passes no flags. A V8 flag set at runtime applies to contexts created after it, so
// a fresh context hands back a working gc (checked under Node 22 and Electron 43). If a runtime ever
// refuses, `collect` stays null and settle() only yields: the old memory profile, never an error.
let collect = null;
try { require('v8').setFlagsFromString('--expose-gc'); collect = require('vm').runInNewContext('gc'); } catch { /* yield only */ }
/** Free what waits on a finalizer: collect, then let the event loop turn (the finalizers run there). */
function settle() { if (collect) collect(); return new Promise((resolve) => setImmediate(resolve)); }

const STARTED_AT = Date.now();

/**
 * What this pass has cost, as the OS counts it: CPU time, and peak resident memory (the kernel's
 * high-water mark, so it holds however the work was shaped). A 38-minute meeting peaked at 957 MB
 * here and nothing recorded it; the parent now keeps it in the meeting's diagnostics.
 */
function usage() {
  const out = { wallMs: Date.now() - STARTED_AT };
  try {
    const u = process.resourceUsage();
    out.cpuMs = Math.round((u.userCPUTime + u.systemCPUTime) / 1000);
    out.maxRssMB = Math.round(u.maxRSS / 1024);   // libuv reports kilobytes on every platform
  } catch { /* a runtime without resourceUsage: wall time only */ }
  return out;
}

/** The process's peak memory so far, in MB, or null. Taken after each step (stats.peakMB): it only
 *  ever rises, so the step where it jumps is the one that set the pass's peak. */
function peakMB() {
  try { return Math.round(process.resourceUsage().maxRSS / 1024); } catch { return null; }
}

// Every regions message carries the pass's cost, whichever path produced it.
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

/** raw s16le PCM file → Float32Array in [-1, 1]. */
function readPcmFloat(path) {
  const buf = fs.readFileSync(path);
  const n = Math.floor(buf.length / 2);
  const f32 = new Float32Array(n);
  for (let i = 0; i < n; i++) f32[i] = buf.readInt16LE(i * 2) / 32768;
  return f32;
}

/** [a, b) seconds of an open PCM file: { samples, baseSample } (the file sample samples[0] is). */
function readSpan(fd, a, b, sampleRate) {
  const s0 = Math.max(0, Math.floor(a * sampleRate)), s1 = Math.max(s0, Math.floor(b * sampleRate));
  const buf = Buffer.alloc((s1 - s0) * 2);
  const got = buf.length ? fs.readSync(fd, buf, 0, buf.length, s0 * 2) : 0;
  const n = got >> 1, f32 = new Float32Array(n);
  for (let i = 0; i < n; i++) f32[i] = buf.readInt16LE(i * 2) / 32768;
  return { samples: f32, baseSample: s0 };
}

/**
 * The voiceprint of [a, b) seconds, from `samples` (file sample `baseSample` first): { v, sec }
 * with the audio it took, or null for too little. One rule for the whole-file pass and the
 * chunks, on the same file samples: under MIN_EMBED_SEC is nothing, over MAX_EMBED_SEC is its
 * middle.
 */
function embedSpan(ext, samples, sampleRate, baseSample, a, b, pieceSec = 0) {
  const n = samples.length;
  let s0 = Math.max(0, Math.floor(a * sampleRate) - baseSample), s1 = Math.min(n, Math.floor(b * sampleRate) - baseSample);
  if (s1 - s0 < sampleRate * MIN_EMBED_SEC) return null;
  if (s1 - s0 > sampleRate * MAX_EMBED_SEC) { const mid = (s0 + s1) >> 1, half = Math.floor(sampleRate * MAX_EMBED_SEC / 2); s0 = mid - half; s1 = mid + half; }
  // In pieces (pieceSec > 0, the chunks): equal pieces of at most pieceSec, the mean of their unit
  // voiceprints. The clusterer normalises every voiceprint, so only the direction matters.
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

/** The voiceprint of exactly these samples, or null when the extractor is not ready for them. */
function computeEmbedding(ext, samples, sampleRate) {
  const st = ext.createStream();
  st.acceptWaveform({ samples, sampleRate });
  st.inputFinished();
  // enableExternalBuffer=false: by default sherpa hands the embedding back
  // in memory it owns (an "external" ArrayBuffer), and Electron's V8 refuses
  // those: "External buffers are not allowed". This sidecar runs under
  // Electron's node, so every call threw, self-calibration failed on every
  // meeting, and the fixed-threshold fallback split one voice into several
  // (a 13-minute call with one far-end speaker came out as Speaker 1 and 2,
  // and no voice profile was ever learned). false makes sherpa copy into a
  // normal buffer, which is all this needs.
  return ext.isReady(st) ? ext.compute(st, false) : null;
}

/** A sherpa object on PROVIDER, or on the CPU when that will not load: { obj, provider }. */
function onProvider(make) {
  if (PROVIDER !== 'cpu') {
    try { return { obj: make(PROVIDER), provider: PROVIDER }; } catch (e) { dbg(`${PROVIDER} unavailable (${e.message}); running on the CPU`); }
  }
  return { obj: make('cpu'), provider: 'cpu' };
}

/** A region as the clusterer's unit: its voiceprint, and its halves' when it is long enough; null
 *  when it is too short to embed. */
function unitFor(s, embed) {
  const emb = embed(s.start, s.end);
  if (!emb) return null;
  const dur = s.end - s.start;
  let embA = null, embB = null;
  if (dur >= MIN_HALVES_SEC) { const mid = s.start + dur / 2; embA = embed(s.start, mid); embB = embed(mid, s.end); }
  return { start: s.start, end: s.end, emb, embA: embA && embB ? embA : null, embB: embA && embB ? embB : null };
}

/**
 * The count and the labels for regions `segs`, whose embedded ones are `units` (segs[i] is unit
 * unitOf[i], or -1): speaker-cluster.js, then one voiceprint per speaker, then the label of the
 * nearest embedded region for every region too short to embed.
 */
function labelRegions(segs, units, unitOf, deadline) {
  const { labels, k, founders, eligible, timedOut, trace } = clusterSpeakers(units, { deadline });
  // One voiceprint per speaker: the duration-weighted centroid of its units'
  // embeddings. The parent uses these to decide WHICH voice a phantom joins
  // when it bounds the count (lib/speakerBounds.js) — a fragment goes to the
  // voice it sounds like, not merely the one talking around it. Rounded: this
  // travels over stdout.
  const centroids = [];
  for (let ci = 0; ci < k; ci++) {
    const vecs = [], w = [];
    units.forEach((u, i) => { if (labels[i] === ci && u.emb && u.emb.length) { vecs.push(_sc.l2(u.emb)); w.push(Math.max(0.01, u.end - u.start)); } });
    centroids.push(vecs.length ? Array.from(_sc.centroid(vecs, w), (x) => Math.round(x * 1e4) / 1e4) : null);
  }
  // Regions too short to embed take the label of the nearest embedded region in time.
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

/** The receipt for the turns region-split.js recovered. */
function describeTurns(cut) {
  return cut.cuts.length
    ? `cut ${cut.split} region(s) at ${cut.cuts.length} turn(s) the boundary pass merged (${cut.cuts.map((c) => `${c.t.toFixed(2)}s d${c.d.toFixed(2)}`).join(', ')}; same-voice floor ${cut.floor.toFixed(3)} over ${cut.points} steps)`
    : `no merged turns (same-voice floor ${Number.isFinite(cut.floor) ? cut.floor.toFixed(3) : 'n/a'} over ${cut.points} steps)`;
}

/**
 * Self-calibrated count: sherpa regions → TitaNet embeddings (whole + halves) →
 * speaker-cluster.js. Returns `[{start,end,speaker}]` with 0-based speaker ids.
 */
async function diarizeSelfCalibrated(sherpa, segs, samples, sampleRate, embModel, deadline = null) {
  const t0 = Date.now();
  const ext = onProvider((provider) => new sherpa.SpeakerEmbeddingExtractor({ model: embModel, numThreads: 2, provider })).obj;
  let unreleased = 0;   // seconds of audio embedded since the last release()
  const release = async () => {
    if (unreleased < RELEASE_SEC) return;
    unreleased = 0;
    await settle();
  };
  const ahead = new Map();   // turn-recovery windows, embedded before splitRegions asks (below)
  const embed = (a, b) => {
    const known = ahead.get(`${a} ${b}`);
    if (known !== undefined) return known;
    const r = embedSpan(ext, samples, sampleRate, 0, a, b);
    if (!r) return null;
    unreleased += r.sec;
    return r.v;
  };

  // Turns the boundary pass merged: cut each region where the voice changes, so
  // every region below is one voice (the clusterer's premise). Pieces keep
  // sherpa's label — it is only counted in the log; every piece is re-clustered.
  // splitRegions is synchronous and asks for a window at every hop of every long region — about
  // four per second of speech — so it could not release() between them. A dry run lists the windows
  // it will ask for (nothing is embedded); they are embedded here with releases, and the real pass
  // reads them back. A window the dry run missed is simply embedded on demand, as before.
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
  // The receipt: how many regions were cut, at how many turns, against what scale.
  const turns = describeTurns(cut);
  if (!units.length) return { regions: segs.map((s) => ({ start: s.start, end: s.end, speaker: 0 })), k: segs.length ? 1 : 0, note: 'no embeddable regions', turns, splitMs: tSplit - t0, embedMs: t1 - tSplit, peakMB: peaks };

  const { regions, k, founders, eligible, timedOut, trace, centroids } = labelRegions(segs, units, unitOf, deadline);
  peaks.cluster = peakMB();
  return { regions, k, founders, eligible, timedOut, trace, turns, centroids, splitMs: tSplit - t0, embedMs: t1 - tSplit, clusterMs: Date.now() - t1, peakMB: peaks };
}

/**
 * Chunked diarization (mode 'chunk', docs/adr/0026): one stretch of the meeting, then the grouping
 * of every region the meeting's chunks have committed so far. The parent runs one per stretch as
 * the meeting goes, and the last one (final) at End.
 *   ownFrom, ownTo  the stretch this chunk owns (final: to the end of the file)
 *   overlapSec      audio read either side of it, for the boundary model's context
 *   pending         the region the chunk before left running at ownFrom, or null
 *   storePath       the meeting's store (chunk-diarize.js)
 * Its boundary pass, its regions' voiceprints and turn-recovery curves are the whole-file pass's,
 * on the same file samples (embedSpan, unitFor, contrastCurve). The turn cuts and the count are
 * decided over the whole store every time (cutsFromCurves, labelRegions), as the whole-file pass
 * decides them over the whole meeting. Emits the meeting so far, labelled, plus `chunk`.
 */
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
    // Threads, as the recorder asks: one each while the meeting runs, more at End (localMeetingStream
    // CHUNK_THREADS). Anything else keeps what a chunk always had: one boundary thread, two voiceprint.
    const threads = (n, dflt) => (Number.isInteger(n) && n >= 1 && n <= 8 ? n : dflt);
    const boundaryThreads = threads(req.boundaryThreads, 1);
    const embedThreads = threads(req.embedThreads, 2);

    // 1. The boundary pass on this chunk's window; its regions clipped to the stretch it owns, and
    //    joined to the region the chunk before left running.
    let segs = [];
    if (ownTo > ownFrom) {
      const win = readSpan(fd, Math.max(0, ownFrom - overlap), final ? fileSec : Math.min(fileSec, ownTo + overlap), sampleRate);
      peaks.audio = peakMB();
      if (win.samples.length >= sampleRate) {
        // `sd` is the ONLY reference to the boundary model: dropping it below must free it.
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
        sd = null; await settle();   // its models are not needed again
      }
    }
    const { commit, pending: next } = stitch(segs, pending, { ownFrom, ownTo, final });
    const tBoundaries = Date.now();

    // 2. What this chunk commits: each region's voiceprints and turn-recovery curve, into the store.
    //    An earlier attempt at this chunk, killed part-way, may have written some: those go first.
    const ext = onProvider((p) => new sherpa.SpeakerEmbeddingExtractor({ model: embModel, numThreads: embedThreads, provider: p })).obj;
    let unreleased = 0;
    const release = async () => { if (unreleased >= RELEASE_SEC) { unreleased = 0; await settle(); } };
    // Long spans in pieces: a chunk's memory does not depend on the meeting's longest turn.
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

    // 3. The meeting so far: turn cuts against every curve in it, the cut pieces embedded (once:
    //    the store keeps them), then the count and the labels.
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
    try { fs.closeSync(fd); } catch { /* the process is ending anyway */ }
  }
}

async function main() {
  let req;
  try { req = JSON.parse(await readStdin()); } catch (e) { emit({ type: 'error', error: `bad request: ${e.message}` }); process.exit(1); }

  const { pcmPath, segModel, embModel } = req || {};
  const sampleRate = Number(req && req.sampleRate) || 16000;
  const budgetMs = Number(req && req.budgetMs);
  // STARTED_AT: the parent's timer started at the spawn, not when stdin arrived.
  const deadline = budgetMs > 0 ? STARTED_AT + budgetMs * COUNT_BUDGET_SHARE : null;
  const mode = (req && req.mode) || process.env.QM_DIARIZE_MODE || 'self';
  // Fixed-cut mode only: sherpa's clustering distance threshold. HIGHER merges
  // more (fewer speakers), lower splits more. Kept as the escape hatch
  // (QM_DIARIZE_MODE=threshold, QM_DIARIZE_THRESHOLD=…) and as the fallback when
  // the embedding extractor cannot be built.
  const threshold = Number.isFinite(Number(req && req.threshold)) ? Number(req.threshold) : 0.7;
  // Ignore sub-half-second blips: a 0.3s slice (a cough, a "yeah", TV effects)
  // makes a garbage voiceprint that clusters as a phantom speaker. 0.5s is enough
  // voice to fingerprint reliably.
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

  // Chunked (docs/adr/0026): one stretch of the file, never all of it. A chunk that fails says so
  // with no `chunk` in its message, and the parent tries that stretch again.
  if (mode === 'chunk') {
    if (!req.storePath) { emit({ type: 'error', error: 'chunk without a store' }); emit({ type: 'regions', regions: [], speakers: 0 }); return; }
    try { await runChunk(req, sherpa, { sampleRate, segModel, embModel, minOn, minOff, deadline }); }
    catch (e) { emit({ type: 'error', error: `chunk failed: ${e.message}` }); emit({ type: 'regions', regions: [], speakers: 0 }); }
    return;
  }

  let samples;
  try { samples = readPcmFloat(pcmPath); }
  catch (e) { emit({ type: 'error', error: `cannot read audio: ${e.message}` }); emit({ type: 'regions', regions: [], speakers: 0 }); return; }

  // Too little audio to diarize meaningfully — one speaker at most.
  if (samples.length < sampleRate * 1.0) { emit({ type: 'regions', regions: [], speakers: 0 }); return; }
  const peakAudio = peakMB();

  try {
    const t0 = Date.now();
    const selfCal = mode !== 'threshold';
    // `sd` is the ONLY reference to the boundary model: dropping it below must free it.
    let sd, sdProvider;
    ({ obj: sd, provider: sdProvider } = onProvider((provider) => new sherpa.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: segModel }, provider },
      embedding: { model: embModel, provider },
      // Self-calibrated: a low cut so every speaker change survives as a region
      // boundary; the count is decided below. Fixed mode: sherpa's cut IS the answer.
      clustering: { numClusters: -1, threshold: selfCal ? BOUNDARY_THRESHOLD : threshold },
      minDurationOn: minOn,
      minDurationOff: minOff,
    })));
    if (sd.sampleRate && sd.sampleRate !== sampleRate) {
      dbg(`sample-rate mismatch: diarizer wants ${sd.sampleRate}, audio is ${sampleRate}`);
    }
    const segs = (sd.process(samples) || []).slice().sort((a, b) => a.start - b.start);
    const peakBoundaries = peakMB();
    // Self-calibration never uses the boundary pass again, yet its sessions (pyannote and a second
    // TitaNet, with their onnxruntime arenas) stayed resident through every stage below: ~240 MB.
    if (selfCal) { sd = null; await settle(); }
    const t1 = Date.now();
    const audioSec = (samples.length / sampleRate).toFixed(1);

    if (selfCal) {
      try {
        const r = await diarizeSelfCalibrated(sherpa, segs, samples, sampleRate, embModel, deadline);
        const searched = r.eligible > r.founders ? `${r.founders} of ${r.eligible}` : `${r.founders ?? 0}`;
        dbg(`${r.regions.length} regions (sherpa @${BOUNDARY_THRESHOLD}: ${segs.length} regions, ${new Set(segs.map((s) => s.speaker)).size} raw), ${r.k} speaker(s) self-calibrated from ${searched} founders${r.timedOut ? ' (out of time: the count validated so far)' : ''}, ${audioSec}s: boundaries ${t1 - t0}ms, split ${r.splitMs ?? 0}ms, embed ${r.embedMs ?? 0}ms, cluster ${r.clusterMs ?? 0}ms${r.trace && r.trace.length ? ` [${r.trace.join(' | ')}]` : ''}${r.note ? ` (${r.note})` : ''} — ${r.turns}`);
        // founderSec: the voice a far-end speaker needs to exist at all. The
        // parent holds the mic to the same bar (diarize.js unfoundedMic).
        // stats: where the time went, for the meeting's diagnostics.
        const stats = { audioSec: +audioSec, boundariesMs: t1 - t0, splitMs: r.splitMs ?? 0, embedMs: r.embedMs ?? 0, clusterMs: r.clusterMs ?? 0, sherpaRegions: segs.length, founders: r.founders ?? 0, eligible: r.eligible ?? r.founders ?? 0, timedOut: !!r.timedOut, peakMB: { audio: peakAudio, boundaries: peakBoundaries, ...(r.peakMB || {}) }, provider: sdProvider };
        emit({ type: 'regions', regions: r.regions, speakers: r.k, founderSec: MIN_FOUNDER_SEC, centroids: r.centroids || null, stats });
        return;
      } catch (e) {
        // The extractor failed; sherpa's own labels at the boundary cut would
        // over-split, so redo the cut at the fixed threshold instead.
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

// Run as the sidecar; required (the tests), it only hands over its pure parts.
if (require.main === module) main().catch((e) => { emit({ type: 'error', error: String((e && e.message) || e) }); process.exit(1); });

module.exports = { _internal: { embedSpan, computeEmbedding, unitFor, onProvider, PROVIDER, CHUNK_PIECE_SEC, MAX_EMBED_SEC } };
