'use strict';


const { spawn } = require('child_process');
const https = require('https');
const path = require('path');
const fs = require('fs');
const os = require('os');
const DISCOVERY_TICK_MS = 20000;
const DISCOVERY_HEALTH_SEC = 90;
const MAX_DIAR_RUNS = 100;
const MAX_FAR_CLOCKS = 20000;
const MAX_STEP_FAILURES = 20;
const COVER_SLACK_SEC = 0.5;
const CHUNK_SEC = 90;
const CHUNK_OVERLAP_SEC = 10;
const CHUNK_POLL_MS = 5000;
const CHUNK_MAX_FAILURES = 3;
const CHUNK_BEHIND_SEC = 2 * CHUNK_SEC;
const TASKPOLICY = '/usr/sbin/taskpolicy';
const SIDECAR_EXIT_GRACE_MS = 3000;
const CHUNK_THREADS = { background: { boundary: 1, embed: 1 }, normal: { boundary: 1, embed: 2 } };
const { resegmentBySpeaker, unfoundedMic } = require('./diarize');
const { boundSpeakers, rosterFromParticipants } = require('./speakerBounds');
const { repairByScreen } = require('./speakerFusion');
const _obs = require('./speakerObservations');
const _vm = require('./voiceMatch');
const { auditTranscript, PROFILE_FAR, PROFILE_MIN_N: PROFILE_TRUST_N } = require('./transcriptAudit');
const { voicedFromSegments, describe: describeDiscovery } = require('./speakerDiscovery');
const { nameSpeakers } = require('./speakerObservations');
const { nameFromObservations, observationIntervals, withSoleRemoteName } = require('./speakerNaming');
const { EchoGate } = require('./echoGate');
const { findTwin, normText: _normText, textSim: _textSim, TWIN_R_FLOOR } = require('./echoTwin');
const { MicSilence } = require('./micSilence');
const { MeetingLevels } = require('./meetingLevels');

const ECHO_HOLD_MS = 2000;

// ── Helper/model path resolution (dev vs packaged, env overrides for testing) ──
function _existing(...candidates) {
  for (const c of candidates) { try { if (c && fs.existsSync(c)) return c; } catch {} }
  return candidates[candidates.length - 1];
}
function _macTranscriberPath() {
  return _existing(
    process.env.QM_MAC_TRANSCRIBER,
    path.join(__dirname, '..', 'native', 'mac-transcriber', '.build', 'release', 'QuickMindTranscriber'),
    process.resourcesPath && path.join(process.resourcesPath, 'mac-transcriber', 'QuickMindTranscriber')
  );
}
function _appLocale() {
  if (process.env.QM_MEETING_LOCALE) return process.env.QM_MEETING_LOCALE;
  try { return require('electron').app.getLocale() || null; } catch { return null; }
}

function _diarizeScriptPath() {
  return _existing(
    process.env.QM_DIARIZE_SCRIPT,
    path.join(__dirname, '..', 'native', 'whisper-transcriber', 'diarize-audio.js'),
    process.resourcesPath && path.join(process.resourcesPath, 'whisper-transcriber', 'diarize-audio.js')
  );
}
function _whisperScriptPath() {
  return _existing(
    process.env.QM_WHISPER_SCRIPT,
    path.join(__dirname, '..', 'native', 'whisper-transcriber', 'transcribe.js'),
    process.resourcesPath && path.join(process.resourcesPath, 'whisper-transcriber', 'transcribe.js')
  );
}
const WHISPER_MODEL_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

function _whisperModelName() {
  if (process.env.QM_WHISPER_MODEL_NAME) return process.env.QM_WHISPER_MODEL_NAME;
  const name = 'ggml-base.en.bin';
  const cores = (os.cpus() || []).length || 4;
  console.log(`[localMeeting] whisper model: ${name} (cores=${cores})`);
  return name;
}

function _modelDir() {
  if (process.env.QM_MODEL_DIR) return process.env.QM_MODEL_DIR;
  try {
    const { app } = require('electron');
    if (app && app.getPath) return path.join(app.getPath('userData'), 'whisper-models');
  } catch {}
  return path.join(os.tmpdir(), 'quickmind-whisper-models');
}

function _bundledModelDir() {
  try { if (process.resourcesPath) return path.join(process.resourcesPath, 'whisper-models'); } catch {}
  return null;
}

/**
 * Resolve a model file by name, preferring a bundled (shipped) copy, then a
 * previously-downloaded copy in userData. Returns an existing path or null.
 */
function _resolveModelFile(name) {
  const bundled = _bundledModelDir();
  const candidates = [bundled && path.join(bundled, name), path.join(_modelDir(), name)];
  for (const c of candidates) { try { if (c && fs.existsSync(c)) return c; } catch {} }
  return null;
}

function _download(url, dest, onProgress, _tmp) {
  return new Promise((resolve, reject) => {
    const tmp = _tmp || `${dest}.part.${process.pid}.${Date.now()}`;
    const req = https.get(url, { headers: { 'User-Agent': 'QuickMind' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return _download(res.headers.location, dest, onProgress, tmp).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`download HTTP ${res.statusCode}`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let got = 0, lastPct = -1;
      const out = fs.createWriteStream(tmp);
      res.on('data', (chunk) => {
        got += chunk.length;
        if (total && onProgress) {
          const pct = Math.floor((got / total) * 100);
          if (pct !== lastPct) { lastPct = pct; onProgress(pct, got, total); }
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => {
        if (fs.existsSync(dest)) { try { fs.unlinkSync(tmp); } catch {} return resolve(dest); }
        try { fs.renameSync(tmp, dest); resolve(dest); }
        catch (e) {
          if (fs.existsSync(dest)) { try { fs.unlinkSync(tmp); } catch {} return resolve(dest); }
          reject(e);
        }
      }));
      out.on('error', (e) => { try { fs.unlinkSync(tmp); } catch {} reject(e); });
    });
    req.on('error', (e) => { try { fs.unlinkSync(tmp); } catch {} reject(e); });
  });
}

/**
 * Resolve the whisper model path, downloading it on first use if needed.
 * Returns the absolute path to a ready model file, or null on failure.
 */
async function ensureWhisperModel(onProgress) {
  if (process.env.QM_WHISPER_MODEL && fs.existsSync(process.env.QM_WHISPER_MODEL)) {
    return process.env.QM_WHISPER_MODEL;
  }
  const name = _whisperModelName();
  const existing = _resolveModelFile(name);
  if (existing) return existing;
  const dir = _modelDir();
  const dest = path.join(dir, name);

  try {
    fs.mkdirSync(dir, { recursive: true });
    const url = WHISPER_MODEL_BASE + name;
    console.log(`[localMeeting] downloading whisper model ${name} → ${dest}`);
    await _download(url, dest, onProgress);
    console.log(`[localMeeting] whisper model ready: ${dest}`);
    return dest;
  } catch (e) {
    console.error('[localMeeting] whisper model download failed:', e.message);
    try { fs.unlinkSync(dest + '.part'); } catch {}
    return null;
  }
}

const SILERO_URL = 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx';
async function _ensureSileroModel() {
  const bundledOrCached = _resolveModelFile('silero_vad.onnx');
  if (bundledOrCached) return bundledOrCached;
  const dest = path.join(_modelDir(), 'silero_vad.onnx');
  try {
    fs.mkdirSync(_modelDir(), { recursive: true });
    await _download(SILERO_URL, dest, null);
    console.log('[localMeeting] silero vad model ready');
    return dest;
  } catch (e) {
    console.warn('[localMeeting] silero vad download failed (energy VAD fallback):', e.message);
    try { fs.unlinkSync(dest + '.part'); } catch {}
    return null;
  }
}

const DIARIZE_SEG_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2';
const DIARIZE_SEG_FILE = 'sherpa-pyannote-segmentation-3-0.onnx';
const DIARIZE_EMB_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx';
const DIARIZE_EMB_FILE = 'nemo_en_titanet_small.onnx';

async function ensureDiarizationModels() {
  try {
    fs.mkdirSync(_modelDir(), { recursive: true });
    let embModel = _resolveModelFile(DIARIZE_EMB_FILE);
    if (!embModel) {
      const dest = path.join(_modelDir(), DIARIZE_EMB_FILE);
      await _download(DIARIZE_EMB_URL, dest, null);
      embModel = dest;
    }
    let segModel = _resolveModelFile(DIARIZE_SEG_FILE);
    if (!segModel) {
      const tar = path.join(_modelDir(), 'seg.tar.bz2');
      const exdir = path.join(_modelDir(), 'seg-extract');
      const dest = path.join(_modelDir(), DIARIZE_SEG_FILE);
      try {
        await _download(DIARIZE_SEG_URL, tar, null);
        fs.mkdirSync(exdir, { recursive: true });
        require('child_process').execFileSync('tar', ['xjf', tar, '-C', exdir], { stdio: 'ignore' });
        const found = _findFile(exdir, 'model.onnx');
        if (!found) throw new Error('model.onnx not found in segmentation archive');
        fs.renameSync(found, dest);
        segModel = dest;
      } finally {
        try { fs.rmSync(exdir, { recursive: true, force: true }); } catch {}
        try { fs.unlinkSync(tar); } catch {}
      }
    }
    console.log('[localMeeting] diarization models ready');
    return { segModel, embModel };
  } catch (e) {
    console.warn('[localMeeting] diarization models unavailable (far end stays "others"):', e.message);
    try { fs.unlinkSync(path.join(_modelDir(), DIARIZE_EMB_FILE) + '.part'); } catch {}
    return null;
  }
}

function _findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { const hit = _findFile(p, name); if (hit) return hit; }
    else if (entry.name === name) return p;
  }
  return null;
}

// ── Helper dependency install-on-first-use ──────────────────────────────────
const REQUIRED_HELPER_MODULES = ['smart-whisper', 'onnxruntime-node', '@huggingface/transformers', 'sherpa-onnx-node'];
function _missingHelperModules(helperDir) {
  const nm = path.join(helperDir, 'node_modules');
  return REQUIRED_HELPER_MODULES.filter((m) => {
    try {
      const dir = path.join(nm, ...m.split('/'));
      if (!fs.existsSync(dir)) return true;
      if (m === 'smart-whisper' && !fs.existsSync(path.join(dir, 'build', 'Release', 'smart-whisper.node'))) return true;
      return false;
    } catch { return true; }
  });
}

function _patchSmartWhisperGyp(helperDir) {
  try {
    const gyp = path.join(helperDir, 'node_modules', 'smart-whisper', 'binding.gyp');
    if (!fs.existsSync(gyp)) { console.warn('[localMeeting] smart-whisper binding.gyp not found — package extract incomplete?'); return; }
    const src = fs.readFileSync(gyp, 'utf8');
    const BAD  = String.raw`<!@(node -p \"require('node-addon-api').include\")`;
    const GOOD = String.raw`<!(node -p \"require('node-addon-api').include_dir\")`;
    if (src.includes(BAD)) {
      fs.writeFileSync(gyp, src.split(BAD).join(GOOD));
      console.log('[localMeeting] patched smart-whisper binding.gyp for space-safe include path');
    } else {
      console.log(`[localMeeting] smart-whisper binding.gyp already space-safe (${src.includes('include_dir') ? 'patched' : 'unrecognized layout'})`);
    }
  } catch (e) { console.warn('[localMeeting] binding.gyp patch skipped:', e.message); }
}

function _whisperAddonPresent(helperDir) {
  return fs.existsSync(path.join(helperDir, 'node_modules', 'smart-whisper', 'build', 'Release', 'smart-whisper.node'));
}

function _runNpm(args, helperDir) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const k of Object.keys(env)) { if (/^npm_/i.test(k)) delete env[k]; }
    if (process.platform === 'darwin' && !env.PYTHON && fs.existsSync('/usr/bin/python3')) env.PYTHON = '/usr/bin/python3';
    const child = spawn(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args,
      {
        cwd: helperDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        env,
      }
    );
    child.stdout.on('data', (d) => { const s = String(d).trim(); if (s) console.log(`[localMeeting:npm] ${s}`); });
    child.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.log(`[localMeeting:npm] ${s}`); });
    child.on('error', (e) => { console.error(`[localMeeting] npm could not start (${e.message})`); resolve(-1); });
    child.on('exit', (code) => resolve(code));
  });
}

function _isPackagedApp() {
  try { return require('electron').app.isPackaged; } catch { return false; }
}

async function _ensureWhisperDeps(helperDir) {
  const missing = _missingHelperModules(helperDir);
  if (missing.length === 0) return true;
  if (_isPackagedApp()) {
    console.warn(`[localMeeting] bundled whisper addon missing [${missing.join(', ')}] — Local unavailable on this machine (no runtime compile in packaged builds); use Cloud transcription.`);
    return false;
  }
  console.log(`[localMeeting] (dev) whisper helper deps missing [${missing.join(', ')}] — installing in ${helperDir} (this can take a few minutes)`);
  const installCode = await _runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], helperDir);
  if (installCode !== 0) {
    console.error(`[localMeeting] npm install exited ${installCode} — run "npm install" in ${helperDir} manually.`);
    return false;
  }
  _patchSmartWhisperGyp(helperDir);
  let rebuildCode = await _runNpm(['rebuild', '--foreground-scripts', '--no-audit', '--no-fund'], helperDir);
  console.log(`[localMeeting] npm rebuild exited ${rebuildCode}; smart-whisper addon present: ${_whisperAddonPresent(helperDir)}`);
  if (!_whisperAddonPresent(helperDir)) {
    console.log('[localMeeting] addon still missing — forcing targeted rebuild of smart-whisper');
    rebuildCode = await _runNpm(['rebuild', 'smart-whisper', '--foreground-scripts', '--no-audit', '--no-fund'], helperDir);
    console.log(`[localMeeting] targeted rebuild exited ${rebuildCode}; addon present: ${_whisperAddonPresent(helperDir)}`);
  }
  const stillMissing = _missingHelperModules(helperDir);
  const ok = rebuildCode === 0 && stillMissing.length === 0;
  if (ok) console.log('[localMeeting] whisper helper dependencies installed');
  else console.error(`[localMeeting] npm rebuild exited ${rebuildCode}, still missing [${stillMissing.join(', ')}] — run "npm install" in ${helperDir} manually.`);
  return ok;
}


function localSetupStatus() {
  if (localEngine() === 'mac-native') return { engine: 'mac-native', ready: true, needsDeps: false, needsModel: false, modelName: null, installable: true };
  const helperDir = path.dirname(_whisperScriptPath());
  const needsDeps = _missingHelperModules(helperDir).length > 0;
  const override = process.env.QM_WHISPER_MODEL && fs.existsSync(process.env.QM_WHISPER_MODEL);
  const modelName = _whisperModelName();
  const needsModel = !override && !_resolveModelFile(modelName);
  const installable = !(needsDeps && _isPackagedApp());
  return { engine: 'whisper', ready: !needsDeps && !needsModel, needsDeps, needsModel, modelName, installable };
}

let _prepareInFlight = null;
const _prepareListeners = new Set();

async function prepareLocal(onProgress) {
  const report = (p) => { for (const l of _prepareListeners) { try { l(p); } catch {} } };
  const status = localSetupStatus();
  if (status.ready) { try { onProgress && onProgress({ stage: 'done' }); } catch {} return { ok: true }; }

  if (_prepareInFlight) {
    if (onProgress) _prepareListeners.add(onProgress);
    const r = await _prepareInFlight;
    if (onProgress) _prepareListeners.delete(onProgress);
    return r;
  }
  if (onProgress) _prepareListeners.add(onProgress);
  _prepareInFlight = _prepareLocalOnce(report).finally(() => {
    _prepareInFlight = null;
    _prepareListeners.clear();
  });
  return _prepareInFlight;
}

async function _prepareLocalOnce(report) {
  const status = localSetupStatus();
  if (status.ready) { report({ stage: 'done' }); return { ok: true }; }
  if (status.needsDeps) {
    report({ stage: 'deps' });
    const ok = await _ensureWhisperDeps(path.dirname(_whisperScriptPath()));
    if (!ok) {
      const hint = _isPackagedApp()
        ? 'On-device transcription isn\'t available on this machine. Switch to Cloud (Deepgram) transcription in Settings to record meetings.'
        : (process.platform === 'darwin'
          ? 'Speech component install failed. This usually means Xcode Command Line Tools are missing (run: xcode-select --install), Node 22 is in use (Node 20 LTS builds cleanly), or the app folder path contains spaces. Details are in the app log.'
          : 'Speech component install failed — check the app log, then try again.');
      return { ok: false, error: hint };
    }
  }
  if (status.needsModel) {
    report({ stage: 'model', pct: 0 });
    const model = await ensureWhisperModel((pct, got, total) => {
      report({ stage: 'model', pct, gotMb: Math.round(got / 1e6), totalMb: Math.round(total / 1e6) });
    });
    if (!model) return { ok: false, error: 'Model download failed — check your internet connection and try again.' };
  }
  await _ensureSileroModel();
  report({ stage: 'done' });
  return { ok: true };
}

const _ts = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function _dedupeEcho(segments) {
  const out = [];
  let dropped = 0;
  const far = segments.filter((o) => o.speaker !== 'Me');
  for (const s of segments) {
    if (s.speaker === 'Me' && findTwin(s, far)) { dropped++; continue; }
    out.push(s);
  }
  if (dropped) console.log(`[localMeeting] echo dedup dropped ${dropped} mic copies of far-end speech`);
  return out;
}

function _mergeFragments(segments) {
  const out = [];
  for (const s of segments) {
    const last = out[out.length - 1];
    if (last && last.speaker === s.speaker
        && (s.start - last.end) <= 3
        && (last.text.length + s.text.length) < 500) {
      last.text = `${last.text.replace(/\s+$/, '')} ${String(s.text).trim()}`;
      last.end = Math.max(last.end, s.end);
      if (Number.isFinite(s.confidence) && Number.isFinite(last.confidence)) {
        last.confidence = Math.min(last.confidence, s.confidence);
      }
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** Pick the local engine for this machine. Override with QM_FORCE_WHISPER=1. */
function _perChannelThreads() {
  const cores = (os.cpus() || []).length || 4;
  return Math.max(1, Math.min(8, Math.floor((cores - 2) / 2)));
}

let _taskpolicy = null;
function _hasTaskpolicy() {
  if (_taskpolicy == null) { try { _taskpolicy = process.platform === 'darwin' && fs.existsSync(TASKPOLICY); } catch { _taskpolicy = false; } }
  return _taskpolicy;
}

function _resolveBin(bin) {
  if (!bin) return null;
  if (path.isAbsolute(bin)) return bin;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { }
  }
  return null;
}

function _deprioritize(child) {
  try {
    if (child && child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch { }
}

function _chunkAudioSec(req, fileSec) {
  const over = Math.max(0, Number(req.overlapSec) || 0);
  const from = Math.max(0, (Number(req.ownFrom) || 0) - over);
  const to = req.final || !Number.isFinite(Number(req.ownTo)) ? fileSec : Math.min(fileSec, Number(req.ownTo) + over);
  const p = req.pending && Number.isFinite(req.pending.start) && Number.isFinite(req.pending.end) ? req.pending.end - req.pending.start : 0;
  return Math.max(0, to - from) + p;
}

function _endThreads() {
  let cores = 4;
  try { cores = os.cpus().length || cores; } catch { }
  return Math.max(2, Math.min(4, Math.floor(cores / 2)));
}

function _chunkRequestFor(c, { final = false, qos = 'normal' } = {}) {
  const t = final ? { boundary: _endThreads(), embed: _endThreads() } : (CHUNK_THREADS[qos] || CHUNK_THREADS.normal);
  return {
    mode: 'chunk', storePath: c.storePath, ownFrom: c.frontier, ownTo: final ? null : c.frontier + CHUNK_SEC,
    overlapSec: CHUNK_OVERLAP_SEC, pending: c.pending, final: !!final,
    boundaryThreads: t.boundary, embedThreads: t.embed,
  };
}

function localEngine() {
  if (process.platform === 'darwin' && process.env.QM_FORCE_WHISPER !== '1') {
    const darwinMajor = parseInt(os.release().split('.')[0], 10);
    if (darwinMajor >= 25 && fs.existsSync(_macTranscriberPath())) return 'mac-native';
  }
  return 'whisper';
}

class LocalMeetingStream {
  constructor() {
    this.startedAt = null;
    this.endedAt = null;
    this.appContext = null;
    this._recording = false;
    this._engine = null;
    this._procs = [];
    this._segments = [];
    this._diarize = process.env.QM_DIARIZE !== '0';
    this._sidecars = new Map();
    this._diarRuns = [];
    this._liveDiarKilledAtStop = false;
    this._liveAnswer = null;
    this._stepFailures = [];
    this._chunkedOn = process.env.QM_DIARIZE_CHUNKED !== '0';
    this._chunked = null;
    this._lastChunk = null;
    this._silenceTimer = null;
    this._echoGate = null;
    this._meHold = [];
    this._meHoldTimer = null;
    this._echoLocked = false;
    this._farRecent = [];
    this._founderSec = null;
    this._observations = null;
    this._farClock = null;
    this._helperEpochWallMs = null;
    this._liveNamesSig = null;
  }

  get isRecording() { return this._recording; }

  async start(opts = {}) {
    this.appContext = opts.appContext || null;
    this.startedAt = new Date();
    this.endedAt = null;
    this._segments = [];
    this._procs = [];
    this._echoGate = null;
    this._micSilence = new MicSilence();
    this._meHold = [];
    this._echoLocked = false;
    this._farRecent = [];
    this._founderSec = null;
    this._observations = opts.speakerObservations || null;
    this._lastCentroids = null; this._lastBounds = null; this._liveBoundsSig = null;
    this._liveRepairSig = null;
    this._diarRuns = []; this._liveDiarKilledAtStop = false;
    this._liveAnswer = null; this._stepFailures = [];
    this._chunked = null; this._lastChunk = null;
    this._discovery = opts.speakerDiscovery || null;
    this._discoverySaidNotFound = false;
    this._voiceProfiles = opts.voiceProfiles || null;
    this._voiceprints = {};
    this._voiceStats = null;
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }
    this._farClock = null;
    this._farClocks = [];
    this._helperEpochWallMs = null;
    this._liveNamesSig = null;
    if (this._meHoldTimer) { clearTimeout(this._meHoldTimer); this._meHoldTimer = null; }
    this._engine = (opts.engine === 'whisper' && localEngine() !== 'whisper') ? 'whisper' : localEngine();
    this._onSegment = typeof opts.onSegment === 'function' ? opts.onSegment : null;
    this._onCaptureMode = typeof opts.onCaptureMode === 'function' ? opts.onCaptureMode : null;
    this._onDegraded = typeof opts.onDegraded === 'function' ? opts.onDegraded : null;
    this._onRelabel = typeof opts.onRelabel === 'function' ? opts.onRelabel : null;
    this._levels = typeof opts.onLevel === 'function' ? new MeetingLevels({ onLevel: opts.onLevel }) : null;
    this._retainFarEndAudio = typeof opts.retainFarEndAudio === 'function' ? opts.retainFarEndAudio : null;
    if (process.env.QM_DIARIZE === '1') this._diarize = true;
    else if (process.env.QM_DIARIZE === '0') this._diarize = false;
    else if (typeof opts.diarize === 'boolean') this._diarize = opts.diarize;
    const _terms = process.env.QM_WHISPER_PROMPT === '1'
      ? [...new Set((opts.keyterms || []).filter((w) => typeof w === 'string' && w.trim()).map((w) => w.trim()))]
      : [];
    this._prompt = _terms.length ? `Glossary of terms that may appear: ${_terms.join(', ')}.`.slice(0, 700) : null;

    if (this._diarize) {
      this._pcmPath = path.join(os.tmpdir(), `qm-meeting-${process.pid}-${Date.now()}.pcm`);
      this._pcmRate = 16000;
    }

    try {
      if (this._engine === 'mac-native') {
        const bin = _macTranscriberPath();
        if (!fs.existsSync(bin)) { console.error('[localMeeting] mac helper missing:', bin); return false; }
        const args = [];
        const loc = _appLocale();
        if (loc) args.push('--locale', loc);
        if (this._pcmPath) args.push('--audio-dump', this._pcmPath);
        const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        this._helperEpochWallMs = Date.now();
        _deprioritize(child);
        const rec = { child, speaker: null, lastOutputAt: Date.now() };
        this._attach(rec);
        this._procs.push(rec);
        this._armSilenceWatch(rec);
      } else {
        if (!await this._startWhisperChannels()) { this._closeFarEndTee(); return false; }
        this._openFarEndTee();
      }
    } catch (e) {
      console.error('[localMeeting] spawn failed:', e.message);
      return false;
    }

    this._recording = true;
    this._startLiveDiarization();
    if (this._discovery) {
      this._discoveryTimer = setInterval(() => { try { this._discoveryTick(); } catch (e) { console.warn('[localMeeting] discovery tick failed:', e.message); } }, DISCOVERY_TICK_MS);
      if (this._discoveryTimer.unref) this._discoveryTimer.unref();
    }
    console.log(`[localMeeting] started — engine=${this._engine}, procs=${this._procs.length}`);
    return true;
  }

  async _startWhisperChannels() {
    const script = _whisperScriptPath();
    if (!fs.existsSync(script)) { console.error('[localMeeting] whisper script missing:', script); return false; }
    if (!await _ensureWhisperDeps(path.dirname(script))) return false;
    let lastLog = 0;
    const model = await ensureWhisperModel((pct, got, total) => {
      const now = Date.now();
      if (pct === 100 || now - lastLog > 1000) {
        lastLog = now;
        console.log(`[localMeeting] model download ${pct}% (${(got / 1e6).toFixed(0)}/${(total / 1e6).toFixed(0)} MB)`);
      }
    });
    if (!model) { console.error('[localMeeting] whisper model unavailable (download failed and no QM_WHISPER_MODEL)'); return false; }
    const vadModel = await _ensureSileroModel();
    const _isPackaged = (() => { try { return require('electron').app.isPackaged; } catch { return false; } })();
    const lockDir = path.join(require('os').tmpdir(), `qm-whisper-lock-${process.pid}`);
    try { fs.rmdirSync(lockDir); } catch {}
    this._spawnCfg = { script, model, vadModel, lockDir, nodeBin: process.env.QM_NODE_BIN || (_isPackaged ? process.execPath : 'node') };
    for (const speaker of ['Me', 'others']) {
      this._procs.push(this._spawnWhisperChild(speaker));
    }
    return true;
  }

  _openFarEndTee() {
    if (!this._diarize) return;
    if (this._pcmWriteStream) { try { this._pcmWriteStream.destroy(); } catch {} this._pcmWriteStream = null; }
    if (this._pcmPath) { try { fs.unlinkSync(this._pcmPath); } catch {} }
    this._pcmPath = path.join(os.tmpdir(), `qm-meeting-${process.pid}-${Date.now()}.pcm`);
    this._pcmRate = 16000;
    this._pcmBytesWritten = 0;
    this._pcmStartOffset = 0;
    this._farClock = null;
    this._farClocks = [];
    try { this._pcmWriteStream = fs.createWriteStream(this._pcmPath); }
    catch (e) { console.warn('[localMeeting] far-end capture unavailable:', e.message); this._pcmWriteStream = null; this._pcmPath = null; }
  }

  _closeFarEndTee() {
    if (this._pcmWriteStream) { try { this._pcmWriteStream.destroy(); } catch {} this._pcmWriteStream = null; }
    if (this._pcmPath) { try { fs.unlinkSync(this._pcmPath); } catch {} this._pcmPath = null; }
  }

  _spawnWhisperChild(speaker) {
    const { script, model, vadModel, lockDir, nodeBin } = this._spawnCfg;
    const args = [script, '--speaker', speaker, '--model', model];
    if (this._prompt) args.push('--prompt', this._prompt);
    if (vadModel) args.push('--vad', vadModel);
    if (process.env.QM_WHISPER_GPU === '1') args.push('--gpu');
    if (this._diarize && speaker === 'others') args.push('--word-times');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    if (!process.env.QM_WHISPER_THREADS) env.QM_WHISPER_THREADS = String(_perChannelThreads());
    if (lockDir) env.QM_WHISPER_LOCK = lockDir;
    const child = spawn(nodeBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    _deprioritize(child);
    const pcmBaseSec = (speaker === 'others')
      ? (this._pcmBytesWritten || 0) / ((this._pcmRate || 16000) * 2)
      : 0;
    const rec = { child, speaker, lastOutputAt: Date.now(), restarts: 0, pcmBaseSec };
    this._attach(rec);
    return rec;
  }

  _attach(rec) {
    const { child, speaker } = rec;
    let buf = '';
    child.stdout.on('data', (d) => {
      rec.lastOutputAt = Date.now();
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'segment' && msg.text) {
          const base = rec.pcmBaseSec || 0;
          const isFinal = msg.final !== false;
          const seg = {
            speaker: msg.speaker || speaker || 'Speaker',
            text: String(msg.text),
            start: (Number(msg.start) || 0) + base,
            end: (Number(msg.end) || 0) + base,
            confidence: Number.isFinite(Number(msg.confidence)) ? Number(msg.confidence) : 1,
          };
          if (Number.isFinite(Number(msg.voicedMs))) seg.voicedMs = Number(msg.voicedMs);
          if (Array.isArray(msg.words) && msg.words.length) {
            seg.words = msg.words.map((w) => ({
              text: String(w.text || ''),
              start: (Number(w.start) || 0) + base,
              end: (Number(w.end) || 0) + base,
            }));
          }
          if (seg.speaker !== 'Me') this._noteFar(seg);
          if (isFinal && seg.speaker === 'Me' && this._echoGate) this._gateMe(seg);
          else this._commitSegment(seg, isFinal);
        } else if (msg.type === 'env') {
          if (!this._echoGate) this._echoGate = new EchoGate();
          this._echoGate.feedEnvelope(msg.channel === 'mic' ? 'mic' : 'far', Number(msg.t0), msg.e);
          if (this._micSilence) {
            this._micSilence.feed(msg.channel === 'mic' ? 'mic' : 'far', msg.e);
            if (this._micSilence.check()) this._reportNoMicAudio();
          }
          if (this._levels) this._levels.feedEnvelope(msg.channel === 'mic' ? 'mic' : 'far', msg.e);
          if (msg.channel !== 'mic' && this._meHold.length) this._drainMeHold(false);
        } else if (msg.type === 'status') {
          if (msg.status === 'silero-unavailable') console.warn(`[localMeeting:${speaker || 'mac'}] ⚠ Silero VAD UNAVAILABLE — using crude energy VAD (higher hallucination risk). Check the stderr line above for why.`);
          else console.log(`[localMeeting:${speaker || 'mac'}] status=${msg.status}`);
          if (msg.status === 'audio-dump') {
            this._pcmStartOffset = Number(msg.startOffset);
            this._pcmRate = Number(msg.sampleRate) || 16000;
            console.log(`[localMeeting:mac] far-end audio file starts at ${this._pcmStartOffset}s on the helper clock (${this._pcmRate} Hz)`);
          }
        } else if (msg.type === 'error') {
          console.error(`[localMeeting:${speaker || 'mac'}] error=${msg.error}`);
          if (msg.degraded) {
            this._degraded = this._degraded || [];
            if (!this._degraded.includes(msg.degraded)) {
              this._degraded.push(msg.degraded);
              console.warn(`[localMeeting] ⚠ DEGRADED: ${msg.degraded} — the transcript will be incomplete`);
              if (this._onDegraded) { try { this._onDegraded(msg.degraded); } catch (e) { console.warn('[localMeeting] onDegraded threw:', e && e.message); } }
            }
          }
        }
      }
    });
    child.stderr.on('data', (d) => { rec.lastOutputAt = Date.now(); console.error(`[localMeeting:${speaker || 'mac'} stderr] ${d.toString().trim()}`); });
    if (child.stdin) child.stdin.on('error', () => {});
    child.on('exit', (code) => {
      console.log(`[localMeeting:${speaker || 'mac'}] exit code=${code}`);
      const crashed = code !== 0 && code !== null;
      if (this._recording && this._engine === 'mac-native' && rec.speaker === null) {
        this._fallbackToWhisper(`helper exited (code=${code})`, String(code));
        return;
      }
      if (crashed && this._recording && this._engine === 'whisper' && rec === this._procs.find((p) => p.speaker === rec.speaker)) {
        try { require('./analytics').track('meeting_channel_crashed', { channel: rec.speaker === 'Me' ? 'mic' : 'system', restarts: rec.restarts || 0, gave_up: (rec.restarts || 0) >= 3, exit_code: String(code) }); } catch {}
        if ((rec.restarts || 0) >= 3) {
          console.error(`[localMeeting:${rec.speaker}] crashed ${rec.restarts}× — giving up on this channel`);
          return;
        }
        console.warn(`[localMeeting:${rec.speaker}] helper crashed (code=${code}) — respawning (restart #${(rec.restarts || 0) + 1})`);
        const fresh = this._spawnWhisperChild(rec.speaker);
        fresh.restarts = (rec.restarts || 0) + 1;
        const i = this._procs.indexOf(rec);
        if (i >= 0) this._procs[i] = fresh; else this._procs.push(fresh);
      }
    });
    child.on('error', (e) => console.error(`[localMeeting:${speaker || 'mac'}] proc error: ${e.message}`));
  }

  _reportNoMicAudio() {
    const m = this._micSilence.summary();
    console.warn(`[localMeeting] ⚠ the microphone is silent — ${m.farSpeechSec}s of far-end speech heard, mic sent ${m.micSec}s of audio peaking at ${m.micPeakDb == null ? 'nothing' : m.micPeakDb + ' dBFS'}. Wrong input device, muted, or held by another app — the user's side is not being recorded`);
    this._degraded = this._degraded || [];
    if (!this._degraded.includes('no-mic-audio')) this._degraded.push('no-mic-audio');
    if (this._onDegraded) { try { this._onDegraded('no-mic-audio'); } catch (e) { console.warn('[localMeeting] onDegraded threw:', e && e.message); } }
  }

  _fallbackToWhisper(reason, exitCode) {
    if (this._macFallbackTried) return;
    this._macFallbackTried = true;
    this._clearSilenceWatch();
    console.warn(`[localMeeting] mac-native ${reason} — falling back to bundled whisper engine`);
    try {
      require('./analytics').track('meeting_channel_crashed', {
        channel: 'mac-native', restarts: 0, gave_up: false,
        exit_code: exitCode === undefined ? 'silent' : exitCode,
      });
    } catch {}
    this._procs = this._procs.filter((p) => p.speaker !== null);
    this._engine = 'whisper';
    if (this._onCaptureMode) {
      try { this._onCaptureMode('pcm'); }
      catch (e) { console.error('[localMeeting] could not ask the renderer for PCM:', e.message); }
    } else {
      console.error('[localMeeting] no onCaptureMode hook — whisper will receive NO audio');
    }
    this._startWhisperChannels()
      .then((ok) => {
        if (ok) {
          console.log('[localMeeting] whisper fallback active — transcription resumed');
          this._openFarEndTee();
        } else {
          console.error('[localMeeting] whisper fallback failed — meeting continues without local transcription');
        }
      })
      .catch((e) => console.error('[localMeeting] whisper fallback error:', e.message));
  }

  _armSilenceWatch(rec) {
    this._clearSilenceWatch();
    const SILENT_MS = 8000;
    this._silenceTimer = setTimeout(() => {
      this._silenceTimer = null;
      if (!this._recording || this._macFallbackTried) return;
      const quiet = Date.now() - (rec.lastOutputAt || 0);
      if (quiet < SILENT_MS) return;
      console.error(
        `[localMeeting] mac-native helper produced NO output in ${Math.round(quiet / 1000)}s — it is wedged, not working. `
        + 'Most likely Speech Recognition consent was never granted (System Settings → Privacy & Security → Speech Recognition).'
      );
      try { rec.child.kill('SIGKILL'); } catch {}
      this._fallbackToWhisper('helper never produced output', undefined);
    }, SILENT_MS);
    if (this._silenceTimer.unref) this._silenceTimer.unref();
  }

  _clearSilenceWatch() {
    if (this._silenceTimer) { clearTimeout(this._silenceTimer); this._silenceTimer = null; }
  }

  _commitSegment(seg, isFinal, note = '') {
    if (isFinal) this._segments.push(seg);
    if (this._onSegment) {
      try { this._onSegment({ ...seg, interim: !isFinal }); } catch {}
    }
    if (isFinal) console.log(`[localMeeting ▶ ${_ts(seg.start)}] ${seg.speaker}: ${seg.text}${note}`);
  }

  _gateMe(seg) {
    const v = this._scoreMe(seg);
    const d = this._decideMe(seg, v);
    if (d !== 'undecided' || !this._recording) return this._settleMe(seg, v, d === 'echo');
    this._meHold.push({ seg, deadline: Date.now() + ECHO_HOLD_MS });
    this._armMeHold();
  }

  _decideMe(seg, v) {
    if (v.echo) return 'echo';
    if (v.hold) return 'undecided';
    if (!this._echoLocked) return 'keep';
    const audioAllows = !v.ready || v.r >= TWIN_R_FLOOR;
    if (!audioAllows) return 'keep';
    if (findTwin(seg, this._farRecent)) return 'echo';
    return v.ready ? 'undecided' : 'keep';
  }

  _noteFar(seg) {
    this._farRecent.push({ start: seg.start, end: seg.end, text: seg.text });
    if (this._farRecent.length > 400) this._farRecent.splice(0, this._farRecent.length - 400);
    if (this._meHold.length) this._drainMeHold(false);
  }

  _armMeHold() {
    if (this._meHoldTimer || !this._meHold.length) return;
    const wait = Math.max(0, this._meHold[0].deadline - Date.now());
    this._meHoldTimer = setTimeout(() => { this._meHoldTimer = null; this._drainMeHold(false); }, wait);
  }

  _drainMeHold(force) {
    while (this._meHold.length) {
      const h = this._meHold[0];
      const v = this._scoreMe(h.seg);
      const d = this._decideMe(h.seg, v);
      if (d === 'undecided' && !force && Date.now() < h.deadline) break;
      this._meHold.shift();
      this._settleMe(h.seg, v, d === 'echo');
    }
    this._armMeHold();
  }

  _scoreMe(seg) {
    if (!this._echoGate) return { ready: false, hold: false, echo: false, r: 0 };
    const v = this._echoGate.score(seg.start, seg.end);
    if (!this._echoLocked) this._onEchoLock();
    return v;
  }

  _onEchoLock() {
    const lag = this._echoGate.lag();
    if (!lag || !lag.locked) return;
    this._echoLocked = true;
    console.log(`[localMeeting] echo gate: the mic hears the far end (lag=${lag.lagSec >= 0 ? '+' : ''}${lag.lagSec.toFixed(2)}s r=${lag.r.toFixed(2)} z=${lag.z.toFixed(1)}) — speakers, not headphones; mic copies of far-end speech are dropped`);
    const removes = [];
    this._segments = this._segments.filter((s) => {
      if (s.speaker !== 'Me') return true;
      const v = this._echoGate.score(s.start, s.end);
      const echo = v.echo || ((!v.ready || v.r >= TWIN_R_FLOOR) && !!findTwin(s, this._farRecent));
      if (!echo) return true;
      console.log(`[localMeeting] echo gate took back Me @${_ts(s.start)} (r=${v.r.toFixed(2)}${v.echo ? '' : ', twin'}): "${s.text.slice(0, 60)}"`);
      removes.push(String(s.start));
      return false;
    });
    if (removes.length && this._onRelabel) {
      try { this._onRelabel({ removes }); } catch {}
    }
  }

  _settleMe(seg, v, echo = v.echo) {
    if (echo) {
      console.log(`[localMeeting] echo gate dropped Me @${_ts(seg.start)} (r=${v.r.toFixed(2)}${Number.isFinite(v.lagSec) ? ` lag=${v.lagSec.toFixed(2)}s` : ''}${v.echo ? '' : ' twin'}): "${seg.text.slice(0, 60)}"`);
      if (this._onRelabel) { try { this._onRelabel({ removes: [String(seg.start)] }); } catch {} }
      return;
    }
    // Kept lines log their score too, so a run's whole distribution is in the
    this._commitSegment(seg, true, v.ready ? ` (echo r=${v.r.toFixed(2)})` : '');
  }

  sendMicAudio(chunk)    { this._feed('Me', chunk); }
  sendSystemAudio(chunk) { this._feed('others', chunk); }
  _feed(speaker, chunk) {
    if (this._engine !== 'whisper') return;
    if (speaker === 'others' && this._pcmWriteStream) {
      try {
        this._pcmWriteStream.write(chunk);
        this._pcmBytesWritten = (this._pcmBytesWritten || 0) + chunk.length;
        this._farClock = { wallMs: Date.now(), segSec: this._pcmBytesWritten / ((this._pcmRate || 16000) * 2) };
        const hist = this._farClocks || (this._farClocks = []);
        if (!hist.length || this._farClock.wallMs - hist[hist.length - 1].wallMs >= 1000) hist.push(this._farClock);
      } catch {}
    }
    if (!this._echoGate) this._echoGate = new EchoGate({ sampleRate: this._pcmRate || 16000 });
    this._echoGate.feed(speaker === 'Me' ? 'mic' : 'far', chunk);
    if (this._levels) this._levels.feedPcm(speaker === 'Me' ? 'mic' : 'far', chunk);
    if (speaker === 'others' && this._meHold.length) this._drainMeHold(false);
    const p = this._procs.find((x) => x.speaker === speaker);
    if (p && p.child.stdin.writable) { try { p.child.stdin.write(chunk); } catch {} }
  }

  setMicActivity() { }

  _step(name, fn, keep) {
    try { return fn(); } catch (e) {
      const error = String((e && e.message) || e).slice(0, 200);
      const seen = this._stepFailures.find((f) => f.step === name && f.error === error);
      if (seen) { seen.count++; return keep; }
      if (this._stepFailures.length < MAX_STEP_FAILURES) this._stepFailures.push({ step: name, error, count: 1 });
      console.warn(`[localMeeting] ${name} failed — kept what the step before it had: ${error}`);
      return keep;
    }
  }

  async stop() {
    if (!this._recording) return null;
    this._recording = false;
    this.endedAt = new Date();
    this._clearSilenceWatch();
    const timeline = { drains: [] };
    let lapAt = Date.now();
    const lap = (name) => { const now = Date.now(); timeline[name] = now - lapAt; lapAt = now; };
    if (this._liveDiarTimer) { clearTimeout(this._liveDiarTimer); this._liveDiarTimer = null; }
    if (this._liveDiarChild) { this._liveDiarKilledAtStop = true; try { this._liveDiarChild.kill('SIGKILL'); } catch {} this._liveDiarChild = null; }
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }

    const QUIET_MS = 25000;
    const HARD_CAP_MS = 180000;
    await Promise.all(this._procs.map((rec) => new Promise((resolve) => {
      let settled = false;
      let iv = null;
      let forced = false;
      const startedAt = Date.now();
      const finish = () => {
        if (settled) return;
        settled = true;
        if (iv) { clearInterval(iv); iv = null; }
        timeline.drains.push({ who: rec.speaker || 'mac', ms: Date.now() - startedAt, forced });
        resolve();
      };
      rec.child.once('exit', finish);
      rec.lastOutputAt = Date.now();
      try {
        if (this._engine === 'mac-native') { rec.child.stdin.write('stop\n'); }
        else { rec.child.stdin.end(); }
      } catch { finish(); }
      iv = setInterval(() => {
        const idleMs = Date.now() - rec.lastOutputAt;
        const totalMs = Date.now() - startedAt;
        if (idleMs > QUIET_MS || totalMs > HARD_CAP_MS) {
          clearInterval(iv); iv = null;
          forced = true;
          console.warn(`[localMeeting:${rec.speaker || 'mac'}] drain timeout (idle=${(idleMs / 1000) | 0}s total=${(totalMs / 1000) | 0}s) — force-stopping`);
          try { rec.child.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { rec.child.kill('SIGKILL'); } catch {} finish(); }, 2000);
        }
      }, 1000);
    })));
    lap('drainMs');

    if (this._meHoldTimer) { clearTimeout(this._meHoldTimer); this._meHoldTimer = null; }
    this._drainMeHold(true);

    let segments = this._segments.slice().sort((a, b) => a.start - b.start);


    segments = this._step('echo dedupe', () => _dedupeEcho(segments), segments);

    try { this._discoveryTick(); } catch (e) { console.warn('[localMeeting] discovery at stop failed:', e.message); }
    lap('prepMs');

    let diarStats = null;
    if (this._diarize && this._pcmPath) {
      try {
        const diar = await this._diarizeFromDump(segments);
        if (diar && Array.isArray(diar.segments)) {
          segments = diar.segments;
          diarStats = { speakers: diar.speakers, regions: diar.regions, bounds: diar.bounds || null };
          if (diar.source) Object.assign(diarStats, { source: diar.source, coveredSec: diar.coveredSec, uncovered: diar.uncovered });
          this._voiceprints = diar.voiceprints || {};
        }
      } catch (e) { console.warn('[localMeeting] diarization skipped:', e.message); }
    }
    lap('diarizationMs');

    const mic = this._step('mic founder rule', () => unfoundedMic(segments, this._founderSec), { segments, dropped: [], voicedMs: null });
    const micSec = mic.voicedMs == null ? null : (mic.voicedMs / 1000).toFixed(2);
    if (mic.dropped.length) {
      console.log(`[localMeeting] mic founded no speaker: ${micSec}s of voice is under the ${this._founderSec}s a voice needs — ${mic.dropped.length} mic line(s) dropped: ${mic.dropped.map((s) => `"${s.text.slice(0, 40)}"`).join(', ')}`);
      segments = mic.segments;
    } else if (micSec != null) {
      console.log(`[localMeeting] mic founded its speaker (${micSec}s of voice)`);
    }

    const named = this._step('screen naming', () => this._nameSpeakersFromObservations(segments), { segments, names: {}, evidence: {}, receipt: null });
    segments = named.segments;
    if (named.receipt) console.log(`[localMeeting] ${named.receipt}`);
    lap('namingMs');

    const voices = this._step('voice profiles', () => this._applyVoiceProfiles(segments, named.names), { segments, names: {}, learned: [], matched: {}, conflicts: [], profileCheck: {}, receipt: null });
    segments = voices.segments;
    if (voices.receipt) console.log(`[localMeeting] ${voices.receipt}`);
    lap('voiceProfilesMs');
    this._voiceStats = { matched: voices.matched, learned: voices.learned, conflicts: voices.conflicts, known: this._voiceProfiles ? this._voiceProfiles.size : 0 };

    this.lastVoiceprints = {};
    for (const [label, print] of Object.entries(this._voiceprints || {})) {
      const final = (voices.names && voices.names[label]) || (named.names && named.names[label]) || label;
      this.lastVoiceprints[final] = print;
    }

    const audit = this._step('transcript audit', () => auditTranscript(segments, { intervals: this._observationIntervals(), profileCheck: voices.profileCheck || {} }), { segments, summary: null, receipt: null });
    segments = audit.segments;
    if (audit.receipt) console.log(`[localMeeting] ${audit.receipt}`);
    this._auditSummary = audit.summary;

    for (const s of segments) { if (s.embedding) delete s.embedding; delete s.voicedMs; }

    const _preMerge = segments.length;
    segments = this._step('merge', () => _mergeFragments(segments), segments);
    if (segments.length !== _preMerge) console.log(`[localMeeting] merged ${_preMerge} fragments → ${segments.length} turns`);
    lap('auditMs');
    timeline.totalMs = Date.now() - this.endedAt.getTime();

    const durationMs = this.endedAt.getTime() - (this.startedAt ? this.startedAt.getTime() : this.endedAt.getTime());
    this._step('clock receipt', () => {
      const wallSec = durationMs / 1000;
      const lastEnd = (pred) => this._segments.reduce((m, s) => (pred(s) && Number.isFinite(s.end) && s.end > m ? s.end : m), 0);
      const micEnd = lastEnd((s) => s.speaker === 'Me'), farEnd = lastEnd((s) => s.speaker !== 'Me');
      const skew = (micEnd && farEnd) ? Math.abs(micEnd - farEnd) : 0;
      const mic = this._micSilence ? this._micSilence.summary() : null;
      const micLevel = mic && mic.micSec ? `, mic audio ${mic.micSec}s peaking at ${mic.micPeakDb} dBFS` : (mic && this._engine === 'mac-native' ? ', mic sent no audio' : '');
      const line = `[localMeeting] clocks at stop — wall ${wallSec.toFixed(1)}s, mic reached ${micEnd.toFixed(1)}s, far end reached ${farEnd.toFixed(1)}s${micLevel}`;
      if (skew > Math.max(5, 0.05 * wallSec)) console.warn(`${line} — the channels DISAGREE by ${skew.toFixed(1)}s; time-based rules (echo gate, dedup) were working off misaligned clocks`);
      else console.log(line);
    }, null);
    console.log(`[localMeeting] stopped — engine=${this._engine}, ${segments.length} segments, ${(durationMs / 60000).toFixed(1)} min, cost: $0 (on-device)`);
    return {
      segments,
      startedAt: this.startedAt.toISOString(),
      endedAt: this.endedAt.toISOString(),
      durationSeconds: Math.round(durationMs / 1000),
      appContext: this.appContext,
      deepgramMinutes: 0,
      stats: {
        engine: this._engine, segments: segments.length, diarization: diarStats,
        speakerNames: named.names,
        observations: (this._observations && this._observations.size) ? { samples: this._observations.size, anchor: this._anchorName() } : null,
        speakerDiscovery: this._discovery ? { found: this._discovery.result || null, unavailable: this._discovery.unavailable || null, ticks: this._discovery.size, classes: this._discovery.tokenCount } : null,
        voiceProfiles: this._voiceStats,
        audit: this._auditSummary || null,
        mic: this._micSilence ? this._micSilence.summary() : null,
        timeline,
        diarizationRuns: this._diarizeRunsSummary(),
        clock: this._clockInfo(),
        stepFailures: this._stepFailures.length ? this._stepFailures.map((f) => ({ ...f })) : null,
      },
    };
  }

  _segSecFromWall(wallMs) {
    if (!Number.isFinite(wallMs)) return null;
    if (this._engine === 'mac-native') {
      return Number.isFinite(this._helperEpochWallMs) ? (wallMs - this._helperEpochWallMs) / 1000 : null;
    }
    const hist = this._farClocks || [];
    let c = this._farClock;
    for (let i = hist.length - 1; i >= 0; i--) { if (hist[i].wallMs <= wallMs) { c = hist[i]; break; } if (i === 0) c = hist[0]; }
    return c ? c.segSec + (wallMs - c.wallMs) / 1000 : null;
  }

  _anchorName() {
    if (this._engine === 'mac-native') return Number.isFinite(this._helperEpochWallMs) ? 'helper-epoch' : 'none(tMs)';
    return this._farClock ? 'far-pcm' : 'none(tMs)';
  }

  _observationIntervals() {
    if (!this._observations) return [];
    return observationIntervals(this._observations, (wallMs) => this._segSecFromWall(wallMs));
  }

  _nameSpeakersFromObservations(segments) {
    if (!this._observations) return { segments, names: {}, evidence: {}, receipt: null };
    return nameFromObservations(segments, this._observations, { intervals: this._observationIntervals(), anchor: this._anchorName() });
  }

  async _diarizeFromDump(segments) {
    const pcmPath = this._pcmPath;
    this._pcmPath = null;
    if (this._pcmWriteStream) {
      try { await new Promise((r) => this._pcmWriteStream.end(r)); } catch {}
      this._pcmWriteStream = null;
    }
    if (!pcmPath) return null;
    try {
      const far = segments.filter((s) => s.speaker === 'others');
      if (!far.length) return null;
      const t0 = Date.now();
      let regions = null;
      const models = fs.existsSync(pcmPath) ? await ensureDiarizationModels() : null;
      const chunks = this._chunked && !this._chunked.disabled && this._chunked.pcmPath === pcmPath ? this._chunked : null;
      if (models && chunks) {
        const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final', this._chunkRequest(true), { qos: 'normal' });
        if (raw && raw.length) regions = this._boundRegions(raw);
      } else if (models) {
        const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final');
        if (raw && raw.length) regions = this._boundRegions(raw);
      }
      const live = regions ? null : this._liveAnswer;
      if (live) {
        this._lastCentroids = live.centroids;
        regions = this._boundRegions(live.raw);
      }
      if (!regions || !regions.length) { console.warn('[localMeeting] diarization produced no regions — keeping "others"'); return null; }
      const off = Number.isFinite(this._pcmStartOffset) ? this._pcmStartOffset : 0;
      const others = live ? far.filter((s) => Number.isFinite(s.end) && s.end - off <= live.coveredSec + COVER_SLACK_SEC) : far;
      if (!others.length) { console.warn(`[localMeeting] diarization: the final pass returned nothing and no far-end line ended inside the last live pass's ${(live.coveredSec / 60).toFixed(1)} min — keeping "others"`); return null; }
      const { segments: farSegs, speakers, rank } = resegmentBySpeaker(others, regions, off);
      const voiceprints = this._voiceprintsFor(regions, rank);
      const used = new Set(others);
      const kept = segments.filter((s) => !used.has(s));
      const rebuilt = kept.concat(farSegs).sort((a, b) => (a.start || 0) - (b.start || 0));
      const from = live ? ` — the final pass returned nothing, so from the last live pass, which read the first ${(live.coveredSec / 60).toFixed(1)} min; ${far.length - others.length} far-end line(s) after that stay "others"` : '';
      console.log(`[localMeeting] diarization → ${speakers} far-end speaker(s) from ${regions.length} regions, ${others.length}→${farSegs.length} far-end segments in ${Date.now() - t0}ms${from}`);
      return {
        segments: rebuilt, speakers, regions: regions.length, bounds: this._lastBounds || null, voiceprints,
        ...(live ? { source: 'live', coveredSec: +live.coveredSec.toFixed(1), uncovered: far.length - others.length } : {}),
      };
    } finally {
      let kept = false;
      if (this._retainFarEndAudio) { try { kept = this._retainFarEndAudio(pcmPath) === true; } catch { kept = false; } }
      if (kept) console.log(`[localMeeting] far-end audio kept for troubleshooting`);
      else { try { fs.unlinkSync(pcmPath); } catch {} }
      if (this._chunked && this._chunked.storePath) { try { fs.unlinkSync(this._chunked.storePath); } catch { } }
    }
  }

  async _runDiarizeSidecar(pcmPath, models, onSpawn, kind = 'final', extra = null, { qos = null } = {}) {
    const script = _diarizeScriptPath();
    if (!script) return null;
    const nodeBin = process.env.QM_NODE_BIN || (_isPackagedApp() ? process.execPath : 'node');
    const threshold = parseFloat(process.env.QM_DIARIZE_THRESHOLD || '0.7');
    let audioSec = 0;
    try { audioSec = fs.statSync(pcmPath).size / ((this._pcmRate || 16000) * 2); } catch {}
    if (extra && extra.mode === 'chunk') audioSec = _chunkAudioSec(extra, audioSec);
    const timeoutMs = Math.max(180000, Math.round(audioSec * 600) + 60000);
    this._lastChunk = null;
    const t0 = Date.now();
    let timedOut = false, exit = null;
    let ranAs = qos;
    const out = await new Promise((resolve) => {
      const opts = { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
      const bgBin = qos === 'background' && _hasTaskpolicy() ? _resolveBin(nodeBin) : null;
      if (qos === 'background' && !bgBin) ranAs = 'low';
      const child = bgBin ? spawn(TASKPOLICY, ['-b', bgBin, script], opts) : spawn(nodeBin, [script], opts);
      if (qos !== 'normal') _deprioritize(child);
      this._sidecars.set(child, kind);
      if (typeof onSpawn === 'function') { try { onSpawn(child); } catch {} }
      let buf = '', done = false, answered = false, scanned = 0, grace = null;
      const finish = (value) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(grace); this._sidecars.delete(child); resolve(value); };
      const timer = setTimeout(() => { if (!done && !answered) { timedOut = true; console.warn(`[localMeeting] diarizer timed out after ${Math.round(timeoutMs / 1000)}s (${Math.round(audioSec)}s of audio)`); try { child.kill('SIGKILL'); } catch {} } }, timeoutMs);
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let nl;
        while (!answered && (nl = buf.indexOf('\n', scanned)) >= 0) {
          const line = buf.slice(scanned, nl);
          scanned = nl + 1;
          try { if (JSON.parse(line).type === 'regions') answered = true; } catch { }
        }
        if (answered && !grace) {
          clearTimeout(timer);
          grace = setTimeout(() => {
            if (done) return;
            console.warn(`[localMeeting] diarizer ${kind} pass answered but had not exited ${SIDECAR_EXIT_GRACE_MS / 1000}s later — stopped it, its answer kept`);
            try { child.kill('SIGKILL'); } catch { }
          }, SIDECAR_EXIT_GRACE_MS);
        }
      });
      child.stderr.on('data', (d) => console.error(`[diarize-audio] ${d.toString().trim()}`));
      child.on('error', (e) => { exit = 'spawn-error'; console.warn('[localMeeting] diarizer spawn failed:', e.message); finish(''); });
      child.on('close', (code, signal) => { if (exit == null) exit = signal || code; finish(buf); });
      try {
        child.stdin.end(JSON.stringify({
          pcmPath, sampleRate: this._pcmRate || 16000,
          segModel: models.segModel, embModel: models.embModel, threshold, budgetMs: timeoutMs,
          ...(extra && typeof extra === 'object' ? extra : {}),
        }));
      } catch { }
    });
    let regions = null, usage = null, stats = null;
    for (const line of String(out).split('\n')) {
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'regions') {
        regions = msg.regions || [];
        usage = msg.usage || null;
        stats = msg.stats || null;
        this._lastCentroids = Array.isArray(msg.centroids) ? msg.centroids : null;
        this._lastChunk = msg.chunk && typeof msg.chunk === 'object' ? msg.chunk : null;
        if (Number.isFinite(Number(msg.founderSec))) this._founderSec = Number(msg.founderSec);
      } else if (msg.type === 'error') console.warn(`[localMeeting] diarizer: ${msg.error}`);
    }
    const killed = timedOut ? 'timeout' : (kind !== 'final' && this._liveDiarKilledAtStop ? 'stop' : null);
    this._recordDiarizeRun({ kind, audioSec, ms: Date.now() - t0, exit, killed, regions, usage, stats, qos: ranAs });
    return regions;
  }

  _recordDiarizeRun({ kind, audioSec, ms, exit, killed, regions, usage, stats, qos = null }) {
    const run = {
      kind, audioMin: +((audioSec || 0) / 60).toFixed(1), ms, exit: exit == null ? null : exit, killed: killed || null,
      ...(qos ? { qos } : {}),
      regions: Array.isArray(regions) ? regions.length : null,
      cpuMs: usage && Number.isFinite(usage.cpuMs) ? usage.cpuMs : null,
      maxRssMB: usage && Number.isFinite(usage.maxRssMB) ? usage.maxRssMB : null,
      ...(stats && typeof stats === 'object' ? { stats } : {}),
    };
    if (this._diarRuns.length < MAX_DIAR_RUNS) this._diarRuns.push(run);
    console.log(`[localMeeting] diarizer ${kind} pass: ${run.audioMin} min of audio in ${(ms / 1000).toFixed(1)}s`
      + (run.cpuMs != null ? `, cpu ${(run.cpuMs / 1000).toFixed(1)}s` : '')
      + (run.maxRssMB != null ? `, peak ${run.maxRssMB} MB` : '')
      + (stats && stats.peakMB && typeof stats.peakMB === 'object' ? ` (by step: ${Object.entries(stats.peakMB).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => `${k} ${v}`).join(', ')})` : '')
      + (run.regions != null ? `, ${run.regions} regions` : ', no regions')
      + (qos === 'background' ? ' (efficiency cores)' : qos === 'normal' ? ' (full speed)' : qos === 'low' ? ' (below normal priority)' : '')
      + (killed ? ` — killed (${killed})` : ''));
    return run;
  }

  _diarizeRunsSummary() {
    const runs = this._diarRuns;
    const live = runs.filter((r) => r.kind === 'live' || r.kind === 'chunk');
    const max = (xs) => { const v = xs.filter(Number.isFinite); return v.length ? Math.max(...v) : null; };
    return {
      live: {
        passes: live.length,
        cpuMs: live.reduce((n, r) => n + (r.cpuMs || 0), 0),
        longestMs: max(live.map((r) => r.ms)),
        maxRssMB: max(live.map((r) => r.maxRssMB)),
        timedOut: live.filter((r) => r.killed === 'timeout').length,
        killedAtStop: live.some((r) => r.killed === 'stop'),
      },
      final: runs.filter((r) => r.kind === 'final').pop() || null,
    };
  }

  childPids() {
    const out = [];
    for (const rec of this._procs || []) if (rec && rec.child && rec.child.pid) out.push({ role: rec.speaker ? `transcriber:${rec.speaker}` : 'transcriber', pid: rec.child.pid });
    for (const [child, kind] of this._sidecars) if (child && child.pid) out.push({ role: `diarizer:${kind}`, pid: child.pid });
    return out;
  }

  _clockInfo() {
    return {
      engine: this._engine || null,
      startedAtMs: this.startedAt ? this.startedAt.getTime() : null,
      helperEpochWallMs: Number.isFinite(this._helperEpochWallMs) ? this._helperEpochWallMs : null,
      pcmStartOffset: Number.isFinite(this._pcmStartOffset) ? this._pcmStartOffset : null,
      pcmRate: this._pcmRate || 16000,
    };
  }

  replayClock() {
    const far = Array.isArray(this._farClocks) ? this._farClocks : [];
    return { ...this._clockInfo(), farClocks: far.slice(0, MAX_FAR_CLOCKS).map((c) => [c.wallMs, +Number(c.segSec).toFixed(3)]) };
  }

  static async replay({ segments, pcmPath, observations = null, clock = {}, voiceProfiles = null, chunked = false } = {}) {
    const m = new LocalMeetingStream();
    m.startedAt = new Date(Number.isFinite(clock.startedAtMs) ? clock.startedAtMs : Date.now());
    m._recording = true;
    m._procs = [];
    m._segments = (Array.isArray(segments) ? segments : []).map((s) => ({ ...s }));
    m._diarize = true;
    m._pcmPath = pcmPath;
    m._pcmRate = Number(clock.pcmRate) || 16000;
    m._engine = clock.engine === 'whisper' ? 'whisper' : 'mac-native';
    m._helperEpochWallMs = Number.isFinite(clock.helperEpochWallMs) ? clock.helperEpochWallMs : null;
    m._pcmStartOffset = Number.isFinite(clock.pcmStartOffset) ? clock.pcmStartOffset : 0;
    m._farClocks = (Array.isArray(clock.farClocks) ? clock.farClocks : []).map(([wallMs, segSec]) => ({ wallMs, segSec }));
    m._farClock = m._farClocks.length ? m._farClocks[m._farClocks.length - 1] : null;
    m._observations = observations;
    m._voiceProfiles = voiceProfiles;
    m._chunkedOn = !!chunked;
    if (chunked) {
      m._chunked = m._newChunkState();
      while ((await m._chunkStep()) || (m._chunked.failures > 0 && !m._chunked.disabled)) { }
    }
    return m.stop();
  }

  _discoveryTick() {
    const d = this._discovery;
    if (!d || d.result) return;
    const voiced = voicedFromSegments(() => this._segments, (w) => this._segSecFromWall(w));
    const res = d.evaluate({ voiced });
    if (res) {
      d.found(res);
      let relabelled = 0;
      if (this._observations && typeof this._observations.relabelSpeaking === 'function') {
        relabelled = this._observations.relabelSpeaking((s) => d.speakingAt(s.tMs, res.token));
      }
      console.log(`[localMeeting] ${describeDiscovery(d)}; ${relabelled} earlier tick(s) relabelled`);
      return;
    }
    if (this._discoverySaidNotFound || !this.startedAt) return;
    const elapsed = (Date.now() - this.startedAt.getTime()) / 1000;
    const farSec = this._segments.reduce((n, s) => (s.speaker !== 'Me' && Number.isFinite(s.start) && Number.isFinite(s.end) ? n + (s.end - s.start) : n), 0);
    const samples = this._observations ? this._observations.size : 0;
    const anySpeaking = this._observations ? this._observations.hasSpeakingEvidence() : false;
    if (elapsed >= DISCOVERY_HEALTH_SEC && farSec >= 20 && samples >= 30 && !anySpeaking) {
      this._discoverySaidNotFound = true;
      d.markUnavailable(describeDiscovery(d));
      console.warn(`[localMeeting] the meeting window shows nobody speaking while the far end has ${Math.round(farSec)}s of voice — names cannot be attributed from the screen yet: ${describeDiscovery(d)}`);
    }
  }

  _boundRegions(regions, { live = false } = {}) {
    if (Array.isArray(regions)) regions = regions.map((r) => (r && r.src == null ? { ...r, src: r.speaker } : r));
    if (!Array.isArray(regions) || regions.length < 2) return regions;
    let repaired = regions, repair = null;
    if (this._observations && this._observations.size > 0) {
      const off = Number.isFinite(this._pcmStartOffset) ? this._pcmStartOffset : 0;
      const rep = this._step(live ? 'live screen repair' : 'screen repair', () => {
        const ivs = this._observationIntervals().map((iv) => ({ ...iv, startSec: iv.startSec - off, endSec: iv.endSec - off }));
        return repairByScreen(regions, ivs);
      }, null);
      if (rep) {
        repaired = rep.regions; repair = rep;
        if (rep.receipt) {
          if (!live) console.log(`[localMeeting] ${rep.receipt}`);
          else if (rep.receipt !== this._liveRepairSig) { this._liveRepairSig = rep.receipt; console.log(`[localMeeting] live ${rep.receipt}`); }
        }
      }
    }
    regions = repaired;
    let roster = null;
    const out = this._step(live ? 'live speaker bounds' : 'speaker bounds', () => {
      roster = this._observations ? rosterFromParticipants(this._observations.participants()) : null;
      return boundSpeakers(regions, { centroids: repair && (repair.splits.length || repair.merges.length) ? null : this._lastCentroids, maxSpeakers: roster });
    }, null);
    if (!out) return regions;
    this._lastBounds = { before: new Set(regions.map((r) => r.speaker)).size, after: out.speakers, roster, merges: out.merges.length, overRoster: out.overRoster, repair: repair ? { splits: repair.splits.length, merges: repair.merges.length } : null };
    if (out.receipt) {
      if (!live) console.log(`[localMeeting] ${out.receipt}`);
      else if (out.receipt !== this._liveBoundsSig) { this._liveBoundsSig = out.receipt; console.log(`[localMeeting] live ${out.receipt}`); }
    }
    return out.regions;
  }

  /** One voiceprint per final label: the duration-weighted mean of the
   *  sidecar centroids of the diarizer clusters that ended up under it
   *  (`src` on each region → this._lastCentroids; `rank` → "Speaker N").
   *  { "Speaker N": { centroid, seconds } }. */
  _voiceprintsFor(regions, rank) {
    const cents = this._lastCentroids;
    const out = {};
    if (!Array.isArray(cents) || !cents.length || !rank || !Array.isArray(regions)) return out;
    const acc = new Map();
    for (const r of regions) {
      if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue;
      const N = rank.get(r.speaker);
      if (N == null) continue;
      const src = Number.isFinite(Number(r.src)) ? Number(r.src) : r.speaker;
      const c = cents[src];
      if (!Array.isArray(c) || !c.length) continue;
      const w = r.end - r.start;
      let a = acc.get(N);
      if (!a) { a = { sum: new Array(c.length).fill(0), w: 0 }; acc.set(N, a); }
      for (let i = 0; i < c.length; i++) a.sum[i] += c[i] * w;
      a.w += w;
    }
    for (const [N, a] of acc) if (a.w > 0) out[`Speaker ${N}`] = { centroid: a.sum.map((x) => x / a.w), seconds: +a.w.toFixed(1) };
    return out;
  }

  _voiceNamesFor(prints, screenNames) {
    const vp = this._voiceProfiles;
    const names = {};
    if (!vp || !prints) return names;
    const roster = this._observations ? this._observations.participants().filter((p) => p && p.self !== true).map((p) => p.name) : [];
    for (const [label, print] of Object.entries(prints)) {
      if (screenNames && screenNames[label]) continue;
      const m = vp.match(print.centroid, { roster });
      if (m && m.name) names[label] = m.name;
    }
    return names;
  }

  _applyVoiceProfiles(segments, screenNames) {
    const vp = this._voiceProfiles, prints = this._voiceprints || {};
    const out = { segments, names: {}, learned: [], matched: {}, conflicts: [], profileCheck: {}, receipt: null };
    if (!vp || !Object.keys(prints).length) return out;
    const roster = this._observations ? this._observations.participants().filter((p) => p && p.self !== true).map((p) => p.name) : [];
    const profiles = vp.profiles();
    const parts = [];
    for (const [label, print] of Object.entries(prints)) {
      const screen = screenNames && screenNames[label];
      const m = vp.match(print.centroid, { roster });
      if (screen) {
        const own = profiles.find((p) => _vm.keyOf(p.name) === _vm.keyOf(screen));
        const ownDist = own ? +_vm.cosDist(_vm.l2(print.centroid), own.centroid).toFixed(3) : null;
        if (own) out.profileCheck[screen] = { distance: ownDist, n: own.n };
        if (m && m.name && _vm.keyOf(m.name) !== _vm.keyOf(screen)) {
          out.conflicts.push({ label, screen, profile: m.name, distance: m.distance });
          parts.push(`${label}: screen says "${screen}", voice says "${m.name}" (d ${m.distance}) — not learned`);
          continue;
        }
        if (own && own.n >= PROFILE_TRUST_N && ownDist > PROFILE_FAR) {
          out.conflicts.push({ label, screen, profile: screen, distance: ownDist });
          parts.push(`${label}→"${screen}" is ${ownDist} from ${screen}'s own profile (n ${own.n}) — not learned`);
          continue;
        }
        if (vp.learn(screen, print.centroid, print.seconds)) { out.learned.push(screen); parts.push(`${label}→"${screen}" learned (${print.seconds}s)`); }
        continue;
      }
      if (m && m.name) {
        out.names[label] = m.name;
        out.matched[label] = { name: m.name, distance: m.distance, narrowed: !!m.narrowed };
        parts.push(`${label}→"${m.name}" by voice (d ${m.distance}${m.narrowed ? ', roster' : ''})`);
      } else if (m && m.why) parts.push(`${label} unnamed by voice (${m.why})`);
    }
    try { vp.save(); } catch { }
    if (Object.keys(out.names).length) out.segments = _obs.applySpeakerNames(segments, out.names);
    if (parts.length) out.receipt = `voice profiles: ${parts.join('; ')}`;
    return out;
  }

  /** The LIVE relabel payload: the SAME word-level re-segmentation the stop
   *  pass uses (resegmentBySpeaker — one pipeline, two callers), grouped back
   *  by source segment so the renderer can find each line on screen by its
   *  start key. Region times are file-relative; segment times are offset from
   *  the file by _pcmStartOffset (0 for whisper, the dump start for mac-native).
   *  Speaker 1 is "Me", so the far end starts at Speaker 2.
   *    labels — { startKey: "Speaker N" } for a line that is one speaker;
   *    splits — { startKey: [{speaker, text, start, end}, …] } for a whisper
   *             window that spans a speaker change, so the live view shows the
   *             same N lines the saved transcript will.
   *  Nothing is mutated: the stored segments stay "others" until stop. */
  _labelFromRegions(others, regions) {
    const off = Number.isFinite(this._pcmStartOffset) ? this._pcmStartOffset : 0;
    const { bySource, speakers, rank } = resegmentBySpeaker(others, regions, off);
    const labels = {}, splits = {};
    for (const [seg, pieces] of bySource) {
      if (!pieces.length) continue;
      if (pieces.length === 1) labels[String(seg.start)] = pieces[0].speaker;
      else splits[String(seg.start)] = pieces.map((p) => ({ speaker: p.speaker, text: p.text, start: p.start, end: p.end }));
    }
    let names = {};
    if (this._observations && this._observations.size > 0) {
      const all = [];
      for (const list of bySource.values()) all.push(...list);
      names = withSoleRemoteName(all, nameSpeakers(all, this._observationIntervals()).names, this._observations).names;
    }
    if (this._voiceProfiles) Object.assign(names, this._voiceNamesFor(this._voiceprintsFor(regions, rank), names));
    if (Object.keys(names).length) {
      for (const k of Object.keys(labels)) labels[k] = names[labels[k]] || labels[k];
      for (const k of Object.keys(splits)) splits[k] = splits[k].map((p) => ({ ...p, speaker: names[p.speaker] || p.speaker }));
      const sig = JSON.stringify(names);
      if (sig !== this._liveNamesSig) {
        this._liveNamesSig = sig;
        if (Object.keys(names).length) console.log(`[localMeeting] live speaker names: ${Object.entries(names).map(([l, n]) => `${l}→"${n}"`).join(', ')}`);
      }
    }
    return { labels, splits, speakers, names };
  }

  _startLiveDiarization() {
    if (!this._diarize) return;
    if (this._chunkedOn) { this._chunked = this._newChunkState(); this._scheduleLiveDiar(CHUNK_POLL_MS); return; }
    if (!this._onRelabel) return;
    this._liveDiarBase = Math.max(4000, parseInt(process.env.QM_DIARIZE_LIVE_MS || '', 10) || 12000);
    this._liveDiarBackoff = Math.max(1, parseFloat(process.env.QM_DIARIZE_LIVE_BACKOFF || '') || 4);
    this._scheduleLiveDiar(this._liveDiarBase);
  }

  _scheduleLiveDiar(delayMs) {
    if (!this._recording) return;
    this._liveDiarTimer = setTimeout(() => { this._liveDiarTick().catch(() => {}); }, delayMs);
    if (this._liveDiarTimer.unref) this._liveDiarTimer.unref();
  }

  async _liveDiarTick() {
    if (this._chunked) return this._chunkTick();
    if (!this._recording || !this._pcmPath || !this._onRelabel) return;
    const t0 = Date.now();
    this._liveDiarBusy = true;
    try {
      const others = this._segments.filter((s) => s.speaker === 'others' && Number.isFinite(s.start) && Number.isFinite(s.end));
      if (others.length < 2) return;
      if (!fs.existsSync(this._pcmPath)) return;
      if (!this._diarModels) this._diarModels = await ensureDiarizationModels();
      if (!this._diarModels || !this._recording) return;
      let coveredSec = 0;
      try { coveredSec = fs.statSync(this._pcmPath).size / ((this._pcmRate || 16000) * 2); } catch { }
      const raw = await this._runDiarizeSidecar(this._pcmPath, this._diarModels, (c) => { this._liveDiarChild = c; }, 'live');
      if (!raw || !raw.length || !this._recording) return;
      if (coveredSec > 0) this._liveAnswer = { raw: raw.map((r) => ({ ...r })), coveredSec, centroids: this._lastCentroids };
      const regions = this._boundRegions(raw, { live: true });
      const { labels, splits, speakers } = this._labelFromRegions(others, regions);
      if (Object.keys(labels).length || Object.keys(splits).length) { try { this._onRelabel({ labels, splits, speakers }); } catch {} }
    } finally {
      this._liveDiarChild = null;
      this._liveDiarBusy = false;
      this._scheduleLiveDiar(Math.max(this._liveDiarBase || 12000, (Date.now() - t0) * (this._liveDiarBackoff || 4)));
    }
  }

  _newChunkState() {
    return { pcmPath: this._pcmPath, storePath: this._pcmPath ? `${this._pcmPath}.units` : null, frontier: 0, pending: null, failures: 0, disabled: false };
  }

  _chunkRequest(final, qos = 'normal') {
    return _chunkRequestFor(this._chunked, { final, qos });
  }

  async _chunkTick() {
    if (!this._recording || this._liveDiarBusy) return;
    this._liveDiarBusy = true;
    try { await this._chunkStep(); } catch (e) { console.warn('[localMeeting] chunk failed:', e.message); }
    finally {
      this._liveDiarChild = null;
      this._liveDiarBusy = false;
      this._scheduleLiveDiar(CHUNK_POLL_MS);
    }
  }

  async _chunkStep() {
    const c = this._chunked;
    if (!c || c.disabled || !this._pcmPath) return false;
    if (c.pcmPath !== this._pcmPath) {
      if (c.storePath) { try { fs.unlinkSync(c.storePath); } catch { } }
      Object.assign(c, this._newChunkState());
    }
    let fileSec = 0;
    try { fileSec = fs.statSync(this._pcmPath).size / ((this._pcmRate || 16000) * 2); } catch { return false; }
    if (fileSec < c.frontier + CHUNK_SEC + CHUNK_OVERLAP_SEC) return false;
    if (!this._diarModels) this._diarModels = await ensureDiarizationModels();
    if (!this._diarModels || !this._recording) return false;
    const qos = fileSec - c.frontier > CHUNK_BEHIND_SEC + CHUNK_OVERLAP_SEC ? 'normal' : 'background';
    const raw = await this._runDiarizeSidecar(this._pcmPath, this._diarModels, (ch) => { this._liveDiarChild = ch; }, 'chunk', this._chunkRequest(false, qos), { qos });
    const done = this._lastChunk;
    if (!this._recording) return false;
    if (!done) {
      if (++c.failures >= CHUNK_MAX_FAILURES) { c.disabled = true; console.warn(`[localMeeting] chunks stopped: the stretch from ${c.frontier.toFixed(0)}s failed ${c.failures} times — End reads the meeting whole`); }
      return false;
    }
    c.failures = 0;
    c.frontier = done.ownTo;
    c.pending = done.pending || null;
    if (!Array.isArray(raw) || !raw.length) return true;
    this._liveAnswer = { raw: raw.map((r) => ({ ...r })), coveredSec: done.coveredSec, centroids: this._lastCentroids };
    const others = this._segments.filter((s) => s.speaker === 'others' && Number.isFinite(s.start) && Number.isFinite(s.end));
    if (others.length >= 2 && this._onRelabel) {
      const regions = this._boundRegions(raw, { live: true });
      const { labels, splits, speakers } = this._labelFromRegions(others, regions);
      if (Object.keys(labels).length || Object.keys(splits).length) { try { this._onRelabel({ labels, splits, speakers }); } catch { } }
    }
    return true;
  }

  getStats() {
    return {
      recording: this._recording,
      engine: this._engine,
      segments: this._segments.length,
      durationMs: this.startedAt ? Date.now() - this.startedAt.getTime() : 0,
      appContext: this.appContext,
    };
  }
}

function requestSpeechAuth() {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  const bin = _macTranscriberPath();
  if (!bin || !fs.existsSync(bin)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const child = spawn(bin, ['--request-auth'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(false); }, 120000);
    child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

module.exports = {
  LocalMeetingStream, localEngine, ensureWhisperModel, localSetupStatus, prepareLocal, macTranscriberPath: _macTranscriberPath, requestSpeechAuth,
  chunkConfig: { CHUNK_SEC, CHUNK_OVERLAP_SEC, CHUNK_POLL_MS, TASKPOLICY, chunkAudioSec: _chunkAudioSec, chunkRequest: _chunkRequestFor, endThreads: _endThreads },
};
