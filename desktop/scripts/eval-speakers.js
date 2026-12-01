#!/usr/bin/env node
'use strict';

/**
 * eval-speakers.js — who-said-what on REAL recordings, and what it costs.
 *
 *   node scripts/eval-speakers.js init   <bundleDir>                 truth.json skeleton from segments.json
 *   node scripts/eval-speakers.js run    <corpusDir|bundleDir> [--baseline <file>] [--models <dir>] [--sidecar <file>] [--out <file>]
 *   node scripts/eval-speakers.js replay <corpusDir|bundleDir> [--chunked] [--compare | --compare-provider <name>] [--provider <name>] [--models <dir>] [--sidecar <file>] [--out <file>]
 *   node scripts/eval-speakers.js bench  [--minutes 5,20,40] [--clip <wav|pcm>] [--models <dir>] [--sidecar <file>] [--baseline <file>] [--out <file>]
 *   node scripts/eval-speakers.js accept [--minutes 5,60,180] [--whole-max 20] [--clip <wav|pcm>] [--models <dir>] [--sidecar <file>] [--baseline <file>] [--strict] [--out <file>]
 *
 * A corpus is a folder of meeting diagnostic bundles (docs/runbooks/meeting-
 * diagnostics.md).
 *
 * run    — each bundle with a hand-checked truth.json: the app's diarizer
 *          sidecar on far-end.pcm, then the parent's screen repair, bounds and
 *          naming vote, scored against the truth with lib/speakerMetrics.js.
 * replay — each bundle, no truth needed: the app's REAL stop pipeline
 *          (LocalMeetingStream.replay: diarization, the screen's naming, the
 *          audit) on a copy of far-end.pcm, every saved line compared with what
 *          the pipeline says now. A line that had a name and now has another
 *          is printed: that is the check that a change does not cost names.
 *          --chunked runs the chunked path (docs/adr/0026) instead of the
 *          whole-file pass; --compare runs both and lists every line whose
 *          speaker the two disagree on. --provider runs the models on another
 *          provider (coreml: Apple's ML hardware, on trial), and
 *          --compare-provider runs the CPU and that provider side by side.
 * bench  — the sidecar on synthetic far-end audio of each length (a clip
 *          tiled): wall time, CPU time, peak memory, regions, speakers.
 * accept — the chunked path on synthetic meetings of each length, the way a
 *          meeting runs it (on the efficiency cores on a Mac), against its
 *          targets: a chunk's memory, End's time, the share of a core over the
 *          meeting, every chunk inside its stretch, the whole-file voice count.
 *
 * See docs/runbooks/speaker-eval.md. Runs under the system Node (the sidecar's
 * native addon is built for it), on a machine that has the models: the app
 * downloads them to <userData>/whisper-models on first meeting. No Electron.
 * The corpus is other people's voices: keep it out of the repo.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const { repairByScreen } = require(path.join(DESKTOP, 'lib', 'speakerFusion.js'));
const { boundSpeakers, rosterFromParticipants } = require(path.join(DESKTOP, 'lib', 'speakerBounds.js'));
const { speakingIntervals, nameSpeakers, applySpeakerNames, createObservationLog } = require(path.join(DESKTOP, 'lib', 'speakerObservations.js'));
const metrics = require(path.join(DESKTOP, 'lib', 'speakerMetrics.js'));

const SEG_MODEL = 'sherpa-pyannote-segmentation-3-0.onnx';
const EMB_MODEL = 'nemo_en_titanet_small.onnx';
const SAMPLE_RATE = 16000;
// The bench's default clip: four voices, 57 s, from the same sherpa-onnx
// release the app's models come from. Tiled to each length.
const BENCH_CLIP_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/0-four-speakers-zh.wav';
// A bench result this much worse than the baseline, on the same machine, is a regression.
const BENCH_SLACK = 1.25;

function die(msg) { console.error(`eval-speakers: ${msg}`); process.exit(2); }
function arg(name, dflt) { const i = process.argv.indexOf(name); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt; }

function userDataDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'QuickMind');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'QuickMind');
  return path.join(os.homedir(), '.config', 'QuickMind');
}

function findModels(dir) {
  const candidates = [dir, path.join(userDataDir(), 'whisper-models'), path.join(DESKTOP, 'build', 'whisper-stage', 'whisper-models')].filter(Boolean);
  for (const d of candidates) {
    const seg = path.join(d, SEG_MODEL), emb = path.join(d, EMB_MODEL);
    if (fs.existsSync(seg) && fs.existsSync(emb)) return { segModel: seg, embModel: emb, dir: d };
  }
  return null;
}

function sidecarPath() {
  const p = path.resolve(arg('--sidecar', path.join(DESKTOP, 'native', 'whisper-transcriber', 'diarize-audio.js')));
  if (!fs.existsSync(p)) die(`sidecar missing: ${p}`);
  return p;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const isFar = (s) => s && s.speaker !== 'Me' && Number.isFinite(s.start) && Number.isFinite(s.end);

/** The poller's NDJSON → { meta, participants:[{name,self}], samples:[{tMs, wallMs?, speaking:[names]|null, muted:[names]}] }. */
function readObservations(file) {
  if (!fs.existsSync(file)) return null;
  const pidName = new Map(); const participants = []; const samples = []; let meta = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.meta) meta = row.meta;
    else if (row.participant) { pidName.set(row.participant.pid, row.participant.name); participants.push({ name: row.participant.name, self: !!row.participant.self }); }
    else if (row.obs) {
      samples.push({
        tMs: row.obs.tMs,
        ...(Number.isFinite(row.obs.wallMs) ? { wallMs: row.obs.wallMs } : {}),
        speaking: Array.isArray(row.obs.speaking) ? row.obs.speaking.map((p) => pidName.get(p) || p) : null,
        muted: (row.obs.muted || []).map((p) => pidName.get(p) || p),
        participants: [],
      });
    }
  }
  return { meta, participants, samples };
}

/** The observations as the recorder held them: a log whose registry is the participant list. */
function observationLog(obs) {
  const log = createObservationLog();
  for (const s of obs.samples) log.add({ ...s, participants: obs.participants });
  return log;
}

/** Run the sidecar on a PCM file, with the time budget the app gives it; resolve its regions message.
 *  `quiet` keeps its receipt (the trace line) in `receipt` instead of printing it. */
function diarize(pcmPath, models, sidecar, { quiet = false, extra = null, taskpolicy = null } = {}) {
  let audioSec = fs.statSync(pcmPath).size / (SAMPLE_RATE * 2);
  // A chunk's time limit is set by the audio it reads, as localMeetingStream._runDiarizeSidecar sets it.
  if (extra && extra.mode === 'chunk') audioSec = require(path.join(DESKTOP, 'lib', 'localMeetingStream.js')).chunkConfig.chunkAudioSec(extra, audioSec);
  const budgetMs = Math.max(180000, Math.round(audioSec * 600) + 60000);   // as localMeetingStream._runDiarizeSidecar
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    // taskpolicy (macOS): background QoS, the efficiency cores, as the app runs a chunk that keeps up.
    const opts = { stdio: ['pipe', 'pipe', quiet ? 'pipe' : 'inherit'] };
    const child = taskpolicy ? spawn(taskpolicy, ['-b', process.execPath, sidecar], opts) : spawn(process.execPath, [sidecar], opts);
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    if (quiet) child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('exit', () => {
      let res = null;
      for (const line of out.split('\n')) { try { const m = JSON.parse(line); if (m.type === 'regions') res = m; } catch {} }
      const receipt = err.split('\n').filter((l) => l.startsWith('[diarize-audio]')).pop() || null;
      res ? resolve({ ...res, wallMs: Date.now() - t0, audioSec, receipt }) : reject(new Error(`sidecar produced no regions${receipt ? ` (${receipt})` : ''}`));
    });
    child.stdin.end(JSON.stringify({ pcmPath, sampleRate: SAMPLE_RATE, segModel: models.segModel, embModel: models.embModel, threshold: 0.7, budgetMs, ...(extra || {}) }));
  });
}

function bundles(root) {
  if (fs.existsSync(path.join(root, 'far-end.pcm'))) return [root];
  return fs.readdirSync(root).map((n) => path.join(root, n)).filter((d) => fs.existsSync(path.join(d, 'far-end.pcm'))).sort();
}

// ── init ─────────────────────────────────────────────────────────────────────
function cmdInit(dir) {
  const segFile = path.join(dir, 'segments.json');
  if (!fs.existsSync(segFile)) die(`${segFile} not found (the bundle predates segments.json, or the meeting saved no lines)`);
  const segs = readJson(segFile).filter((s) => s && s.speaker !== 'Me' && Number.isFinite(s.start) && Number.isFinite(s.end));
  const obs = readObservations(path.join(dir, 'observations.ndjson'));
  const roster = obs ? obs.participants.filter((p) => !p.self).map((p) => p.name) : [];
  const truth = {
    note: 'CORRECT the speaker names by listening to far-end.pcm (ffplay -f s16le -ar 16000 -ac 1 far-end.pcm). Times are on the far-end clock. Delete lines that are not speech.',
    roster,
    turns: segs.map((s) => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), speaker: s.speaker, text: String(s.text || '').slice(0, 80) })),
  };
  const out = path.join(dir, 'truth.json');
  if (fs.existsSync(out)) die(`${out} exists — not overwriting`);
  fs.writeFileSync(out, JSON.stringify(truth, null, 2));
  console.log(`wrote ${out}: ${truth.turns.length} turn(s), roster ${roster.join(', ') || '(none observed)'}. Now correct the names.`);
}

// ── run ──────────────────────────────────────────────────────────────────────
async function cmdRun(root) {
  const models = findModels(arg('--models'));
  if (!models) die(`models not found — run one meeting in the app first, or pass --models <dir> holding ${SEG_MODEL} and ${EMB_MODEL}`);
  const sidecar = sidecarPath();
  const list = bundles(root);
  if (!list.length) die(`no bundles with far-end.pcm under ${root}`);
  console.log(`models: ${models.dir}\n${list.length} recording(s)\n`);

  const results = [];
  for (const dir of list) {
    const name = path.basename(dir);
    const truthFile = path.join(dir, 'truth.json');
    if (!fs.existsSync(truthFile)) { console.log(`${name}: no truth.json — skipped (node scripts/eval-speakers.js init ${dir})`); continue; }
    const truth = readJson(truthFile);
    const turns = (truth.turns || []).filter((t) => t && Number.isFinite(t.start) && Number.isFinite(t.end) && t.speaker);
    if (!turns.length) { console.log(`${name}: truth.json has no turns — skipped`); continue; }
    const obs = readObservations(path.join(dir, 'observations.ndjson'));
    const roster = Array.isArray(truth.roster) && truth.roster.length ? truth.roster.length : (obs ? rosterFromParticipants(obs.participants) : null);

    let raw;
    try { raw = await diarize(path.join(dir, 'far-end.pcm'), models, sidecar); }
    catch (e) { console.log(`${name}: diarizer failed — ${e.message}`); continue; }
    const regions0 = (raw.regions || []).map((r) => ({ ...r, src: r.speaker }));

    // Stage 1: the clusterer alone.
    const mRaw = metrics.evaluate(regions0, turns);
    // Stage 2: screen repair (observations on the recording clock, tMs; the
    // app has a capture anchor, this harness approximates with tMs) + bounds.
    const ivs = obs ? speakingIntervals(obs.samples, { selfNames: obs.participants.filter((p) => p.self).map((p) => p.name) }) : [];
    const repaired = ivs.length ? repairByScreen(regions0, ivs) : { regions: regions0, receipt: null };
    const bounded = boundSpeakers(repaired.regions, { centroids: repaired.receipt ? null : raw.centroids, maxSpeakers: roster });
    const mPipe = metrics.evaluate(bounded.regions, turns);
    // Stage 3: names from the screen (the app's vote), on the region-shaped output.
    const labelled = bounded.regions.map((r) => ({ ...r, speaker: `Speaker ${r.speaker + 1}` }));
    const { names } = ivs.length ? nameSpeakers(labelled.map((r) => ({ speaker: r.speaker, start: r.start, end: r.end })), ivs) : { names: {} };
    const named = applySpeakerNames(labelled, names);
    const mNamed = metrics.evaluate(named, turns);

    const row = { recording: name, people: mRaw.people, raw: { labels: mRaw.labels, countError: mRaw.countError, purity: mRaw.purity, attributionError: mRaw.attributionError },
      pipeline: { labels: mPipe.labels, countError: mPipe.countError, purity: mPipe.purity, attributionError: mPipe.attributionError, roster, repair: repaired.receipt, bounds: bounded.receipt },
      named: { nameAccuracy: mNamed.nameAccuracy, names } };
    results.push(row);
    console.log(`${name}  people=${mRaw.people}\n  raw       labels=${mRaw.labels} Δk=${mRaw.countError} purity=${mRaw.purity} attrErr=${mRaw.attributionError}\n  pipeline  labels=${mPipe.labels} Δk=${mPipe.countError} purity=${mPipe.purity} attrErr=${mPipe.attributionError}${roster != null ? ` roster=${roster}` : ''}\n  names     accuracy=${mNamed.nameAccuracy}${Object.keys(names).length ? ' ' + JSON.stringify(names) : ' (no screen evidence)'}${repaired.receipt ? `\n  ${repaired.receipt}` : ''}${bounded.receipt ? `\n  ${bounded.receipt}` : ''}\n`);
  }

  const overall = { raw: metrics.summarize(results.map((r) => r.raw)), pipeline: metrics.summarize(results.map((r) => r.pipeline)), names: metrics.summarize(results.map((r) => ({ nameAccuracy: r.named.nameAccuracy }))) };
  console.log(`OVERALL (${results.length})\n  raw       ${JSON.stringify(overall.raw)}\n  pipeline  ${JSON.stringify(overall.pipeline)}\n  names     accuracy=${overall.names.nameAccuracy}`);
  const outFile = arg('--out', path.join(fs.existsSync(path.join(root, 'far-end.pcm')) ? path.dirname(root) : root, 'eval-results.json'));
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), models: models.dir, results, overall }, null, 2));
  console.log(`\nwrote ${outFile}`);

  const baseFile = arg('--baseline');
  if (baseFile) {
    const base = readJson(baseFile);
    const regress = metrics.regressions({ ...overall.pipeline, nameAccuracy: overall.names.nameAccuracy }, { ...(base.overall || base).pipeline, nameAccuracy: ((base.overall || base).names || {}).nameAccuracy });
    if (regress.length) { console.error(`REGRESSION vs ${baseFile}:\n  ${regress.join('\n  ')}`); process.exit(1); }
    console.log(`no regression vs ${baseFile}`);
  }
}

// ── replay ───────────────────────────────────────────────────────────────────

/**
 * Where a far-end PCM file's t=0 sits on the segment clock, for a mac-native
 * bundle older than clock.json (the helper reported it and nothing kept it):
 * the shift, in `stepSec` steps within ±maxShiftSec, that best lines the
 * audio's loud frames up with the far-end lines' spans.
 * → { offset, match, runnerUp } or null (no audio, no lines).
 */
function estimatePcmOffset(pcmPath, farSegments, { rate = SAMPLE_RATE, maxShiftSec = 5, stepSec = 0.1 } = {}) {
  const segs = (farSegments || []).filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
  if (!segs.length) return null;
  const frame = Math.round(rate * stepSec);
  const db = [];
  const fd = fs.openSync(pcmPath, 'r');
  try {
    const buf = Buffer.alloc(frame * 2 * 600);   // a minute at a time
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      for (let off = 0; off + frame * 2 <= n; off += frame * 2) {
        let sum = 0;
        for (let i = 0; i < frame; i++) { const v = buf.readInt16LE(off + i * 2) / 32768; sum += v * v; }
        db.push(10 * Math.log10(sum / frame + 1e-12));
      }
    }
  } finally { fs.closeSync(fd); }
  if (!db.length) return null;
  const floor = db.slice().sort((a, b) => a - b)[Math.floor(db.length * 0.2)];
  const voiced = db.map((d) => d > Math.max(floor + 12, -55));
  const end = Math.max(...segs.map((s) => s.end));
  const covered = new Uint8Array(Math.ceil(end / stepSec) + 1);
  for (const s of segs) for (let i = Math.floor(s.start / stepSec); i < Math.ceil(s.end / stepSec) && i < covered.length; i++) covered[i] = 1;
  const voicedTotal = voiced.reduce((n, v) => n + (v ? 1 : 0), 0) || 1;
  const steps = Math.round(maxShiftSec / stepSec);
  const scores = [];
  for (let k = -steps; k <= steps; k++) {
    let hit = 0;
    for (let f = 0; f < voiced.length; f++) { if (!voiced[f]) continue; const i = f + k; if (i >= 0 && i < covered.length && covered[i]) hit++; }
    scores.push({ offset: +(k * stepSec).toFixed(2), match: hit / voicedTotal });
  }
  scores.sort((a, b) => b.match - a.match);
  const best = scores[0];
  const runnerUp = scores.find((s) => Math.abs(s.offset - best.offset) > 1) || null;   // the best shift that is not a neighbour
  return { offset: best.offset, match: +best.match.toFixed(3), runnerUp: runnerUp ? { offset: runnerUp.offset, match: +runnerUp.match.toFixed(3) } : null };
}

/** The clock anchors a replay needs: clock.json, else meta.json's stats.clock, else rebuilt (and said so). */
function replayClockFor({ meta = {}, clockJson = null, obs = null, pcmPath = null, saved = [] } = {}) {
  if (clockJson && clockJson.engine) return { ...clockJson, exact: true };
  const st = meta.stats && meta.stats.clock;
  if (st && st.engine) return { ...st, exact: true };
  const engine = (meta.stats && meta.stats.engine) || meta.engine || 'mac-native';
  const startedAtMs = obs && obs.meta && Number.isFinite(obs.meta.startedAtEpochMs) ? obs.meta.startedAtEpochMs : (Date.parse(meta.startedAt) || null);
  // The helper's epoch was taken within milliseconds of the recorder's start.
  const out = { engine, startedAtMs, helperEpochWallMs: engine === 'mac-native' ? startedAtMs : null, pcmStartOffset: 0, exact: false };
  if (engine === 'mac-native' && pcmPath) {
    const est = estimatePcmOffset(pcmPath, saved.filter(isFar));
    if (est) { out.pcmStartOffset = est.offset; out.offsetEstimate = est; }
  }
  return out;
}

/**
 * Each saved far-end line against the replay: the replay's speaker covering
 * most of the line. `change`: same | named (it had none, it has one now) |
 * unnamed (none either way) | changed (another name) | lost (a name, now none).
 */
function compareLines(saved, replayed) {
  const isName = (s) => typeof s === 'string' && s.trim() && !/^(?:speaker\s+\d+|others|me)$/i.test(s.trim());
  const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const rep = (replayed || []).filter(isFar);
  const lines = (saved || []).filter(isFar).map((s) => {
    const a = s.start, b = Math.max(s.end, s.start + 0.2);
    const by = new Map();
    for (const r of rep) { const ov = Math.min(b, r.end) - Math.max(a, r.start); if (ov > 0) by.set(r.speaker, (by.get(r.speaker) || 0) + ov); }
    let best = null, bs = 0;
    for (const [k, v] of by) if (v > bs) { bs = v; best = k; }
    const change = isName(s.speaker) ? (isName(best) ? (same(best, s.speaker) ? 'same' : 'changed') : 'lost') : (isName(best) ? 'named' : 'unnamed');
    return { start: s.start, end: s.end, text: String(s.text || '').slice(0, 60), saved: s.speaker, replayed: best, change };
  });
  const counts = { same: 0, named: 0, unnamed: 0, changed: 0, lost: 0 };
  for (const l of lines) counts[l.change]++;
  return { lines, counts };
}

function captureConsole(sink) {
  const prev = { log: console.log, warn: console.warn, error: console.error };
  for (const m of Object.keys(prev)) console[m] = (...a) => sink.push(a.map(String).join(' '));
  return () => Object.assign(console, prev);
}

const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** One replay of one bundle through the stop pipeline (whole-file or chunked), on a copy of its audio. */
async function replayOnce(dir, LocalMeetingStream, { chunked = false, provider = null } = {}) {
  const saved = readJson(path.join(dir, 'segments.json'));
  const meta = fs.existsSync(path.join(dir, 'meta.json')) ? readJson(path.join(dir, 'meta.json')) : {};
  const clockJson = fs.existsSync(path.join(dir, 'clock.json')) ? readJson(path.join(dir, 'clock.json')) : null;
  const obs = readObservations(path.join(dir, 'observations.ndjson'));
  const clock = replayClockFor({ meta, clockJson, obs, pcmPath: path.join(dir, 'far-end.pcm'), saved });
  // The bundle's own audio is never handed over: the pipeline deletes what it diarizes.
  const tmp = path.join(os.tmpdir(), `qm-replay-${process.pid}-${Date.now()}.pcm`);
  fs.copyFileSync(path.join(dir, 'far-end.pcm'), tmp);
  const input = saved.filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end))
    .map((s) => ({ speaker: s.speaker === 'Me' ? 'Me' : 'others', text: s.text, start: s.start, end: s.end, confidence: s.confidence }));
  const log = [];
  const restore = captureConsole(log);
  const t0 = Date.now();
  // The sidecar reads its provider from its environment, which it inherits.
  const prevProvider = process.env.QM_DIARIZE_PROVIDER;
  if (provider) process.env.QM_DIARIZE_PROVIDER = provider;
  let res = null, err = null;
  try { res = await LocalMeetingStream.replay({ segments: input, pcmPath: tmp, observations: obs ? observationLog(obs) : null, clock, chunked }); }
  catch (e) { err = e; }
  finally {
    restore();
    try { fs.unlinkSync(tmp); } catch { /* the pipeline deleted it */ }
    if (provider) { if (prevProvider == null) delete process.env.QM_DIARIZE_PROVIDER; else process.env.QM_DIARIZE_PROVIDER = prevProvider; }
  }
  return { saved, clock, res, err, log, ms: Date.now() - t0 };
}

/** The lines of one replay, printed the way the runbook shows them. */
function printReplay(name, r, label, chunked = false) {
  const cmp = compareLines(r.saved, r.res.segments);
  const runs = r.res.stats && r.res.stats.diarizationRuns;
  const final = runs && runs.final;
  const diar = r.res.stats && r.res.stats.diarization;
  const c = cmp.counts;
  console.log(`${name}${label ? ` [${label}]` : ''}  clock: ${r.clock.exact ? 'as recorded' : `rebuilt${r.clock.offsetEstimate ? `, audio offset ≈ ${r.clock.pcmStartOffset}s (match ${r.clock.offsetEstimate.match})` : ''}`}`);
  console.log(`  diarization: ${diar ? `${diar.speakers} speaker(s) from ${diar.regions} regions` : 'NONE — every far-end line stays "others"'}${final ? ` in ${(final.ms / 1000).toFixed(1)}s (cpu ${final.cpuMs != null ? (final.cpuMs / 1000).toFixed(1) : '?'}s, peak ${final.maxRssMB != null ? final.maxRssMB : '?'} MB)` : ''}`);
  // Chunked: what the meeting's chunks cost while it ran, so the line above is only what End did.
  if (runs && runs.live && runs.live.passes && chunked) console.log(`  during the meeting: ${runs.live.passes} chunk(s), the longest ${(runs.live.longestMs / 1000).toFixed(1)}s, peak ${runs.live.maxRssMB != null ? runs.live.maxRssMB : '?'} MB${runs.live.timedOut ? `, ${runs.live.timedOut} stopped at their time limit` : ''}`);
  // The models' provider when it is not the CPU (or the CPU, when another was asked for and failed).
  const prov = final && final.stats && final.stats.provider;
  if (prov && (prov !== 'cpu' || process.env.QM_DIARIZE_PROVIDER)) console.log(`  models ran on: ${prov}`);
  // Where the pass's memory went: its peak after each step (the step where it jumps set it).
  const peaks = final && final.stats && final.stats.peakMB;
  if (peaks && typeof peaks === 'object') console.log(`  memory, peak after each step: ${Object.entries(peaks).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => `${k} ${v} MB`).join(', ')}`);
  console.log(`  far-end lines: ${cmp.lines.length} — same ${c.same}, newly named ${c.named}, unnamed ${c.unnamed}, CHANGED ${c.changed}, LOST ${c.lost}`);
  for (const l of cmp.lines.filter((x) => x.change === 'changed' || x.change === 'lost').slice(0, 40)) {
    console.log(`    ${l.change.toUpperCase()} ${fmtT(l.start)} "${l.text}" — ${l.saved} → ${l.replayed || '(none)'}`);
  }
  return cmp;
}

/** Line by line, where two replays put different speakers: each saved far-end line, with the
 *  speaker each replay gives it (compareLines' mapping, so the two merging neighbouring lines
 *  differently does not matter). `a` and `b` name the two in the result. */
function compareReplays(A, B, a = 'whole', b = 'chunked') {
  const la = compareLines(A.saved, A.res.segments).lines;
  const lb = compareLines(B.saved, B.res.segments).lines;
  const lines = la.map((l, i) => ({ start: l.start, end: l.end, text: l.text, [a]: l.replayed, [b]: lb[i] ? lb[i].replayed : null }));
  const same = lines.filter((l) => l[b] != null && String(l[b]).trim().toLowerCase() === String(l[a]).trim().toLowerCase()).length;
  return { lines, same, differ: lines.length - same };
}

async function cmdReplay(root) {
  const models = findModels(arg('--models'));
  if (!models) die(`models not found — run one meeting in the app first, or pass --models <dir> holding ${SEG_MODEL} and ${EMB_MODEL}`);
  const sidecar = sidecarPath();
  const list = bundles(root).filter((d) => fs.existsSync(path.join(d, 'segments.json')));
  if (!list.length) die(`no bundles with far-end.pcm and segments.json under ${root}`);
  const compare = process.argv.includes('--compare'), chunked = process.argv.includes('--chunked');
  const provider = arg('--provider', null), compareProvider = arg('--compare-provider', null);
  const pathName = (ch) => (ch ? 'chunked' : 'whole-file');
  // The runs per recording: one, or two side by side (whole-file vs chunked, or CPU vs a provider).
  const configs = compare
    ? [{ key: 'whole', label: 'whole-file', chunked: false, provider }, { key: 'chunked', label: 'chunked', chunked: true, provider }]
    : compareProvider
      ? [{ key: 'cpu', label: `${pathName(chunked)}, cpu`, chunked, provider: 'cpu' }, { key: compareProvider, label: `${pathName(chunked)}, ${compareProvider}`, chunked, provider: compareProvider }]
      : [{ key: null, label: [chunked ? 'chunked' : '', provider || ''].filter(Boolean).join(', '), chunked, provider }];
  // The recorder finds its models, sidecar and node through these.
  process.env.QM_MODEL_DIR = models.dir;
  process.env.QM_DIARIZE_SCRIPT = sidecar;
  if (!process.env.QM_NODE_BIN) process.env.QM_NODE_BIN = process.execPath;
  const { LocalMeetingStream } = require(path.join(DESKTOP, 'lib', 'localMeetingStream.js'));
  console.log(`models: ${models.dir}\n${list.length} recording(s) — replayed through the app's stop pipeline${configs.length > 1 ? `, ${configs.map((c) => c.label).join(' and ')}` : configs[0].label ? `, ${configs[0].label}` : ''} (no voice profiles)\n`);

  const results = [];
  for (const dir of list) {
    const name = path.basename(dir);
    const runs = [];
    for (const cfg of configs) runs.push({ cfg, r: await replayOnce(dir, LocalMeetingStream, { chunked: cfg.chunked, provider: cfg.provider }) });
    const failed = runs.find((x) => !x.r.res);
    if (failed) { console.log(`${name}: replay failed — ${failed.r.err ? failed.r.err.message : 'no result'}`); continue; }
    const row = { recording: name, clock: runs[0].r.clock };
    for (const { cfg, r } of runs) {
      const cmp = printReplay(name, r, cfg.label, cfg.chunked);
      const st = r.res.stats || {};
      const one = {
        receipts: r.log.filter((l) => /\[(localMeeting|diarize-audio)\]/.test(l)),
        diarization: st.diarization, finalPass: st.diarizationRuns && st.diarizationRuns.final, during: st.diarizationRuns && st.diarizationRuns.live,
        timeline: st.timeline, counts: cmp.counts, lines: cmp.lines, ms: r.ms,
      };
      // One run: its fields on the row, as they always were. Two: one object per run.
      if (cfg.key) row[cfg.key] = one;
      else Object.assign(row, one, cfg.chunked ? { path: 'chunked' } : {}, cfg.provider ? { provider: cfg.provider } : {});
    }
    if (runs.length === 2) {
      const [A, B] = runs;
      const cr = compareReplays(A.r, B.r, A.cfg.key, B.cfg.key);
      console.log(`  ${B.cfg.label} vs ${A.cfg.label}: ${cr.lines.length} far-end lines — the same speaker on ${cr.same}, a different one on ${cr.differ}`);
      for (const l of cr.lines.filter((x) => String(x[B.cfg.key]).trim().toLowerCase() !== String(x[A.cfg.key]).trim().toLowerCase()).slice(0, 60)) {
        console.log(`    DIFFER ${fmtT(l.start)} (${(l.end - l.start).toFixed(1)}s) "${l.text}" — ${A.cfg.label} ${l[A.cfg.key]}, ${B.cfg.label} ${l[B.cfg.key] || '(none)'}`);
      }
      row.compare = { same: cr.same, differ: cr.differ, lines: cr.lines };
    }
    results.push(row);
    console.log('');
  }
  const outFile = arg('--out', path.join(fs.existsSync(path.join(root, 'far-end.pcm')) ? path.dirname(root) : root, 'replay-results.json'));
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), models: models.dir, results }, null, 2));
  console.log(`wrote ${outFile}`);
}

// ── bench ────────────────────────────────────────────────────────────────────

/** A 16 kHz mono 16-bit WAV (or raw .pcm) → its PCM bytes. */
function readClipPcm(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return buf;   // raw s16le
  let pos = 12, fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4), size = buf.readUInt32LE(pos + 4), body = pos + 8;
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== SAMPLE_RATE || fmt.bits !== 16) throw new Error(`${file}: need 16 kHz mono 16-bit PCM WAV (ffmpeg -i in -ac 1 -ar 16000 -sample_fmt s16 out.wav)`);
      return buf.subarray(body, body + size);
    }
    pos = body + size + (size & 1);
  }
  throw new Error(`${file}: no data chunk`);
}

/** `pcm` repeated into `outPath` until it holds `seconds` of audio. */
function tilePcm(pcm, seconds, outPath) {
  const need = Math.round(seconds * SAMPLE_RATE) * 2;
  const fd = fs.openSync(outPath, 'w');
  try {
    for (let n = 0; n < need;) { const chunk = pcm.subarray(0, Math.min(pcm.length, need - n)); fs.writeSync(fd, chunk); n += chunk.length; }
  } finally { fs.closeSync(fd); }
  return need;
}

function download(url, dest, hops = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) { res.resume(); resolve(download(res.headers.location, dest, hops + 1)); return; }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode} for ${url}`)); return; }
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => out.close(() => { fs.renameSync(tmp, dest); resolve(dest); }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

async function benchClip(clipArg) {
  if (clipArg) return { pcm: readClipPcm(clipArg), from: clipArg };
  const dir = path.join(os.tmpdir(), 'quickmind-bench');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(BENCH_CLIP_URL));
  if (!fs.existsSync(file)) { console.log(`downloading the bench clip: ${BENCH_CLIP_URL}`); await download(BENCH_CLIP_URL, file); }
  return { pcm: readClipPcm(file), from: file };
}

function machine() {
  const cpus = os.cpus() || [];
  return { platform: process.platform, arch: process.arch, cpu: cpus[0] ? cpus[0].model : null, cores: cpus.length, memGB: +(os.totalmem() / 1073741824).toFixed(1), node: process.version };
}

/** Regressions of `rows` against a baseline's rows, length by length: the count must match, the cost stay within BENCH_SLACK. */
function benchRegressions(rows, baseRows) {
  const out = [];
  for (const r of rows) {
    const b = (baseRows || []).find((x) => x.minutes === r.minutes);
    if (!b || r.error) continue;
    if (b.speakers != null && r.speakers !== b.speakers) out.push(`${r.minutes} min: ${r.speakers} speaker(s), baseline ${b.speakers}`);
    for (const k of ['wallSec', 'cpuSec', 'peakMB']) if (Number.isFinite(b[k]) && Number.isFinite(r[k]) && r[k] > b[k] * BENCH_SLACK) out.push(`${r.minutes} min: ${k} ${r[k]} vs baseline ${b[k]}`);
  }
  return out;
}

async function cmdBench() {
  const models = findModels(arg('--models'));
  if (!models) die(`models not found — run one meeting in the app first, or pass --models <dir> holding ${SEG_MODEL} and ${EMB_MODEL}`);
  const sidecar = sidecarPath();
  const minutes = String(arg('--minutes', '5,20,40')).split(',').map(Number).filter((m) => m > 0);
  if (!minutes.length) die('--minutes: a comma-separated list of positive numbers');
  const clip = await benchClip(arg('--clip'));
  const m = machine();
  console.log(`models: ${models.dir}\nclip: ${clip.from} (${(clip.pcm.length / (SAMPLE_RATE * 2)).toFixed(1)}s, tiled)\nmachine: ${m.cpu} × ${m.cores}, ${m.memGB} GB, ${m.platform}/${m.arch}, node ${m.node}\n`);
  console.log('minutes   wall     cpu   peak MB  regions  founders  speakers');
  const rows = [];
  for (const min of minutes) {
    const tmp = path.join(os.tmpdir(), `qm-bench-${process.pid}-${min}.pcm`);
    tilePcm(clip.pcm, min * 60, tmp);
    let row;
    try {
      const r = await diarize(tmp, models, sidecar, { quiet: true });
      const u = r.usage || {}, st = r.stats || {};
      row = {
        minutes: min, wallSec: +(r.wallMs / 1000).toFixed(1), cpuSec: Number.isFinite(u.cpuMs) ? +(u.cpuMs / 1000).toFixed(1) : null,
        peakMB: Number.isFinite(u.maxRssMB) ? u.maxRssMB : null, regions: (r.regions || []).length, speakers: r.speakers,
        founders: st.founders ?? null, eligible: st.eligible ?? null, timedOut: !!st.timedOut,
        phasesMs: { boundaries: st.boundariesMs ?? null, split: st.splitMs ?? null, embed: st.embedMs ?? null, cluster: st.clusterMs ?? null },
        receipt: r.receipt,
      };
    } catch (e) { row = { minutes: min, error: e.message }; }
    finally { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
    rows.push(row);
    if (row.error) console.log(`${String(min).padEnd(8)}  FAILED: ${row.error}`);
    else console.log(`${String(min).padEnd(8)}${`${row.wallSec}s`.padStart(7)}${`${row.cpuSec ?? '?'}s`.padStart(8)}${String(row.peakMB ?? '?').padStart(10)}${String(row.regions).padStart(9)}${(row.eligible > row.founders ? `${row.founders}/${row.eligible}` : String(row.founders ?? '?')).padStart(10)}${String(row.speakers).padStart(10)}${row.timedOut ? '  (count out of time)' : ''}`);
  }
  const outFile = arg('--out', path.join(process.cwd(), 'bench-results.json'));
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), machine: m, clip: path.basename(clip.from), models: models.dir, rows }, null, 2));
  console.log(`\nwrote ${outFile}`);
  const baseFile = arg('--baseline');
  if (baseFile) {
    const regress = benchRegressions(rows, (readJson(baseFile).rows) || []);
    if (regress.length) { console.error(`REGRESSION vs ${baseFile}:\n  ${regress.join('\n  ')}`); process.exit(1); }
    console.log(`no regression vs ${baseFile}`);
  }
}

// ── accept: the chunked path's targets (docs/adr/0026, Phase 5) ────────────────

// What "out of the user's way" was agreed to mean, on the machine it runs on.
const ACCEPT = { chunkPeakMB: 450, endSec: 20, coreShare: 0.15 };

/** Share of A's speech time whose label B agrees with, each B label mapped to the A label it overlaps most. */
function labelAgreement(A, B) {
  const ov = (x, y) => Math.max(0, Math.min(x.end, y.end) - Math.max(x.start, y.start));
  const m = new Map();
  for (const b of B) for (const a of A) { const o = ov(a, b); if (o > 0) { const k = `${b.speaker}>${a.speaker}`; m.set(k, (m.get(k) || 0) + o); } }
  const best = new Map();
  for (const [k, v] of m) { const [b, a] = k.split('>'); if (!best.has(b) || best.get(b).v < v) best.set(b, { a, v }); }
  let agree = 0, total = 0;
  for (const b of B) for (const a of A) { const o = ov(a, b); if (o > 0) { total += o; if (best.get(String(b.speaker)).a === String(a.speaker)) agree += o; } }
  return total ? +(agree / total).toFixed(4) : null;
}

/** One length through the chunked path, as a meeting runs it, and its numbers against ACCEPT. */
async function acceptOne(min, clip, models, sidecar, { efficiency, wholeMax, cfg }) {
  const tmp = path.join(os.tmpdir(), `qm-accept-${process.pid}-${min}.pcm`), store = `${tmp}.units`, tmpWorst = `${tmp}.worst.pcm`;
  tilePcm(clip.pcm, min * 60, tmp);
  try {
    const audioSec = fs.statSync(tmp).size / (SAMPLE_RATE * 2);
    let frontier = 0, pending = null, last = null;
    const chunks = [];
    // Where the chunks' time went, over the meeting: the boundary pass, the voiceprints of what each
    // committed, the turn pieces, and the grouping over the whole store.
    const steps = { boundaries: 0, voiceprints: 0, pieces: 0, grouping: 0 };
    const addSteps = (s) => { if (!s) return; steps.boundaries += s.boundariesMs || 0; steps.voiceprints += s.embedMs || 0; steps.pieces += s.piecesMs || 0; steps.grouping += s.clusterMs || 0; };
    while (audioSec >= frontier + cfg.CHUNK_SEC + cfg.CHUNK_OVERLAP_SEC) {
      const r = await diarize(tmp, models, sidecar, { quiet: true, taskpolicy: efficiency ? cfg.TASKPOLICY : null, extra: cfg.chunkRequest({ storePath: store, frontier, pending }, { qos: 'background' }) });
      if (!r.chunk) throw new Error(`the chunk from ${frontier}s failed`);
      chunks.push({ wallMs: r.wallMs, cpuMs: (r.usage && r.usage.cpuMs) || 0, peakMB: (r.usage && r.usage.maxRssMB) || 0 });
      addSteps(r.stats);
      last = { frontier, pending, wallMs: r.wallMs };
      frontier = r.chunk.ownTo; pending = r.chunk.pending || null;
    }
    const fin = await diarize(tmp, models, sidecar, { quiet: true, extra: cfg.chunkRequest({ storePath: store, frontier, pending }, { final: true }) });
    addSteps(fin.stats);
    // End at its worst: End just as the last chunk was finishing. The recorder cancels it, and the
    // final chunk reads its stretch again, with the overlap after it, the recorder's wait before
    // starting it, and the audio that arrived while it ran. The store is the meeting's: the final
    // chunk prunes what the cancelled one and the real final wrote, as a retry does.
    let worst = null;
    if (last) {
      const worstSec = last.frontier + cfg.CHUNK_SEC + cfg.CHUNK_OVERLAP_SEC + cfg.CHUNK_POLL_MS / 1000 + last.wallMs / 1000;
      tilePcm(clip.pcm, worstSec, tmpWorst);   // the same audio, tiled from the same start, a little longer
      const w = await diarize(tmpWorst, models, sidecar, { quiet: true, extra: cfg.chunkRequest({ storePath: store, frontier: last.frontier, pending: last.pending }, { final: true }) });
      worst = { endSec: +(w.wallMs / 1000).toFixed(1), readSec: +(worstSec - last.frontier).toFixed(1), peakMB: (w.usage && w.usage.maxRssMB) || 0 };
    }
    const whole = min <= wholeMax ? await diarize(tmp, models, sidecar, { quiet: true }) : null;
    const cpuMs = chunks.reduce((n, c) => n + c.cpuMs, 0) + ((fin.usage && fin.usage.cpuMs) || 0);
    const row = {
      minutes: min, chunks: chunks.length,
      chunkMaxSec: chunks.length ? +(Math.max(...chunks.map((c) => c.wallMs)) / 1000).toFixed(1) : 0,
      chunkPeakMB: Math.max(0, ...chunks.map((c) => c.peakMB), (fin.usage && fin.usage.maxRssMB) || 0, worst ? worst.peakMB : 0),
      endSec: +(fin.wallMs / 1000).toFixed(1),
      endWorstSec: worst ? worst.endSec : null, endWorstReadSec: worst ? worst.readSec : null,
      coreShare: +(cpuMs / 1000 / audioSec).toFixed(3),
      speakers: fin.speakers, regions: (fin.regions || []).length,
      wholeSpeakers: whole ? whole.speakers : null, wholeSec: whole ? +(whole.wallMs / 1000).toFixed(1) : null, wholePeakMB: whole && whole.usage ? whole.usage.maxRssMB : null,
      agree: whole ? labelAgreement(whole.regions || [], fin.regions || []) : null,
      stepsSec: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, +(v / 1000).toFixed(1)])),
    };
    row.checks = {
      memory: row.chunkPeakMB <= ACCEPT.chunkPeakMB,
      end: Math.max(row.endSec, row.endWorstSec || 0) <= ACCEPT.endSec,
      cpu: row.coreShare <= ACCEPT.coreShare,
      keepsUp: row.chunkMaxSec <= cfg.CHUNK_SEC,
      ...(whole ? { count: row.speakers === row.wholeSpeakers } : {}),
    };
    return row;
  } finally {
    for (const f of [tmp, store, tmpWorst]) { try { fs.unlinkSync(f); } catch { /* already gone */ } }
  }
}

async function cmdAccept() {
  const models = findModels(arg('--models'));
  if (!models) die(`models not found — run one meeting in the app first, or pass --models <dir> holding ${SEG_MODEL} and ${EMB_MODEL}`);
  const sidecar = sidecarPath();
  const minutes = String(arg('--minutes', '5,60,180')).split(',').map(Number).filter((m) => m > 0);
  if (!minutes.length) die('--minutes: a comma-separated list of positive numbers');
  const wholeMax = Number(arg('--whole-max', '20'));
  const cfg = require(path.join(DESKTOP, 'lib', 'localMeetingStream.js')).chunkConfig;
  const efficiency = process.platform === 'darwin' && fs.existsSync(cfg.TASKPOLICY);
  const clip = await benchClip(arg('--clip'));
  const m = machine();
  console.log(`models: ${models.dir}\nclip: ${clip.from} (${(clip.pcm.length / (SAMPLE_RATE * 2)).toFixed(1)}s, tiled)\nmachine: ${m.cpu} × ${m.cores}, ${m.memGB} GB, ${m.platform}/${m.arch}, node ${m.node}`);
  console.log(`chunks: ${cfg.CHUNK_SEC}s + ${cfg.CHUNK_OVERLAP_SEC}s either side, ${efficiency ? 'on the efficiency cores (as the app runs them)' : 'at normal priority (no efficiency cores here)'}`);
  console.log(`targets: a chunk ≤ ${ACCEPT.chunkPeakMB} MB, End ≤ ${ACCEPT.endSec}s at worst, ≤ ${Math.round(ACCEPT.coreShare * 100)}% of a core over the meeting, every chunk inside its ${cfg.CHUNK_SEC}s, the whole-file pass's voice count (up to ${wholeMax} min)\n`);
  console.log('minutes  chunks  longest  peak MB     End   core  speakers  agree');
  const rows = [];
  const mark = (ok) => (ok === undefined ? ' ' : ok ? '✓' : '✗');
  for (const min of minutes) {
    let row;
    try { row = await acceptOne(min, clip, models, sidecar, { efficiency, wholeMax, cfg }); } catch (e) { row = { minutes: min, error: e.message }; }
    rows.push(row);
    if (row.error) { console.log(`${String(min).padEnd(7)}  FAILED: ${row.error}`); continue; }
    const c = row.checks;
    const endShown = Math.max(row.endSec, row.endWorstSec || 0);   // the target is End at its worst
    console.log(`${String(min).padEnd(7)}${String(row.chunks).padStart(8)}${`${row.chunkMaxSec}s`.padStart(8)}${mark(c.keepsUp)}${String(row.chunkPeakMB).padStart(8)}${mark(c.memory)}${`${endShown}s`.padStart(7)}${mark(c.end)}${`${Math.round(row.coreShare * 100)}%`.padStart(6)}${mark(c.cpu)}${`${row.speakers}${row.wholeSpeakers != null ? `/${row.wholeSpeakers}` : ''}`.padStart(9)}${mark(c.count)}${row.agree != null ? `${(row.agree * 100).toFixed(1)}%`.padStart(8) : ''}`);
    if (row.endWorstSec != null) console.log(`         End: ${row.endSec}s as this meeting ended; ${row.endWorstSec}s at worst (End as a chunk was finishing: it is cancelled, ${row.endWorstReadSec}s read again)`);
    const s = row.stepsSec, total = s.boundaries + s.voiceprints + s.pieces + s.grouping;
    if (total > 0) console.log(`         time in: boundaries ${Math.round(100 * s.boundaries / total)}%, voiceprints ${Math.round(100 * s.voiceprints / total)}%, turn pieces ${Math.round(100 * s.pieces / total)}%, grouping ${Math.round(100 * s.grouping / total)}%`);
  }
  const failed = rows.filter((r) => r.error || Object.values(r.checks || {}).some((v) => v === false));
  console.log(failed.length ? `\n${failed.length} length(s) miss a target (✗ above)` : '\nevery target met');
  const outFile = arg('--out', path.join(process.cwd(), 'accept-results.json'));
  fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), machine: m, clip: path.basename(clip.from), models: models.dir, targets: ACCEPT, chunk: { sec: cfg.CHUNK_SEC, overlapSec: cfg.CHUNK_OVERLAP_SEC, efficiency }, rows }, null, 2));
  console.log(`wrote ${outFile}`);
  const baseFile = arg('--baseline');
  if (baseFile) {
    const base = (readJson(baseFile).rows) || [];
    const regress = [];
    for (const r of rows) {
      const b = base.find((x) => x.minutes === r.minutes);
      if (!b || r.error) continue;
      if (b.speakers != null && r.speakers !== b.speakers) regress.push(`${r.minutes} min: ${r.speakers} speaker(s), baseline ${b.speakers}`);
      for (const k of ['chunkMaxSec', 'chunkPeakMB', 'endSec', 'endWorstSec', 'coreShare']) if (Number.isFinite(b[k]) && Number.isFinite(r[k]) && r[k] > b[k] * BENCH_SLACK) regress.push(`${r.minutes} min: ${k} ${r[k]} vs baseline ${b[k]}`);
    }
    if (regress.length) { console.error(`REGRESSION vs ${baseFile}:\n  ${regress.join('\n  ')}`); process.exit(1); }
    console.log(`no regression vs ${baseFile}`);
  }
  if (process.argv.includes('--strict') && failed.length) process.exit(1);
}

if (require.main === module) {
  const cmd = process.argv[2], target = process.argv[3];
  const usage = 'usage:\n  node scripts/eval-speakers.js init <bundleDir>\n  node scripts/eval-speakers.js run <corpusDir|bundleDir> [--baseline <file>] [--models <dir>] [--sidecar <file>] [--out <file>]\n  node scripts/eval-speakers.js replay <corpusDir|bundleDir> [--chunked] [--compare | --compare-provider <name>] [--provider <name>] [--models <dir>] [--sidecar <file>] [--out <file>]\n  node scripts/eval-speakers.js bench [--minutes 5,20,40] [--clip <wav|pcm>] [--models <dir>] [--sidecar <file>] [--baseline <file>] [--out <file>]\n  node scripts/eval-speakers.js accept [--minutes 5,60,180] [--whole-max 20] [--clip <wav|pcm>] [--models <dir>] [--sidecar <file>] [--baseline <file>] [--strict] [--out <file>]';
  if (cmd === 'init' && target) cmdInit(path.resolve(target));
  else if (cmd === 'run' && target) cmdRun(path.resolve(target)).catch((e) => die(e.message));
  else if (cmd === 'replay' && target) cmdReplay(path.resolve(target)).catch((e) => die(e.message));
  else if (cmd === 'bench') cmdBench().catch((e) => die(e.message));
  else if (cmd === 'accept') cmdAccept().catch((e) => die(e.message));
  else { console.log(usage); process.exit(cmd ? 2 : 0); }
}

module.exports = {
  readObservations, observationLog, estimatePcmOffset, replayClockFor, compareLines, compareReplays, readClipPcm, tilePcm, benchRegressions, labelAgreement, ACCEPT,
  // for reidentify-speakers.js, which replays a meeting the same way and writes the names back
  replayOnce, findModels, sidecarPath, userDataDir, SEG_MODEL, EMB_MODEL,
};
