'use strict';

// localMeetingStream.js — the "Local" meeting transcription backend (M3).
//
// A drop-in replacement for MeetingRecorder (meetingStream.js) that transcribes
// ON-DEVICE instead of streaming to Deepgram. Same interface, same result shape
// → ipc/meeting.js doesn't care which one it's using; everything downstream
// (save, summarize, memory, UI) is identical. deepgramMinutes = 0 (local is free).
//
// Two engines, chosen by platform (see docs/LOCAL-STT.md):
//   • mac-native — the Swift SpeechAnalyzer helper (macOS 26+). It SELF-CAPTURES
//     mic + system audio, so sendMicAudio/sendSystemAudio are no-ops here.
//   • whisper    — the cross-platform whisper.cpp Node helper (Windows / older
//     macOS / Linux). One process per channel; we PIPE PCM to their stdin, so the
//     renderer must send raw 16 kHz mono s16le PCM in Local mode (follow-up).
//
// Both helpers emit the same newline-delimited JSON:
//   {"type":"segment","speaker":"Me"|"others","text":"…","final":…,"start":..,"end":..}

const { spawn } = require('child_process');
const https = require('https');
const path = require('path');
const fs = require('fs');
const os = require('os');
const DISCOVERY_TICK_MS = 20000;    // how often the speaking indicator is judged
const DISCOVERY_HEALTH_SEC = 90;    // after this long with voice and no lit tile, say so
const MAX_DIAR_RUNS = 100;          // diarizer passes kept per meeting for the diagnostics
const MAX_FAR_CLOCKS = 20000;       // wall→audio anchors kept for a replay (one a second: five and a half hours)
const MAX_STEP_FAILURES = 20;       // distinct step failures kept for the result's stats (_step)
const COVER_SLACK_SEC = 0.5;        // a line ending this far past a live pass's audio still counts as inside it
// Chunked diarization (docs/adr/0026; on by default, QM_DIARIZE_CHUNKED=0 turns it off): the meeting is
// read once, a stretch at a time, as it arrives, instead of whole on every live pass and once more after End.
const CHUNK_SEC = 90;               // the stretch each chunk owns: End has at most this much left to read
const CHUNK_OVERLAP_SEC = 10;       // read either side of it, so the boundary model has context at both edges
const CHUNK_POLL_MS = 5000;         // how often the recorder looks for a whole new chunk of audio
const CHUNK_MAX_FAILURES = 3;       // a stretch failing this often in a row stops the chunks; End reads the rest whole
const CHUNK_BEHIND_SEC = 2 * CHUNK_SEC;   // more new audio than this waiting: the chunks are behind, and catch up at full speed
const TASKPOLICY = '/usr/sbin/taskpolicy';  // macOS: runs a program at background QoS (-b)
const SIDECAR_EXIT_GRACE_MS = 3000;  // a diarizer pass that has answered gets this long to exit before it is killed
// Threads per chunk, for the boundary model and the voiceprints. While the meeting runs: one each
// (a second thread costs more CPU than it saves time, for the same labels), and two voiceprint
// threads when the chunks are catching up. At End the meeting is over and the user is waiting:
// half the cores, two to four, for both (_endThreads; a third off End, the same labels).
const CHUNK_THREADS = { background: { boundary: 1, embed: 1 }, normal: { boundary: 1, embed: 2 } };
const { resegmentBySpeaker, unfoundedMic } = require('./diarize');
const { boundSpeakers, rosterFromParticipants } = require('./speakerBounds');
const { repairByScreen } = require('./speakerFusion');
const _obs = require('./speakerObservations');   // applySpeakerNames, for the voice-profile names
const _vm = require('./voiceMatch');
const { auditTranscript, PROFILE_FAR, PROFILE_MIN_N: PROFILE_TRUST_N } = require('./transcriptAudit');   // one rule for "far from its own profile"
const { voicedFromSegments, describe: describeDiscovery } = require('./speakerDiscovery');
// Real names for the far-end labels, from what the meeting app showed while we
// recorded (ADR 0012): the vote is speakerObservations.js, the one stop-time
// application both recorders share is speakerNaming.js.
const { nameSpeakers } = require('./speakerObservations');
const { nameFromObservations, observationIntervals, withSoleRemoteName } = require('./speakerNaming');
const { EchoGate } = require('./echoGate');
// The second witness: a far-end line saying the same words, seconds away.
const { findTwin, normText: _normText, textSim: _textSim, TWIN_R_FLOOR } = require('./echoTwin');
const { MicSilence } = require('./micSilence');
const { MeetingLevels } = require('./meetingLevels');

// How long a mic segment may wait for the far-end audio of its own span before
// it is settled with whatever the gate can say (see _gateMe). The far end lands
// a little after the mic — different capture clocks, ~0.5–1 s in practice —
// so this is a bound on the live view's extra latency, not a decision.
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
/** The app's UI locale as a BCP-47 tag, for the Apple recogniser. Electron may
 *  not be present (tests, the CLI harness), so this is best-effort — the helper
 *  falls back to the system locale and then to en-US. */
function _appLocale() {
  if (process.env.QM_MEETING_LOCALE) return process.env.QM_MEETING_LOCALE;
  try { return require('electron').app.getLocale() || null; } catch { return null; }
}

/** The sherpa-onnx diarization sidecar (segmentation + embedding + clustering).
 *  Lives beside transcribe.js because it shares its node_modules — sherpa-onnx-
 *  node is a native addon built for the system Node ABI, not Electron's. */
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
// ── Model resolution: bundled-first, download-on-first-use fallback ──────────
// Shipped Windows builds BUNDLE the base.en model (scripts/stage-whisper-helper.js
// → resources/whisper-models), so first use is instant and offline. When it's not
// bundled (dev checkouts, older/Intel Macs that fall back to whisper), we download
// it once into userData and cache it forever. QM_WHISPER_MODEL points at an
// explicit file (skips both); QM_WHISPER_MODEL_NAME picks which ggml model to use
// (default base.en). macOS 26+ uses the native SpeechAnalyzer helper and needs no
// model at all — see localEngine()/_macTranscriberPath().
const WHISPER_MODEL_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

function _whisperModelName() {
  // Explicit override always wins (e.g. QM_WHISPER_MODEL_NAME=ggml-tiny.en.bin).
  if (process.env.QM_WHISPER_MODEL_NAME) return process.env.QM_WHISPER_MODEL_NAME;
  // base.en (74M) is the default: markedly more accurate than tiny.en (39M) on the
  // hard parts of a meeting — proper nouns, technical jargon, and the compressed/
  // noisy far-end audio over Zoom — which is exactly what the notes depend on. It's
  // ~2× the compute, but once the transcriber was tuned for live use (greedy decode,
  // no fallback, no_context, truncated audio_ctx — see transcribe.js) each window
  // runs in a few seconds, well inside the ~12 s window even with both channels hot.
  // Weaker machines that fall behind can drop to ggml-tiny.en.bin via the override;
  // small.en (244M) is a further step up but generally too heavy for live 2-channel.
  const name = 'ggml-base.en.bin';
  const cores = (os.cpus() || []).length || 4;
  console.log(`[localMeeting] whisper model: ${name} (cores=${cores})`);
  return name;
}

function _modelDir() {
  // QM_MODEL_DIR: models already on disk somewhere else. scripts/eval-speakers.js
  // points a replay at the app's own downloaded models with it.
  if (process.env.QM_MODEL_DIR) return process.env.QM_MODEL_DIR;
  // userData is per-user and survives updates; fall back to a temp dir if Electron
  // isn't available (e.g. running the lib under plain node in a test).
  try {
    const { app } = require('electron');
    if (app && app.getPath) return path.join(app.getPath('userData'), 'whisper-models');
  } catch {}
  return path.join(os.tmpdir(), 'quickmind-whisper-models');
}

// Where the INSTALLER drops the pre-provisioned models (read-only in a packaged
// app). When present, the app is "primed and ready" with zero download — see the
// staging script + electron-builder extraResources. Null in a dev checkout.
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

/** Download a URL to a file, following redirects, reporting % progress. */
function _download(url, dest, onProgress, _tmp) {
  return new Promise((resolve, reject) => {
    // Unique temp name per download attempt — two concurrent prepares sharing
    // `dest + '.part'` raced: the first renamed it to `dest`, the second's
    // rename then failed ENOENT and surfaced a false "Setup failed" even though
    // the model was already installed. Keep the SAME tmp across redirect hops.
    const tmp = _tmp || `${dest}.part.${process.pid}.${Date.now()}`;
    const req = https.get(url, { headers: { 'User-Agent': 'QuickMind' } }, (res) => {
      // HuggingFace serves the file via a 302 to a CDN — follow it.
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
        // If another concurrent download already produced dest, ours is
        // redundant — clean up our temp and succeed rather than error on rename.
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
  // 1. Explicit override always wins (dev/testing, or a pre-provisioned model).
  if (process.env.QM_WHISPER_MODEL && fs.existsSync(process.env.QM_WHISPER_MODEL)) {
    return process.env.QM_WHISPER_MODEL;
  }
  const name = _whisperModelName();
  // 2. Bundled (shipped) or already-downloaded copy → no download needed.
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

// ── Silero VAD model (neural speech detection, ~2 MB) ───────────────────────
// Downloaded alongside the whisper model. BEST-EFFORT: if it's missing the
// helper just uses its energy-VAD fallback, so this never blocks a meeting.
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

// ── Diarization models (download-on-first-use) ───────────────────────────────
// REAL speaker diarization (sherpa-onnx): a pyannote SEGMENTATION model finds
// speaker-change boundaries, and a NeMo TitaNet EMBEDDING model fingerprints
// each single-speaker region — the combination that separated voices cleanly in
// testing where per-whisper-segment embeddings collapsed everyone into one
// speaker. Both are small, public, and pinned to a sherpa-onnx release. Missing/
// failed download just means diarization is skipped (far end stays "others").
const DIARIZE_SEG_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2';
const DIARIZE_SEG_FILE = 'sherpa-pyannote-segmentation-3-0.onnx';   // extracted model.onnx, renamed
const DIARIZE_EMB_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx';
const DIARIZE_EMB_FILE = 'nemo_en_titanet_small.onnx';

/** Resolve both diarization models, downloading on first use. Returns
 *  { segModel, embModel } or null if either is unavailable. Best-effort. */
async function ensureDiarizationModels() {
  try {
    fs.mkdirSync(_modelDir(), { recursive: true });
    // Embedding model — a plain .onnx download.
    let embModel = _resolveModelFile(DIARIZE_EMB_FILE);
    if (!embModel) {
      const dest = path.join(_modelDir(), DIARIZE_EMB_FILE);
      await _download(DIARIZE_EMB_URL, dest, null);
      embModel = dest;
    }
    // Segmentation model — ships as a .tar.bz2; extract model.onnx once.
    let segModel = _resolveModelFile(DIARIZE_SEG_FILE);
    if (!segModel) {
      const tar = path.join(_modelDir(), 'seg.tar.bz2');
      const exdir = path.join(_modelDir(), 'seg-extract');
      const dest = path.join(_modelDir(), DIARIZE_SEG_FILE);
      try {
        await _download(DIARIZE_SEG_URL, tar, null);
        // `tar` on macOS/Linux handles bz2 (-j). Extract just model.onnx to a
        // temp dir, then move it to the flat, versioned name we resolve by.
        fs.mkdirSync(exdir, { recursive: true });
        require('child_process').execFileSync('tar', ['xjf', tar, '-C', exdir], { stdio: 'ignore' });
        const found = _findFile(exdir, 'model.onnx');
        if (!found) throw new Error('model.onnx not found in segmentation archive');
        fs.renameSync(found, dest);
        segModel = dest;
      } finally {
        // Clean up the archive and scratch dir on EVERY path. Deleting the tar
        // on failure matters: _download returns a cached file if it already
        // exists, so a half-downloaded archive would otherwise be reused forever.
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

/** Recursively find the first file named `name` under `dir`. */
function _findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { const hit = _findFile(p, name); if (hit) return hit; }
    else if (entry.name === name) return p;
  }
  return null;
}

// ── Helper dependency install-on-first-use ──────────────────────────────────
// The whisper helper is its own npm package with its own node_modules (its
// native addon must be built for the SYSTEM Node ABI, not Electron's) — so the
// app's `npm install` doesn't cover it, and a fresh clone/machine hits
// "Cannot find module 'smart-whisper'". Install it automatically the first
// time Local transcription is used, mirroring the model download-on-first-use.
// EVERY module the helper needs — checked in full, not just smart-whisper. A
// machine that installed the helper before onnxruntime-node / transformers were
// added would pass a smart-whisper-only check and silently skip the newer deps
// (exactly why the neural VAD failed with "Cannot find module onnxruntime-node").
const REQUIRED_HELPER_MODULES = ['smart-whisper', 'onnxruntime-node', '@huggingface/transformers', 'sherpa-onnx-node'];
function _missingHelperModules(helperDir) {
  const nm = path.join(helperDir, 'node_modules');
  return REQUIRED_HELPER_MODULES.filter((m) => {
    try {
      const dir = path.join(nm, ...m.split('/'));
      if (!fs.existsSync(dir)) return true;
      // A failed native build leaves smart-whisper EXTRACTED but without its
      // addon (dist loads build/Release/smart-whisper.node) — a directory-only
      // check then reports "installed" forever and the helper dies at require
      // time. Count it missing so a retry actually rebuilds.
      if (m === 'smart-whisper' && !fs.existsSync(path.join(dir, 'build', 'Release', 'smart-whisper.node'))) return true;
      return false;
    } catch { return true; }
  });
}

// smart-whisper's binding.gyp resolves node-addon-api with gyp's `<!@`
// operator, which whitespace-SPLITS the command output — an ABSOLUTE path with
// a space anywhere in it ("…/GitHub Related/…") shatters into two bogus
// compiler args and the build dies with
//   clang++: error: no such file or directory: 'Related/…/node-addon-api'
// Swap in the space-safe form before building: `<!` (no split) reading
// `.include_dir`, which is a RELATIVE path — no spaces by construction.
// Idempotent, and a no-op for repos at space-free paths.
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
    // The app is often launched via `npm start`, and npm exports its ENTIRE
    // config into the environment as npm_config_* — which our npm children then
    // inherit. That's where the "Unknown env config electron-mirror" warnings
    // come from, and far worse: an inherited npm_config_ignore_scripts=true
    // makes `npm rebuild` report "rebuilt dependencies successfully" in ~100ms
    // while compiling NOTHING (reproduced). Scrub the whole family so the
    // helper install behaves identically no matter how the app was started.
    for (const k of Object.keys(env)) { if (/^npm_/i.test(k)) delete env[k]; }
    // node-gyp picks the first python3 on PATH — a broken Homebrew Python
    // (3.14 pyexpat ImportError) kills gyp-mac-tool. Pin to the system
    // interpreter on macOS; it always works with Xcode/CLT.
    if (process.platform === 'darwin' && !env.PYTHON && fs.existsSync('/usr/bin/python3')) env.PYTHON = '/usr/bin/python3';
    const child = spawn(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args,
      {
        cwd: helperDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Node ≥20.12 refuses to spawn .cmd without a shell (CVE-2024-27980
        // hardening). Args are fixed strings, so shell here is injection-safe.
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

// Is this a packaged (distributed) build? A packaged app must NEVER compile
// native code on the end user's machine — running npm.cmd → cmd.exe → node-gyp/
// MSVC to build an unsigned .node, then executing it, is the exact "downloader/
// LOLBin + unsigned-module-load" behavior CrowdStrike and other EDRs quarantine.
// Distributed builds ship the prebuilt (and signable) addon via extraResources;
// if it's absent or won't load on this machine, Local is simply unavailable and
// the app falls back to Cloud (Deepgram) transcription — never a runtime compile.
function _isPackagedApp() {
  try { return require('electron').app.isPackaged; } catch { return false; }
}

async function _ensureWhisperDeps(helperDir) {
  const missing = _missingHelperModules(helperDir);
  if (missing.length === 0) return true;
  // Packaged build with a missing/broken bundled addon → do NOT compile on the
  // user's machine (EDR-quarantine trigger). Report unavailable so callers fall
  // back to Cloud transcription.
  if (_isPackagedApp()) {
    console.warn(`[localMeeting] bundled whisper addon missing [${missing.join(', ')}] — Local unavailable on this machine (no runtime compile in packaged builds); use Cloud transcription.`);
    return false;
  }
  // Dev only (running from source): auto-build the helper deps for convenience.
  console.log(`[localMeeting] (dev) whisper helper deps missing [${missing.join(', ')}] — installing in ${helperDir} (this can take a few minutes)`);
  // Three steps instead of one `npm install`: extract packages WITHOUT running
  // build scripts, patch smart-whisper's space-hostile binding.gyp, then run
  // the builds. A plain install compiles smart-whisper before we can patch it,
  // which permanently fails for any repo path containing a space.
  const installCode = await _runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], helperDir);
  if (installCode !== 0) {
    console.error(`[localMeeting] npm install exited ${installCode} — run "npm install" in ${helperDir} manually.`);
    return false;
  }
  _patchSmartWhisperGyp(helperDir);
  // npm rebuild runs every package's build/postinstall scripts: compiles the
  // (now-patched) smart-whisper addon and lets onnxruntime-node fetch its
  // platform binaries. --foreground-scripts surfaces the gyp output in our log.
  let rebuildCode = await _runNpm(['rebuild', '--foreground-scripts', '--no-audit', '--no-fund'], helperDir);
  console.log(`[localMeeting] npm rebuild exited ${rebuildCode}; smart-whisper addon present: ${_whisperAddonPresent(helperDir)}`);
  if (!_whisperAddonPresent(helperDir)) {
    // A generic rebuild can silently skip scripts (seen in the field); naming
    // the package forces its install script to run.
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

// ── Setup status / one-shot preparation (for the Settings toggle) ────────────
// The Local engine needs two one-time artifacts on a fresh machine: the helper's
// node_modules (native addon) and the ggml model (~142 MB). Doing that lazily
// inside start() made the first "Record Meeting" look dead for minutes — so the
// Settings toggle calls prepareLocal() UP FRONT (with a consent dialog + progress
// meter) and start() finds everything cached.

/** What still needs to happen before Local can record instantly on this machine. */
function localSetupStatus() {
  if (localEngine() === 'mac-native') return { engine: 'mac-native', ready: true, needsDeps: false, needsModel: false, modelName: null, installable: true };
  const helperDir = path.dirname(_whisperScriptPath());
  const needsDeps = _missingHelperModules(helperDir).length > 0;
  const override = process.env.QM_WHISPER_MODEL && fs.existsSync(process.env.QM_WHISPER_MODEL);
  const modelName = _whisperModelName();
  // Ready if the model is bundled (shipped) OR already downloaded OR overridden.
  const needsModel = !override && !_resolveModelFile(modelName);
  // Can Local ever become ready ON THIS MACHINE? A packaged build never compiles
  // the native addon at runtime (EDR safety — see _ensureWhisperDeps), so if the
  // helper deps aren't bundled, Local is permanently unavailable here and callers
  // must fall back to Cloud rather than kick a prepare that can only fail.
  const installable = !(needsDeps && _isPackagedApp());
  return { engine: 'whisper', ready: !needsDeps && !needsModel, needsDeps, needsModel, modelName, installable };
}

/**
 * Download/install everything Local needs, reporting progress.
 * onProgress({ stage:'deps'|'model'|'done', pct?, gotMb?, totalMb? }) — 'deps'
 * has no percentage (npm install), 'model' streams download %.
 * Returns { ok, error? }.
 */
// Single-flight guard: Record can be hit repeatedly while setup runs, and the
// meeting:start handler kicks a fresh prepare each time. Two concurrent prepares
// downloaded the same model in parallel and raced on the rename → false "Setup
// failed". Coalesce into ONE run; late callers attach their progress listener to
// the in-flight prepare and share its result.
let _prepareInFlight = null;
const _prepareListeners = new Set();

async function prepareLocal(onProgress) {
  const report = (p) => { for (const l of _prepareListeners) { try { l(p); } catch {} } };
  const status = localSetupStatus();
  if (status.ready) { try { onProgress && onProgress({ stage: 'done' }); } catch {} return { ok: true }; }

  // Already preparing → attach this caller's progress and await the same run.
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
      // In a packaged build we never compile on-device (EDR safety), so a
      // missing addon means Local just isn't supported on this machine — steer
      // the user to Cloud instead of implying a fixable install error.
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
  await _ensureSileroModel();   // tiny (~2 MB), best-effort — energy-VAD fallback if it fails
  report({ stage: 'done' });
  return { ok: true };
}

// ── Transcript post-processing (applied once, at stop) ──────────────────────
const _ts = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

/** Without headphones the far end bleeds out of the speakers into the mic, so the
 *  same sentence lands on BOTH channels seconds apart and reads as two speakers
 *  saying the same thing. Echo direction is far-end → mic, so when a "Me" segment
 *  near-duplicates a far-end segment close in time, drop the mic copy (the system
 *  feed is the direct, clean signal). 3-word minimum so genuinely-common short
 *  lines ("Yeah.", "Thank you.") on both sides are never eaten. */
function _dedupeEcho(segments) {
  const out = [];
  let dropped = 0;
  // The same twin rule the live gate applies (lib/echoTwin.js), over the
  // stored far-end finals: containment, shared vocabulary, or most of the mic
  // line's words found in a longer far-end line, within a few seconds.
  const far = segments.filter((o) => o.speaker !== 'Me');
  for (const s of segments) {
    if (s.speaker === 'Me' && findTwin(s, far)) { dropped++; continue; }
    out.push(s);
  }
  if (dropped) console.log(`[localMeeting] echo dedup dropped ${dropped} mic copies of far-end speech`);
  return out;
}

/** Merge consecutive same-speaker snippets ("key.", "Oh, yes.") into one readable
 *  turn when they're close in time — window boundaries chop sentences into
 *  fragments that make the transcript (and the summary prompt) needlessly choppy. */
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
// Two whisper channels (Me + others) transcribe CONCURRENTLY, so each must take
// only a slice of the CPU. Left unbounded they each grab ~8 threads → 16 threads
// fighting for the cores, which saturates the machine: the UI freezes, audio
// capture stalls ("NO audio chunks for Ns"), and transcribe times spike to 20s+.
// Budget: reserve ~2 logical cores for the Electron app + audio pipeline, split
// the rest across the 2 channels. Env override (QM_WHISPER_THREADS) still wins.
function _perChannelThreads() {
  const cores = (os.cpus() || []).length || 4;
  return Math.max(1, Math.min(8, Math.floor((cores - 2) / 2)));
}

// Transcription is a background workload: Zoom/Teams video, the audio pipeline,
// and the UI must always win the CPU scheduler. Below-normal priority means
// whisper soaks up idle cores when the machine is quiet but yields instantly
// under load — a busy window just transcribes a few seconds later instead of
// lagging the whole computer. (Thread budgeting caps how MANY cores whisper
// uses; priority decides WHO WINS the cores it does use.)
let _taskpolicy = null;
function _hasTaskpolicy() {
  if (_taskpolicy == null) { try { _taskpolicy = process.platform === 'darwin' && fs.existsSync(TASKPOLICY); } catch { _taskpolicy = false; } }
  return _taskpolicy;
}

/** `bin` as an absolute path (a bare name looked up on PATH, as spawn would), or null. taskpolicy
 *  runs what it is given, so it needs the path a bare `node` resolves to in a dev build. */
function _resolveBin(bin) {
  if (!bin) return null;
  if (path.isAbsolute(bin)) return bin;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* not in this one */ }
  }
  return null;
}

function _deprioritize(child) {
  try {
    if (child && child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch { /* best-effort — priority is an optimization, never a failure */ }
}

/** The audio one chunk request reads (its stretch, the overlap either side, the region pending
 *  from the chunk before), for its time limit. `fileSec` is the file's length now. */
function _chunkAudioSec(req, fileSec) {
  const over = Math.max(0, Number(req.overlapSec) || 0);
  const from = Math.max(0, (Number(req.ownFrom) || 0) - over);
  const to = req.final || !Number.isFinite(Number(req.ownTo)) ? fileSec : Math.min(fileSec, Number(req.ownTo) + over);
  const p = req.pending && Number.isFinite(req.pending.start) && Number.isFinite(req.pending.end) ? req.pending.end - req.pending.start : 0;
  return Math.max(0, to - from) + p;
}

/** Threads for the final chunk, which the user waits on after End: half the cores, two to four. */
function _endThreads() {
  let cores = 4;
  try { cores = os.cpus().length || cores; } catch { /* keep the guess */ }
  return Math.max(2, Math.min(4, Math.floor(cores / 2)));
}

/** The sidecar request for the next chunk of `c` (a chunk state: store, frontier, pending), or for
 *  the final one at End (to the end of the file). `qos` is where it runs, and sets its threads. */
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
    // SpeechAnalyzer needs macOS 26+ (Darwin 25+). Conservative check.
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
    this._procs = [];       // [{ child, speaker }]
    this._segments = [];
    // Far-end speaker diarization (split "others" into individual voices).
    // ON by default.
    //
    // It was opt-in for one concrete reason, now fixed: the WavLM embedder
    // reaches onnxruntime-node THROUGH @huggingface/transformers, which pins an
    // exact version, while vad.js requires onnxruntime-node directly under a
    // RANGE — so npm installed two native ORT builds and loading both in the
    // "others" process crashed it ("API version [27] not available … Current
    // 1.24.3", exit 0xC0000005), silently killing all far-end transcription.
    // The helper's package.json now pins the same exact version transformers
    // uses, so npm dedupes to ONE copy; a test fails if the two drift apart.
    // QM_DIARIZE=0 still turns it off. See diarize.js + embedder.js.
    this._diarize = process.env.QM_DIARIZE !== '0';
    this._sidecars = new Map();    // running diarizer passes: child → 'live' | 'final'
    this._diarRuns = [];           // every pass this meeting, with its cost (_recordDiarizeRun)
    this._liveDiarKilledAtStop = false;
    this._liveAnswer = null;       // the newest live pass's regions, for a final pass that fails (_diarizeFromDump)
    this._stepFailures = [];       // steps that threw and were skipped (_step)
    this._chunkedOn = process.env.QM_DIARIZE_CHUNKED !== '0';   // chunked diarization, on unless switched off
    this._chunked = null;          // this meeting's chunk state (_newChunkState)
    this._lastChunk = null;        // the `chunk` of the last sidecar answer (_runDiarizeSidecar)
    this._silenceTimer = null;   // mac-native startup deadline; see _armSilenceWatch
    // Mic-bleed gate (whisper engine only — it is the one that pipes PCM through
    // here). Created on the first audio chunk; see _gateMe.
    this._echoGate = null;
    this._meHold = [];           // [{ seg, deadline }] mic segments waiting on far-end audio
    this._meHoldTimer = null;
    this._echoLocked = false;    // one receipt line when the gate first sees real coupling
    this._farRecent = [];        // recent far-end lines, finals AND partials — the twin witness (_noteFar)
    this._founderSec = null;     // the diarizer's founder bar (seconds), once a pass reports it
    // Speaker observations (speakerObservations.js): what the meeting app's
    // window showed while we recorded, collected by ipc/meeting.js's poller
    // into the log handed in at start(). Null when no poller ran.
    this._observations = null;
    // Capture-clock anchors for putting those observations on the far-end
    // SEGMENT clock before the vote (see _segSecFromWall): the whisper tee's
    // last write, and the mac-native helper's spawn instant.
    this._farClock = null;
    this._helperEpochWallMs = null;
    this._liveNamesSig = null;   // one receipt per change of the live names, not per tick
  }

  get isRecording() { return this._recording; }

  async start(opts = {}) {
    this.appContext = opts.appContext || null;
    this.startedAt = new Date();
    this.endedAt = null;
    this._segments = [];
    this._procs = [];
    this._echoGate = null;
    // Is the mic delivering anything? (micSilence.js) Fed from the same
    // envelopes as the echo gate; warns once, mid-meeting, if it is not.
    this._micSilence = new MicSilence();
    this._meHold = [];
    this._echoLocked = false;
    this._farRecent = [];
    this._founderSec = null;
    this._observations = opts.speakerObservations || null;
    this._lastCentroids = null; this._lastBounds = null; this._liveBoundsSig = null;   // per meeting (speakerBounds)
    this._liveRepairSig = null;
    this._diarRuns = []; this._liveDiarKilledAtStop = false;
    this._liveAnswer = null; this._stepFailures = [];
    this._chunked = null; this._lastChunk = null;
    // Speaking-indicator discovery (speakerDiscovery.js): judged here, where
    // both witnesses live — the poller's tiles and this recorder's voice
    // activity — every DISCOVERY_TICK_MS and once more at stop.
    this._discovery = opts.speakerDiscovery || null;
    this._discoverySaidNotFound = false;
    // Voice profiles (voiceProfiles.js): the people this machine has heard.
    // Read to name a voice the screen never lit; taught from voices the screen
    // named. The store is the caller's (one per app), so tests can hand in a fake.
    this._voiceProfiles = opts.voiceProfiles || null;
    this._voiceprints = {};
    this._voiceStats = null;
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }   // armed once the channels are up (end of start)
    this._farClock = null;
    this._farClocks = [];
    this._helperEpochWallMs = null;
    this._liveNamesSig = null;
    if (this._meHoldTimer) { clearTimeout(this._meHoldTimer); this._meHoldTimer = null; }
    // The caller may DOWNGRADE the engine — ipc/meeting.js skips mac-native when
    // it already knows Speech Recognition was refused, rather than paying the
    // fallback's first seconds on every meeting. It never upgrades: an engine
    // this machine cannot run is not the caller's to pick.
    this._engine = (opts.engine === 'whisper' && localEngine() !== 'whisper') ? 'whisper' : localEngine();
    // Optional real-time callback: fired for each finalized segment so the live
    // meeting page can show the transcript + notes building up as people talk.
    this._onSegment = typeof opts.onSegment === 'function' ? opts.onSegment : null;
    // Fired when the ENGINE CHANGES MID-RECORDING and the renderer therefore has
    // to change how it feeds audio. Only one transition does this today:
    // mac-native (self-capturing, renderer sends nothing) → whisper (renderer
    // must send PCM). Without it the fallback below records silence. See the
    // exit handler.
    this._onCaptureMode = typeof opts.onCaptureMode === 'function' ? opts.onCaptureMode : null;
    // Fired when a channel DEGRADES without the recording ending — today the
    // native helper's `no-system-audio` (ScreenCaptureKit refused: the far end
    // is absent from this meeting). The caller owns what the user sees; this
    // module only knows a channel is gone.
    this._onDegraded = typeof opts.onDegraded === 'function' ? opts.onDegraded : null;
    // Fired by the LIVE diarizer so the recording view can relabel "others"
    // lines with real speakers AS the meeting runs, and split a line that spans
    // a speaker change — see _liveDiarTick / _labelFromRegions. Payload:
    // { labels: {startKey: "Speaker N"}, splits: {startKey: [{speaker,text,…}]}, speakers }.
    this._onRelabel = typeof opts.onRelabel === 'function' ? opts.onRelabel : null;
    // How loud each side is, for the pill's waveform (meetingLevels.js).
    this._levels = typeof opts.onLevel === 'function' ? new MeetingLevels({ onLevel: opts.onLevel }) : null;
    // Offered the far-end PCM at stop instead of deleting it (the diagnostic
    // bundle keeps it, always, for 7 days). Returns true when it took the
    // file; then it is not unlinked here. Absent → deleted.
    this._retainFarEndAudio = typeof opts.retainFarEndAudio === 'function' ? opts.retainFarEndAudio : null;
    // Diarization: explicit env override wins (QM_DIARIZE=1/0), else the caller's
    // remote-flag decision (meeting-diarization), else the constructor default.
    if (process.env.QM_DIARIZE === '1') this._diarize = true;
    else if (process.env.QM_DIARIZE === '0') this._diarize = false;
    else if (typeof opts.diarize === 'boolean') this._diarize = opts.diarize;
    // The user's custom dictionary as whisper's initial_prompt — the local
    // equivalent of the Deepgram keyterms the cloud path uses — is OFF unless
    // QM_WHISPER_PROMPT=1. It was the missing-words bug. Replaying the same 75 s
    // of a two-host podcast through base.en with the exact live settings: no
    // prompt 207 words; the one-term glossary 150, with a 6 s window of clear
    // speech decoded as "The" and another as a 615-char repetition loop that the
    // loop guard dropped whole. It is the prompt itself, not its phrasing — a
    // bare "Shaaban" still lost 20% (165) and a three-term list 28% (149). A
    // small model conditioned on text that isn't in the audio stops early and
    // loops; a name spelled right now and then is not worth a fifth of every
    // sentence. The sidecar still takes --prompt for experiments.
    const _terms = process.env.QM_WHISPER_PROMPT === '1'
      ? [...new Set((opts.keyterms || []).filter((w) => typeof w === 'string' && w.trim()).map((w) => w.trim()))]
      : [];
    this._prompt = _terms.length ? `Glossary of terms that may appear: ${_terms.join(', ')}.`.slice(0, 700) : null;

    // Diarization needs the FAR-END audio as one file, in both engines. It is
    // raw 16 kHz mono s16le either way — mac-native's helper writes it directly
    // (--audio-dump), the whisper path tees the 'others' feed to it in _feed.
    // Deleted at stop; it exists only to fingerprint voices.
    if (this._diarize) {
      this._pcmPath = path.join(os.tmpdir(), `qm-meeting-${process.pid}-${Date.now()}.pcm`);
      this._pcmRate = 16000;
    }

    try {
      if (this._engine === 'mac-native') {
        const bin = _macTranscriberPath();
        if (!fs.existsSync(bin)) { console.error('[localMeeting] mac helper missing:', bin); return false; }
        const args = [];
        // Transcribe in the app's language rather than always en-US, which was
        // hard-coded with no way to override — a French meeting came back as
        // garbled English and the summary was written from that.
        const loc = _appLocale();
        if (loc) args.push('--locale', loc);
        // The helper writes the far-end PCM itself and reports its start offset
        // (audio-dump status) — see the 'audio-dump' status handler.
        if (this._pcmPath) args.push('--audio-dump', this._pcmPath);
        const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        // The helper stamps its segments on its own process clock (epoch = its
        // main() start, ≈ now). The speaker observations are re-stamped
        // against this instant — see _segSecFromWall.
        this._helperEpochWallMs = Date.now();
        _deprioritize(child);
        const rec = { child, speaker: null, lastOutputAt: Date.now() };
        this._attach(rec);                   // helper self-labels Me/others
        this._procs.push(rec);
        this._armSilenceWatch(rec);          // it must say "listening" — or it is wedged
      } else {
        // Whisper: tee the far-end feed to the PCM file for diarization. Opened
        // AFTER the channels succeed so a failed start can't leak the stream or
        // an empty temp file; the first 'others' bytes only arrive once the
        // renderer starts sending PCM, which is after start() returns.
        if (!await this._startWhisperChannels()) { this._closeFarEndTee(); return false; }
        this._openFarEndTee();
      }
    } catch (e) {
      console.error('[localMeeting] spawn failed:', e.message);
      return false;
    }

    this._recording = true;
    // LIVE speaker labels. NOT the old per-whisper-segment embedding guess (which
    // blended multiple speakers and produced "always Speaker 2") — this re-runs
    // the SAME authoritative sherpa-onnx pipeline (segmentation + TitaNet +
    // auto-count clustering) on the far-end audio SO FAR, every ~10s, and relabels
    // the live lines. The split at stop stays authoritative; this just stops the
    // view sitting on "others" for the whole meeting.
    this._startLiveDiarization();
    // The discovery judge runs only for a recording that actually started —
    // every failed start returns above with no timer to leak.
    if (this._discovery) {
      this._discoveryTimer = setInterval(() => { try { this._discoveryTick(); } catch (e) { console.warn('[localMeeting] discovery tick failed:', e.message); } }, DISCOVERY_TICK_MS);
      if (this._discoveryTimer.unref) this._discoveryTimer.unref();
    }
    console.log(`[localMeeting] started — engine=${this._engine}, procs=${this._procs.length}`);
    return true;
  }

  /** Resolve assets + spawn BOTH whisper channels. Used by start() and by the
   *  mac-native → whisper mid-meeting fallback (bundled installs resolve
   *  everything from resources, so this is near-instant there). */
  async _startWhisperChannels() {
    const script = _whisperScriptPath();
    if (!fs.existsSync(script)) { console.error('[localMeeting] whisper script missing:', script); return false; }
    // First use on this machine? Install the helper's own node_modules
    // (smart-whisper native addon) — the app's npm install doesn't cover it.
    if (!await _ensureWhisperDeps(path.dirname(script))) return false;
    // Download the model on first use (cached in userData thereafter) so the
    // installer stays small and Local "just works" without a manual setup step.
    let lastLog = 0;
    const model = await ensureWhisperModel((pct, got, total) => {
      const now = Date.now();
      if (pct === 100 || now - lastLog > 1000) {
        lastLog = now;
        console.log(`[localMeeting] model download ${pct}% (${(got / 1e6).toFixed(0)}/${(total / 1e6).toFixed(0)} MB)`);
      }
    });
    if (!model) { console.error('[localMeeting] whisper model unavailable (download failed and no QM_WHISPER_MODEL)'); return false; }
    // Neural VAD model (tiny, best-effort — helper falls back to energy VAD).
    const vadModel = await _ensureSileroModel();
    // Stash the spawn parameters so a crashed channel can be respawned mid-
    // meeting (whisper's native addon occasionally segfaults under load — losing
    // half a meeting to one crash is unacceptable).
    // End-user machines have no system Node on PATH — a packaged build must
    // run the helper with the app's OWN binary in Node mode (the spawn env
    // sets ELECTRON_RUN_AS_NODE). Safe because every helper addon is N-API
    // (smart-whisper, onnxruntime-node), which is ABI-stable across Node and
    // Electron. Dev keeps system `node` (matches how the deps were built).
    const _isPackaged = (() => { try { return require('electron').app.isPackaged; } catch { return false; } })();
    // Shared transcribe mutex for the two channels — only ONE whisper crunch at
    // a time, halving peak CPU + buffer churn (the "whole computer lags"
    // moments were both channels transcribing simultaneously). Remove any
    // stale dir from a crashed run so the first window never waits on a ghost.
    const lockDir = path.join(require('os').tmpdir(), `qm-whisper-lock-${process.pid}`);
    try { fs.rmdirSync(lockDir); } catch {}
    this._spawnCfg = { script, model, vadModel, lockDir, nodeBin: process.env.QM_NODE_BIN || (_isPackaged ? process.execPath : 'node') };
    for (const speaker of ['Me', 'others']) {
      this._procs.push(this._spawnWhisperChild(speaker));
    }
    return true;
  }

  /** (Re)open the far-end capture tee on a FRESH file, for the whisper engine.
   *  Called after the channels spawn — in start() and in the mac→whisper
   *  fallback. Discards any prior file (a stale mac dump, or an earlier tee), so
   *  post-fallback audio is captured on a clean whisper clock (offset 0). */
  _openFarEndTee() {
    if (!this._diarize) return;
    if (this._pcmWriteStream) { try { this._pcmWriteStream.destroy(); } catch {} this._pcmWriteStream = null; }
    if (this._pcmPath) { try { fs.unlinkSync(this._pcmPath); } catch {} }
    this._pcmPath = path.join(os.tmpdir(), `qm-meeting-${process.pid}-${Date.now()}.pcm`);
    this._pcmRate = 16000;
    this._pcmBytesWritten = 0;
    this._pcmStartOffset = 0;
    this._farClock = null;   // the anchor follows the file: a fresh tee is a fresh clock
    this._farClocks = [];
    try { this._pcmWriteStream = fs.createWriteStream(this._pcmPath); }
    catch (e) { console.warn('[localMeeting] far-end capture unavailable:', e.message); this._pcmWriteStream = null; this._pcmPath = null; }
  }

  /** Tear down the tee and delete its file — on a failed start, so a Local
   *  attempt that never records cannot leak an fd or an empty temp PCM. */
  _closeFarEndTee() {
    if (this._pcmWriteStream) { try { this._pcmWriteStream.destroy(); } catch {} this._pcmWriteStream = null; }
    if (this._pcmPath) { try { fs.unlinkSync(this._pcmPath); } catch {} this._pcmPath = null; }
  }

  /** Spawn ONE whisper helper process for a channel and wire it up. Reused for the
   *  initial launch and for crash-recovery respawns. Returns the proc record. */
  _spawnWhisperChild(speaker) {
    const { script, model, vadModel, lockDir, nodeBin } = this._spawnCfg;
    const args = [script, '--speaker', speaker, '--model', model];
    if (this._prompt) args.push('--prompt', this._prompt);
    if (vadModel) args.push('--vad', vadModel);
    // GPU inference (whisper.cpp Metal/CUDA/Vulkan). Opt-in via QM_WHISPER_GPU=1;
    // with a GPU, larger models run real-time — a step-change over base.en on CPU.
    if (process.env.QM_WHISPER_GPU === '1') args.push('--gpu');
    // NOTE: no per-segment WavLM embedding (--diarize) any more. Diarization is
    // done properly at stop by the sherpa-onnx pipeline on the captured far-end
    // audio (_diarizeFromDump); the far-end PCM is teed in _feed, independent of
    // this flag. Embedding each whisper segment was both wasteful and the source
    // of the wrong live labels.
    // Ask whisper for per-WORD timestamps on the far-end channel only (and only
    // when diarizing). They let the diarizer SPLIT a segment that spans a speaker
    // change ("Look, he's back now." | "You want a train?") at the exact word,
    // instead of labelling the whole window as one speaker. Costs extra decode
    // (DTW), so the mic ("Me") channel — always one known speaker — never asks.
    if (this._diarize && speaker === 'others') args.push('--word-times');
    // Give each channel only half the CPU budget so the two of them don't peg
    // every core and freeze the machine. An explicit user override always wins.
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    if (!process.env.QM_WHISPER_THREADS) env.QM_WHISPER_THREADS = String(_perChannelThreads());
    if (lockDir) env.QM_WHISPER_LOCK = lockDir;  // serialize the two channels' transcribes
    const child = spawn(nodeBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    _deprioritize(child);
    // File-clock base for the far end. A crash-respawned 'others' child restarts
    // its own segment clock at 0, but the tee file keeps growing — so a fresh
    // child's segment times are offset from the file by however much audio has
    // been teed already. Fold that in at emit (see _attach) so every far-end
    // segment stays on the file clock the diarizer aligns against. The initial
    // child (tee empty) and every 'Me' child get base 0.
    const pcmBaseSec = (speaker === 'others')
      ? (this._pcmBytesWritten || 0) / ((this._pcmRate || 16000) * 2)
      : 0;
    const rec = { child, speaker, lastOutputAt: Date.now(), restarts: 0, pcmBaseSec };
    this._attach(rec);
    return rec;
  }

  /** Parse a helper's newline-delimited JSON into collected segments. */
  _attach(rec) {
    const { child, speaker } = rec;
    let buf = '';
    child.stdout.on('data', (d) => {
      rec.lastOutputAt = Date.now();   // track liveness so stop() can wait for the drain
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'segment' && msg.text) {
          // + the child's file-clock base, so a crash-respawned 'others' child
          // (whose own clock restarted at 0) still lands on the tee file's
          // timeline — otherwise post-crash far-end segments would sort out of
          // order and align to the wrong diarization region.
          const base = rec.pcmBaseSec || 0;
          // VOLATILE vs FINAL. mac-native (Apple SpeechAnalyzer) streams growing
          // partial hypotheses tagged `final:false` — that is what makes the live
          // transcript flow word-by-word instead of arriving in ~6s window ticks.
          // whisper emits only finals (no `final` field → treated as final).
          // Partials are shown live but NEVER stored: storing them would fill the
          // saved transcript with every growing prefix of every sentence.
          const isFinal = msg.final !== false;
          const seg = {
            speaker: msg.speaker || speaker || 'Speaker',
            text: String(msg.text),
            start: (Number(msg.start) || 0) + base,
            end: (Number(msg.end) || 0) + base,
            confidence: Number.isFinite(Number(msg.confidence)) ? Number(msg.confidence) : 1,
          };
          // The VAD's voiced ms under the line (whisper only) — summed per
          // channel at stop to hold the mic to the far end's founder bar.
          if (Number.isFinite(Number(msg.voicedMs))) seg.voicedMs = Number(msg.voicedMs);
          // Per-word times (far-end channel) travel on the SAME clock as start/end
          // — apply the same crash-respawn base — so the diarizer can split this
          // segment at a mid-window speaker change.
          if (Array.isArray(msg.words) && msg.words.length) {
            seg.words = msg.words.map((w) => ({
              text: String(w.text || ''),
              start: (Number(w.start) || 0) + base,
              end: (Number(w.end) || 0) + base,
            }));
          }
          // Every far-end line — partial or final — is a witness for the twin
          // rule, and may be what settles a held mic line.
          if (seg.speaker !== 'Me') this._noteFar(seg);
          // A final mic line goes through the echo gate first — it may be the
          // speakers, not the user. Everything else commits as it arrives.
          if (isFinal && seg.speaker === 'Me' && this._echoGate) this._gateMe(seg);
          else this._commitSegment(seg, isFinal);
        } else if (msg.type === 'env') {
          // The native engine's loudness envelopes (Envelope.swift). The audio
          // itself never reaches this process, so the helper measures the curve
          // per channel and the echo gate runs on that — the same gate, the
          // same thresholds, the same sweep on lock as the whisper path.
          // Creating the gate here is what turns _gateMe on for this engine.
          if (!this._echoGate) this._echoGate = new EchoGate();
          this._echoGate.feedEnvelope(msg.channel === 'mic' ? 'mic' : 'far', Number(msg.t0), msg.e);
          if (this._micSilence) {
            this._micSilence.feed(msg.channel === 'mic' ? 'mic' : 'far', msg.e);
            if (this._micSilence.check()) this._reportNoMicAudio();
          }
          if (this._levels) this._levels.feedEnvelope(msg.channel === 'mic' ? 'mic' : 'far', msg.e);
          // Far-end frames arriving are what can settle a held mic line.
          if (msg.channel !== 'mic' && this._meHold.length) this._drainMeHold(false);
        } else if (msg.type === 'status') {
          // Surface the neural-VAD status prominently — an energy fallback is the
          // #1 cause of the noise-hallucinations, so make it visible, not buried.
          if (msg.status === 'silero-unavailable') console.warn(`[localMeeting:${speaker || 'mac'}] ⚠ Silero VAD UNAVAILABLE — using crude energy VAD (higher hallucination risk). Check the stderr line above for why.`);
          else console.log(`[localMeeting:${speaker || 'mac'}] status=${msg.status}`);
          // Where the far-end PCM's t=0 sits on the helper's clock. Without it
          // a segment time cannot be turned into a byte offset, so diarization
          // is skipped rather than fingerprinting the wrong audio.
          if (msg.status === 'audio-dump') {
            this._pcmStartOffset = Number(msg.startOffset);
            this._pcmRate = Number(msg.sampleRate) || 16000;
            // The number itself, so a bundle can be replayed on the clock it ran on.
            console.log(`[localMeeting:mac] far-end audio file starts at ${this._pcmStartOffset}s on the helper clock (${this._pcmRate} Hz)`);
          }
        } else if (msg.type === 'error') {
          console.error(`[localMeeting:${speaker || 'mac'}] error=${msg.error}`);
          // A degraded channel is not a crash, but it silently changes what the
          // meeting CONTAINS — mic-only audio summarised as if it were the whole
          // conversation reads as "the summary is wildly wrong", not as
          // "recording failed". Keep it for the stop() report.
          if (msg.degraded) {
            this._degraded = this._degraded || [];
            if (!this._degraded.includes(msg.degraded)) {
              this._degraded.push(msg.degraded);
              console.warn(`[localMeeting] ⚠ DEGRADED: ${msg.degraded} — the transcript will be incomplete`);
              // Once per reason per recording. A warning that only reaches the
              // log is a warning nobody in the meeting sees.
              if (this._onDegraded) { try { this._onDegraded(msg.degraded); } catch (e) { console.warn('[localMeeting] onDegraded threw:', e && e.message); } }
            }
          }
        }
      }
    });
    child.stderr.on('data', (d) => { rec.lastOutputAt = Date.now(); console.error(`[localMeeting:${speaker || 'mac'} stderr] ${d.toString().trim()}`); });
    // A write to a just-crashed child emits EPIPE ASYNChronously on the stdin
    // stream — the try/catch in _feed can't catch that, so it previously bubbled
    // to uncaughtException and could take the app down. Swallow it here.
    if (child.stdin) child.stdin.on('error', () => {});
    child.on('exit', (code) => {
      console.log(`[localMeeting:${speaker || 'mac'}] exit code=${code}`);
      // Crash recovery: if a channel's helper dies UNEXPECTEDLY while we're still
      // recording (exit != 0/null and not a mac-native helper), respawn it so a
      // native-addon segfault doesn't silently kill half the meeting. Cap the
      // restarts so a persistently-crashing binary can't loop forever.
      const crashed = code !== 0 && code !== null;
      // mac-native helper died while recording (Speech permission denied, Apple
      // asset download failed, entitlement problem…) — never leave the meeting
      // recording silence. Swap to the bundled whisper engine mid-flight.
      //
      // ── THE RENDERER HAS TO BE TOLD ─────────────────────────────────────
      // This used to claim "the renderer is already streaming PCM (sendMic/
      // SystemAudio just no-op under mac-native), so the new channels pick up
      // from the next chunk". That was false, and it made this recovery a
      // recovery in name only: mac-native is started with captureMode 'none'
      // (ipc/meeting.js), and 'none' makes the renderer return WITHOUT opening
      // the mic or the system source at all — precisely so it doesn't contend
      // with the Swift helper for the device. So there was no PCM to pick up.
      // The whisper children spawned, warmed up, reported `status=listening`,
      // and sat there while the watchdog printed
      //   ⚠ NO audio chunks for 3.0s — recording stalled
      // for the rest of the meeting, which then saved with nothing in it.
      //
      // `onCaptureMode` is how the renderer learns to start capturing. Fired
      // BEFORE the channels spawn: the first PCM to arrive should find a
      // helper's stdin waiting, not the other way round.
      if (this._recording && this._engine === 'mac-native' && rec.speaker === null) {
        this._fallbackToWhisper(`helper exited (code=${code})`, String(code));
        return;
      }
      if (crashed && this._recording && this._engine === 'whisper' && rec === this._procs.find((p) => p.speaker === rec.speaker)) {
        // Field telemetry: channel crashes are exactly the class of bug that only
        // shows up on other people's machines (ORT conflicts, AV interference).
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

  /**
   * Leave mac-native for the bundled whisper engine, mid-meeting.
   *
   * ONE implementation for BOTH ways mac-native fails, because they had to be
   * told apart the hard way. The helper can DIE — an exit code, a log line, an
   * obvious event — or it can simply never speak, which produces no event at
   * all and used to leave the meeting recording nothing with the process still
   * alive and the log silent. Same recovery, so: same code path.
   */
  /**
   * The mic has sent only silence while the far end talked (micSilence.js):
   * the user's side of the meeting is not being recorded. Say so in the log
   * with the numbers, and raise it like a lost system-audio channel so the
   * window that pressed Record can tell the user while the call is still on.
   */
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
    // The renderer captures NOTHING under mac-native (captureMode 'none'), so
    // without this the whisper channels below get no audio at all — see the
    // note on `_onCaptureMode`.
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
          // Re-arm the far-end tee on a FRESH file. The mac dump (if any) holds
          // only pre-crash audio on a different clock — often empty, since the
          // common failure is a startup TCC crash — so diarization must run on
          // the post-fallback whisper audio, captured from here on the whisper
          // clock. Without this the fallback path produced no diarization at all.
          this._openFarEndTee();
        } else {
          console.error('[localMeeting] whisper fallback failed — meeting continues without local transcription');
        }
      })
      .catch((e) => console.error('[localMeeting] whisper fallback error:', e.message));
  }

  /**
   * A mac-native helper that spawns and then says NOTHING.
   *
   * The Swift helper's first act is to emit `{"type":"status","status":
   * "listening"}`, or `{"type":"error","error":"speech-not-authorized"}` and
   * exit 2. Either way it speaks within a second. If it does neither it is
   * wedged — the usual cause is `SFSpeechRecognizer.requestAuthorization`
   * never resolving because the consent dialog was never answered (or never
   * appeared, which is what a dev build without
   * NSSpeechRecognitionUsageDescription in the HOST app's Info.plist looks
   * like — `extendInfo` in package.json only reaches a packaged build).
   *
   * There is no event for this. The process is healthy, its pipes are open,
   * and it will sit there for the length of the meeting. So: a deadline.
   */
  _armSilenceWatch(rec) {
    this._clearSilenceWatch();
    const SILENT_MS = 8000;
    this._silenceTimer = setTimeout(() => {
      this._silenceTimer = null;
      if (!this._recording || this._macFallbackTried) return;
      // `lastOutputAt` is stamped by BOTH stdout and stderr, so any sign of
      // life at all counts — this only fires on total silence.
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

  // Commit a segment: store finals, and push everything (partials flagged
  // `interim` so the UI updates the in-progress line instead of appending) to
  // the live meeting page.
  _commitSegment(seg, isFinal, note = '') {
    if (isFinal) this._segments.push(seg);
    if (this._onSegment) {
      try { this._onSegment({ ...seg, interim: !isFinal }); } catch {}
    }
    if (isFinal) console.log(`[localMeeting ▶ ${_ts(seg.start)}] ${seg.speaker}: ${seg.text}${note}`);
  }

  // ── ECHO GATE ────────────────────────────────────────────────────────────
  // A mic line is the user only if the mic was not just hearing the speakers.
  // With speakers instead of headphones the mic channel transcribes the far end
  // and labels it "Me" (the saved transcript then says "Speaker 1"). Decided on
  // the AUDIO — lib/echoGate.js correlates the two channels' loudness curves at
  // a lag measured from the recording — BEFORE the line is stored or shown, so
  // the live view never attributes the far end to the user. The stop pass's
  // text dedup (_dedupeEcho) stays as a second net; it was the only one, and it
  // misses every window the far-end channel happened to drop.
  //
  // The far-end audio for a mic span lands a little after the mic's (different
  // capture clocks), so a segment the gate cannot score yet is HELD — in order,
  // at most ECHO_HOLD_MS — and settled as far-end audio arrives, or at the
  // deadline with whatever the gate can say. Unscorable means kept.
  _gateMe(seg) {
    const v = this._scoreMe(seg);
    const d = this._decideMe(seg, v);
    if (d !== 'undecided' || !this._recording) return this._settleMe(seg, v, d === 'echo');
    this._meHold.push({ seg, deadline: Date.now() + ECHO_HOLD_MS });
    this._armMeHold();
  }

  // ── THE VERDICT: AUDIO, THEN WORDS ─────────────────────────────────────────
  // 'echo' / 'keep' / 'undecided' (worth waiting up to ECHO_HOLD_MS for the
  // far-end audio, or the far-end line, that would decide it).
  //
  // The audio-only threshold (ECHO_R) was calibrated on synthetic rooms where
  // bleed correlates at ≥ 0.80. A MacBook's speakers into its own mic, with
  // the clocks aligned and the gate locked at z=8.8, scored pure bleed at
  // 0.32–0.60 line after line — and every one of those lines had a
  // near-verbatim twin on the far-end channel within seconds. So once the
  // gate has LOCKED (the mic demonstrably hears the speakers), a mic line
  // whose words a far-end line just said is bleed too, unless the audio
  // rules it out (r under TWIN_R_FLOOR is the user talking over the far end;
  // the far end's own words never pull a mic curve that low). Text alone is
  // never enough — that is the rule this gate replaced — and no lock, no
  // twin rule: without coupling the two channels are two people.
  _decideMe(seg, v) {
    if (v.echo) return 'echo';
    if (v.hold) return 'undecided';
    if (!this._echoLocked) return 'keep';   // reconsidered in the lock sweep
    const audioAllows = !v.ready || v.r >= TWIN_R_FLOOR;
    if (!audioAllows) return 'keep';
    if (findTwin(seg, this._farRecent)) return 'echo';
    // The far end's line for this span may still be on its way (its channel
    // runs a little behind the mic's); a plausible r is worth the wait.
    return v.ready ? 'undecided' : 'keep';
  }

  /** Remember a far-end line (final or partial) as a witness, and let it
   *  settle any mic line waiting on exactly this. Bounded: the twin window
   *  is seconds, the lock sweep reaches back under a minute. */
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
      if (d === 'undecided' && !force && Date.now() < h.deadline) break;   // the head waits; order is kept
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

  // The gate needs ~MIN_LAG_COVERAGE of both feeds before it can tell the two
  // channels are coupled at all, so the first mic lines of a speakers setup
  // land as "Me" before it can say. Once it locks: a receipt (its absence in a
  // run means the mic was NOT hearing the far end, or the gate never got both
  // feeds — what to check when bleed survives), then re-score those early
  // lines and take back the ones that were the far end — from the stored
  // transcript here, and from the live view via the relabel channel.
  _onEchoLock() {
    const lag = this._echoGate.lag();
    if (!lag || !lag.locked) return;
    this._echoLocked = true;
    console.log(`[localMeeting] echo gate: the mic hears the far end (lag=${lag.lagSec >= 0 ? '+' : ''}${lag.lagSec.toFixed(2)}s r=${lag.r.toFixed(2)} z=${lag.z.toFixed(1)}) — speakers, not headphones; mic copies of far-end speech are dropped`);
    const removes = [];
    this._segments = this._segments.filter((s) => {
      if (s.speaker !== 'Me') return true;
      const v = this._echoGate.score(s.start, s.end);
      // Same verdict as a live line now that the gate has locked: the audio,
      // or the words with the audio not ruling them out.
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
      // The native engine streams PARTIALS of this line before the final: the
      // live view already shows it as "Me", in progress, keyed by the same
      // start. Dropping the final must take that line off the screen too, or
      // the far end stays attributed to the user for as long as the user says
      // nothing next. (whisper has no partials — this is a no-op there.)
      if (this._onRelabel) { try { this._onRelabel({ removes: [String(seg.start)] }); } catch {} }
      return;
    }
    // Kept lines log their score too, so a run's whole distribution is in the
    // terminal, not just the drops.
    this._commitSegment(seg, true, v.ready ? ` (echo r=${v.r.toFixed(2)})` : '');
  }

  // Audio piping — only used by the whisper engine (mac-native self-captures;
  // its echo-gate envelopes arrive as `env` messages instead — see _attach).
  sendMicAudio(chunk)    { this._feed('Me', chunk); }
  sendSystemAudio(chunk) { this._feed('others', chunk); }
  _feed(speaker, chunk) {
    if (this._engine !== 'whisper') return;
    // Tee the far-end feed to the diarization PCM file — the exact bytes the
    // 'others' child consumes, so the file and the child's segment timestamps
    // stay on one clock.
    if (speaker === 'others' && this._pcmWriteStream) {
      try {
        this._pcmWriteStream.write(chunk);
        this._pcmBytesWritten = (this._pcmBytesWritten || 0) + chunk.length;
        // Far-end capture anchor: at this wall instant the far-end segment
        // clock (audio consumed = bytes teed) reads this many seconds. Re-set
        // on every chunk, so a capture stall or a reopened tee is absorbed.
        this._farClock = { wallMs: Date.now(), segSec: this._pcmBytesWritten / ((this._pcmRate || 16000) * 2) };
        // …and kept as a history (one entry per second), so a sample taken
        // BEFORE a capture stall is mapped through the anchor that was true
        // then, not through the latest one — which would slide every earlier
        // observation by the stall length at stop.
        const hist = this._farClocks || (this._farClocks = []);
        if (!hist.length || this._farClock.wallMs - hist[hist.length - 1].wallMs >= 1000) hist.push(this._farClock);
      } catch {}
    }
    // The echo gate sees the SAME bytes the children do, so its envelopes sit
    // on the children's segment clocks. Far-end audio arriving is what lets a
    // held mic line be scored, so drain on every far-end chunk.
    if (!this._echoGate) this._echoGate = new EchoGate({ sampleRate: this._pcmRate || 16000 });
    this._echoGate.feed(speaker === 'Me' ? 'mic' : 'far', chunk);
    if (this._levels) this._levels.feedPcm(speaker === 'Me' ? 'mic' : 'far', chunk);
    if (speaker === 'others' && this._meHold.length) this._drainMeHold(false);
    const p = this._procs.find((x) => x.speaker === speaker);
    if (p && p.child.stdin.writable) { try { p.child.stdin.write(chunk); } catch {} }
  }

  setMicActivity() { /* not applicable to local (channels are already separated) */ }

  /** One step of the work after End, guarded: a step that throws hands back
   *  `keep` (what the step before it had), says so once per distinct failure,
   *  and is listed in the result's stats.stepFailures. Before, a throw in any
   *  one of them (a voice-profile store that will not read, a bug in the
   *  audit) cost the whole meeting: stop() threw, and ipc/meeting.js had no
   *  transcript to save. Synchronous steps; the diarizer has its own try. */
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
    // Where the time after End goes, step by step: stats.timeline, which the
    // meeting's meta.json keeps and ipc/meeting.js prints as one receipt.
    const timeline = { drains: [] };
    let lapAt = Date.now();
    const lap = (name) => { const now = Date.now(); timeline[name] = now - lapAt; lapAt = now; };
    // Stop the live diarizer — the authoritative pass below supersedes it. Setting
    // _recording=false already makes an in-flight tick discard its result; also KILL
    // an in-flight sidecar so its full-length inference doesn't run next to the
    // authoritative one (and it releases the PCM file before _diarizeFromDump deletes it).
    if (this._liveDiarTimer) { clearTimeout(this._liveDiarTimer); this._liveDiarTimer = null; }
    if (this._liveDiarChild) { this._liveDiarKilledAtStop = true; try { this._liveDiarChild.kill('SIGKILL'); } catch {} this._liveDiarChild = null; }
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }

    // Finalize each helper: mac-native reads "stop" on stdin; whisper stops on EOF.
    // Then let it DRAIN its full backlog before we kill it. On-device transcription
    // runs behind real-time, so at stop there can be tens of seconds of buffered
    // audio still un-transcribed — force-killing here (the old flat 7.5s) is exactly
    // why the tail of a meeting went missing. Instead we watch the helper's output:
    // as long as it keeps emitting segments/logs it's still draining, so we wait.
    // We only force-kill if it goes fully SILENT for a long stretch (wedged) or
    // blows an absolute cap. ipc/meeting.js already flips the UI to a "processing"
    // state before awaiting this, so a longer, complete stop doesn't freeze anything.
    const QUIET_MS = 25000;       // no output at all for 25s ⇒ stuck, not draining
    const HARD_CAP_MS = 180000;   // absolute backstop (3 min) so stop can't hang forever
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
        else { rec.child.stdin.end(); }   // EOF → transcribe remainder + exit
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

    // Mic lines still waiting on far-end audio: none is coming now, so settle
    // them on what the gate has (its verdict, or kept if it cannot say).
    if (this._meHoldTimer) { clearTimeout(this._meHoldTimer); this._meHoldTimer = null; }
    this._drainMeHold(true);

    let segments = this._segments.slice().sort((a, b) => a.start - b.start);

    // From here on every step is guarded (_step): one that throws is skipped
    // and the transcript goes on with what the step before it had.

    // Drop mic copies of far-end speech BEFORE diarization (it needs the raw
    // Me/others labels to know which side is which). Second net behind the
    // audio-level echo gate (_gateMe): catches a twin the gate could not score.
    segments = this._step('echo dedupe', () => _dedupeEcho(segments), segments);

    // One last look for the speaking indicator over the whole meeting, so the
    // observations the repair and the naming read below are as complete as
    // they can be.
    try { this._discoveryTick(); } catch (e) { console.warn('[localMeeting] discovery at stop failed:', e.message); }
    lap('prepMs');

    // Diarize the far-end with a REAL pipeline (sherpa-onnx): a pyannote
    // segmentation model finds speaker-change boundaries → single-speaker
    // regions, TitaNet embeds each, clustering auto-detects the speaker count
    // (never hardcoded), and each "others" segment is relabelled "Speaker N" by
    // the region it overlaps most. Works for BOTH engines off the one far-end
    // PCM. Best-effort — any failure leaves the single "others" labeling.
    let diarStats = null;
    if (this._diarize && this._pcmPath) {
      try {
        const diar = await this._diarizeFromDump(segments);
        if (diar && Array.isArray(diar.segments)) {
          segments = diar.segments;   // rebuilt: far-end split at word-level speaker changes
          diarStats = { speakers: diar.speakers, regions: diar.regions, bounds: diar.bounds || null };
          // A failed final pass answered by the last live one: which, and how much of the meeting it read.
          if (diar.source) Object.assign(diarStats, { source: diar.source, coveredSec: diar.coveredSec, uncovered: diar.uncovered });
          this._voiceprints = diar.voiceprints || {};
        }
      } catch (e) { console.warn('[localMeeting] diarization skipped:', e.message); }
    }
    lap('diarizationMs');

    // The mic is a speaker on the same terms as every far-end voice: enough
    // voiced audio to found one (the diarizer's founderSec). A mic that caught
    // one fragment in the whole meeting was not a participant — it was saved as
    // an extra person. Receipts either way; fail-open without evidence.
    const mic = this._step('mic founder rule', () => unfoundedMic(segments, this._founderSec), { segments, dropped: [], voicedMs: null });
    const micSec = mic.voicedMs == null ? null : (mic.voicedMs / 1000).toFixed(2);
    if (mic.dropped.length) {
      console.log(`[localMeeting] mic founded no speaker: ${micSec}s of voice is under the ${this._founderSec}s a voice needs — ${mic.dropped.length} mic line(s) dropped: ${mic.dropped.map((s) => `"${s.text.slice(0, 40)}"`).join(', ')}`);
      segments = mic.segments;
    } else if (micSec != null) {
      console.log(`[localMeeting] mic founded its speaker (${micSec}s of voice)`);
    }

    // Real names from the meeting app's own screen (ADR 0012): the poller's
    // observations, on the far-end capture clock, voted against the diarized
    // segments. After the founder rule (a dropped mic line is not voted),
    // before the merge (which keys off the FINAL labels). One receipt line.
    const named = this._step('screen naming', () => this._nameSpeakersFromObservations(segments), { segments, names: {}, evidence: {}, receipt: null });
    segments = named.segments;
    if (named.receipt) console.log(`[localMeeting] ${named.receipt}`);
    lap('namingMs');

    // Voice profiles: name by voice what the screen did not; learn what it did.
    const voices = this._step('voice profiles', () => this._applyVoiceProfiles(segments, named.names), { segments, names: {}, learned: [], matched: {}, conflicts: [], profileCheck: {}, receipt: null });
    segments = voices.segments;
    if (voices.receipt) console.log(`[localMeeting] ${voices.receipt}`);
    lap('voiceProfilesMs');
    this._voiceStats = { matched: voices.matched, learned: voices.learned, conflicts: voices.conflicts, known: this._voiceProfiles ? this._voiceProfiles.size : 0 };

    // Voiceprints by FINAL speaker string, kept on the recorder (never in the
    // result, which goes to the server) so a user's correction in the meeting
    // view can still teach the profiles for this session's meetings.
    this.lastVoiceprints = {};
    for (const [label, print] of Object.entries(this._voiceprints || {})) {
      const final = (voices.names && voices.names[label]) || (named.names && named.names[label]) || label;
      this.lastVoiceprints[final] = print;
    }

    // The post-processing check (transcriptAudit.js): every far-end line gets a
    // confidence and the flags that lowered it; a line the screen lit under
    // another name for most of its length moves there. The profile check is
    // the voice under each screen-named label against that person's profile,
    // as measured by _applyVoiceProfiles BEFORE it taught anything.
    const audit = this._step('transcript audit', () => auditTranscript(segments, { intervals: this._observationIntervals(), profileCheck: voices.profileCheck || {} }), { segments, summary: null, receipt: null });
    segments = audit.segments;
    if (audit.receipt) console.log(`[localMeeting] ${audit.receipt}`);
    this._auditSummary = audit.summary;

    // Embeddings are large (512 floats/segment) and only needed for clustering —
    // never persist them in the transcript; the voiced count was for the rule above.
    for (const s of segments) { if (s.embedding) delete s.embedding; delete s.voicedMs; }

    // Merge same-speaker fragments into readable turns (after diarization so the
    // merge keys off the FINAL speaker labels).
    const _preMerge = segments.length;
    segments = this._step('merge', () => _mergeFragments(segments), segments);
    if (segments.length !== _preMerge) console.log(`[localMeeting] merged ${_preMerge} fragments → ${segments.length} turns`);
    lap('auditMs');
    timeline.totalMs = Date.now() - this.endedAt.getTime();

    const durationMs = this.endedAt.getTime() - (this.startedAt ? this.startedAt.getTime() : this.endedAt.getTime());
    // CLOCK RECEIPT. Both channels stamp their segments on what they believe is
    // one shared clock, and every time-based rule here (the echo gate's span,
    // the text dedup's 4 s window, the ordering) assumes they agree. They did
    // not: the native mic channel once ran 13% slow (a per-buffer sample-rate
    // converter dropping its tail — see the helper's FormatConverter), and
    // nothing said so; it was found by hand from two copies of one sentence
    // drifting apart in the log. So say so: the last time each side reached,
    // against the wall. A side that ends well short of a wall clock it was
    // speaking right up to has lost samples.
    this._step('clock receipt', () => {
      const wallSec = durationMs / 1000;
      const lastEnd = (pred) => this._segments.reduce((m, s) => (pred(s) && Number.isFinite(s.end) && s.end > m ? s.end : m), 0);
      const micEnd = lastEnd((s) => s.speaker === 'Me'), farEnd = lastEnd((s) => s.speaker !== 'Me');
      const skew = (micEnd && farEnd) ? Math.abs(micEnd - farEnd) : 0;
      // Plus the mic's own level: "mic reached 0.0s" alone cannot tell a
      // silent device from a gate that dropped every line.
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
      deepgramMinutes: 0,   // on-device → no Deepgram billing
      stats: {
        engine: this._engine, segments: segments.length, diarization: diarStats,
        speakerNames: named.names,
        observations: (this._observations && this._observations.size) ? { samples: this._observations.size, anchor: this._anchorName() } : null,
        speakerDiscovery: this._discovery ? { found: this._discovery.result || null, unavailable: this._discovery.unavailable || null, ticks: this._discovery.size, classes: this._discovery.tokenCount } : null,
        voiceProfiles: this._voiceStats,
        audit: this._auditSummary || null,
        mic: this._micSilence ? this._micSilence.summary() : null,
        // What End cost and how the clocks were joined: small, and kept in the
        // meeting's meta.json (the clock history itself goes to the bundle
        // only, replayClock()).
        timeline,
        diarizationRuns: this._diarizeRunsSummary(),
        clock: this._clockInfo(),
        // Steps that threw and were skipped (_step); null when none did.
        stepFailures: this._stepFailures.length ? this._stepFailures.map((f) => ({ ...f })) : null,
      },
    };
  }

  /** The far-end SEGMENT clock at a wall instant — the clock every "Speaker N"
   *  piece is stamped on — or null without an anchor. The poller stamps its
   *  samples on the wall clock (wallMs) because that is the only clock it has;
   *  neither engine's segment clock is the wall clock:
   *    · whisper — seconds of audio CONSUMED, which for the far end is the tee's
   *      byte position. _feed anchors {wallMs, segSec} on every far-end chunk
   *      (_farClock), so engine start latency and capture stalls are absorbed.
   *    · mac-native — the helper's process clock, epoch ≈ its spawn instant
   *      (_helperEpochWallMs). _pcmStartOffset is not involved: the vote is
   *      against SEGMENTS, not against the file-clock regions.
   *  Null → the vote falls back to the poller's own tMs (recording clock). */
  _segSecFromWall(wallMs) {
    if (!Number.isFinite(wallMs)) return null;
    if (this._engine === 'mac-native') {
      return Number.isFinite(this._helperEpochWallMs) ? (wallMs - this._helperEpochWallMs) / 1000 : null;
    }
    // The anchor in force AT that instant: the last history entry not after
    // wallMs (the first one for a sample older than the history; the live
    // anchor when the history is empty).
    const hist = this._farClocks || [];
    let c = this._farClock;
    for (let i = hist.length - 1; i >= 0; i--) { if (hist[i].wallMs <= wallMs) { c = hist[i]; break; } if (i === 0) c = hist[0]; }
    return c ? c.segSec + (wallMs - c.wallMs) / 1000 : null;
  }

  /** Which anchor _segSecFromWall is using right now, for the receipts. */
  _anchorName() {
    if (this._engine === 'mac-native') return Number.isFinite(this._helperEpochWallMs) ? 'helper-epoch' : 'none(tMs)';
    return this._farClock ? 'far-pcm' : 'none(tMs)';
  }

  /** The observed speaking intervals on the far-end segment clock — the ONE
   *  path the live tick and stop() both use, so live and saved names come
   *  from the same evidence. Empty without a log. */
  _observationIntervals() {
    if (!this._observations) return [];
    return observationIntervals(this._observations, (wallMs) => this._segSecFromWall(wallMs));
  }

  /** Stop-time naming: { segments, names, evidence, receipt }; a no-op (same
   *  segments, no receipt) when no poller ran. */
  _nameSpeakersFromObservations(segments) {
    if (!this._observations) return { segments, names: {}, evidence: {}, receipt: null };
    return nameFromObservations(segments, this._observations, { intervals: this._observationIntervals(), anchor: this._anchorName() });
  }

  /**
   * Turn the far-end "others" segments into real per-speaker turns, from the
   * captured far-end PCM, using the sherpa-onnx diarization sidecar (segmentation
   * → embedding → auto-count clustering). REBUILDS the transcript: each far-end
   * segment is split at word-level speaker changes (resegmentBySpeaker) and
   * relabelled, then re-interleaved with the mic side. Returns
   * { segments, speakers, regions }, or null to keep the original segments.
   * Best-effort: on any failure the caller keeps "others".
   *
   * The PCM is deleted in the finally, always — it is meeting audio in a temp
   * file and existed only for this pass.
   */
  async _diarizeFromDump(segments) {
    const pcmPath = this._pcmPath;
    this._pcmPath = null;
    // Flush the whisper tee so the file is complete before we read it.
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
        // Chunked: only the stretch since the last chunk is left to read; the turn cuts and the
        // count are then decided over the whole meeting's store, as a whole-file pass decides them.
        const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final', this._chunkRequest(true), { qos: 'normal' });
        if (raw && raw.length) regions = this._boundRegions(raw);
      } else if (models) {
        const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final');
        if (raw && raw.length) regions = this._boundRegions(raw);
      }
      // Nothing from the final pass: its time limit killed it, it crashed, or
      // the models are gone. The last live pass already diarized the meeting up
      // to the moment it started (_liveDiarTick keeps it), so its voices stand
      // for the lines inside the audio it read, rather than the whole far end
      // staying "others".
      const live = regions ? null : this._liveAnswer;
      if (live) {
        this._lastCentroids = live.centroids;   // the ids on its regions index these (bounds, voiceprints)
        regions = this._boundRegions(live.raw);
      }
      if (!regions || !regions.length) { console.warn('[localMeeting] diarization produced no regions — keeping "others"'); return null; }
      // REBUILD the far-end transcript: split each segment at word-level speaker
      // changes and relabel by transcript appearance. Segments with no per-word
      // times fall back to whole-segment assignment. Keep the mic ("Me") side and
      // re-interleave by time.
      const off = Number.isFinite(this._pcmStartOffset) ? this._pcmStartOffset : 0;
      // A live pass speaks only for the lines that ENDED inside the audio it
      // read. resegmentBySpeaker hands a line no region overlaps the NEAREST
      // region's voice: right for a gap inside the audio, wrong for the minutes
      // after the pass started, where the last voice it heard would take every
      // line. Those stay "others", for the screen and the 1:1 rule to name.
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
      // The bundle keeps the audio for replay (meetingDiagnostics); without a
      // bundle it is deleted here — it is meeting audio in a temp file.
      let kept = false;
      if (this._retainFarEndAudio) { try { kept = this._retainFarEndAudio(pcmPath) === true; } catch { kept = false; } }
      if (kept) console.log(`[localMeeting] far-end audio kept for troubleshooting`);
      else { try { fs.unlinkSync(pcmPath); } catch {} }
      // The chunks' store holds voiceprints: it never outlives the meeting, bundle or not.
      if (this._chunked && this._chunked.storePath) { try { fs.unlinkSync(this._chunked.storePath); } catch { /* no chunk ran */ } }
    }
  }

  /** Spawn the sherpa diarization sidecar on a PCM file; return its regions
   *  (`[{start,end,speaker}]`) or null. Shared by the final pass and the live
   *  tick (`kind`); every pass is recorded with what it cost
   *  (_recordDiarizeRun). */
  async _runDiarizeSidecar(pcmPath, models, onSpawn, kind = 'final', extra = null, { qos = null } = {}) {
    const script = _diarizeScriptPath();
    if (!script) return null;
    const nodeBin = process.env.QM_NODE_BIN || (_isPackagedApp() ? process.execPath : 'node');
    // The speaker count is self-calibrated from the audio (speaker-cluster.js,
    // ADR 0009); this threshold only drives the fixed-cut fallback
    // (QM_DIARIZE_MODE=threshold, or when the embedding extractor fails).
    const threshold = parseFloat(process.env.QM_DIARIZE_THRESHOLD || '0.7');
    // The pass costs ≈0.15–0.2× real time (segmentation dominates; the embedding
    // pass adds ~10%), so a flat 180s cap silently dropped diarization for any
    // meeting past ~20 minutes. Scale the cap with the audio: 0.6× real time
    // plus a floor, so a slow machine still finishes and a hung child still dies.
    let audioSec = 0;
    try { audioSec = fs.statSync(pcmPath).size / ((this._pcmRate || 16000) * 2); } catch {}
    // A chunk reads its own stretch, the overlap either side and the region left pending, not the
    // file; it then groups the meeting so far, which the clusterer keeps inside its deadline.
    if (extra && extra.mode === 'chunk') audioSec = _chunkAudioSec(extra, audioSec);
    const timeoutMs = Math.max(180000, Math.round(audioSec * 600) + 60000);
    this._lastChunk = null;
    const t0 = Date.now();
    let timedOut = false, exit = null;
    let ranAs = qos;   // where it ran, for the record: a background chunk off the Mac runs low
    const out = await new Promise((resolve) => {
      // qos 'background' (a chunk while the meeting runs, macOS): background QoS, which keeps it on
      // the efficiency cores with its disk reads throttled, so it never competes with the meeting
      // app or the user's work. qos 'normal' (the final chunk, which the user is waiting on): full
      // priority. Otherwise below normal, as every pass has always run.
      const opts = { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
      const bgBin = qos === 'background' && _hasTaskpolicy() ? _resolveBin(nodeBin) : null;
      if (qos === 'background' && !bgBin) ranAs = 'low';
      const child = bgBin ? spawn(TASKPOLICY, ['-b', bgBin, script], opts) : spawn(nodeBin, [script], opts);
      if (qos !== 'normal') _deprioritize(child);
      // Running passes, for childPids() (the meeting's resource samples).
      this._sidecars.set(child, kind);
      // Hand the child to the caller so a LIVE tick can be cancelled at stop —
      // otherwise its full-length inference keeps running next to the authoritative
      // pass, two heavy jobs at once exactly when the summary is being built.
      if (typeof onSpawn === 'function') { try { onSpawn(child); } catch {} }
      let buf = '', done = false, answered = false, scanned = 0, grace = null;
      const finish = (value) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(grace); this._sidecars.delete(child); resolve(value); };
      const timer = setTimeout(() => { if (!done && !answered) { timedOut = true; console.warn(`[localMeeting] diarizer timed out after ${Math.round(timeoutMs / 1000)}s (${Math.round(audioSec)}s of audio)`); try { child.kill('SIGKILL'); } catch {} } }, timeoutMs);
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        // The answer is in: the pass's work is done, whatever its process does next. Stop the clock
        // and give it a moment to exit. A replay's chunk finished in 19 s, then sat until its time
        // limit killed it with its answer unread, and End had to read the rest of the meeting.
        let nl;
        while (!answered && (nl = buf.indexOf('\n', scanned)) >= 0) {
          const line = buf.slice(scanned, nl);
          scanned = nl + 1;
          try { if (JSON.parse(line).type === 'regions') answered = true; } catch { /* a line that is not a message */ }
        }
        if (answered && !grace) {
          clearTimeout(timer);
          grace = setTimeout(() => {
            if (done) return;
            console.warn(`[localMeeting] diarizer ${kind} pass answered but had not exited ${SIDECAR_EXIT_GRACE_MS / 1000}s later — stopped it, its answer kept`);
            try { child.kill('SIGKILL'); } catch { /* it exited meanwhile */ }
          }, SIDECAR_EXIT_GRACE_MS);
        }
      });
      child.stderr.on('data', (d) => console.error(`[diarize-audio] ${d.toString().trim()}`));
      child.on('error', (e) => { exit = 'spawn-error'; console.warn('[localMeeting] diarizer spawn failed:', e.message); finish(''); });
      // 'close', not 'exit': the process has ended AND everything it wrote has been read.
      child.on('close', (code, signal) => { if (exit == null) exit = signal || code; finish(buf); });
      try {
        // budgetMs: the sidecar settles its speaker count inside the time it
        // has, rather than being killed here and returning no regions at all.
        child.stdin.end(JSON.stringify({
          pcmPath, sampleRate: this._pcmRate || 16000,
          segModel: models.segModel, embModel: models.embModel, threshold, budgetMs: timeoutMs,
          ...(extra && typeof extra === 'object' ? extra : {}),
        }));
      } catch { /* exit resolves */ }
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
        // A chunk's answer says what it read; without it, a chunk failed (_chunkStep tries again).
        this._lastChunk = msg.chunk && typeof msg.chunk === 'object' ? msg.chunk : null;
        // The bar a voice must clear to found a speaker — the clusterer's own
        // number, so the mic is judged by the same rule as the far end.
        if (Number.isFinite(Number(msg.founderSec))) this._founderSec = Number(msg.founderSec);
      } else if (msg.type === 'error') console.warn(`[localMeeting] diarizer: ${msg.error}`);
    }
    const killed = timedOut ? 'timeout' : (kind !== 'final' && this._liveDiarKilledAtStop ? 'stop' : null);
    this._recordDiarizeRun({ kind, audioSec, ms: Date.now() - t0, exit, killed, regions, usage, stats, qos: ranAs });
    return regions;
  }

  /** One diarizer pass, live or final, kept for the meeting's diagnostics:
   *  how much audio it ran on, what it cost (the sidecar's own CPU time and
   *  peak memory) and how it ended. A pass killed by its time limit used to
   *  leave nothing but "diarization produced no regions". */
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
      // …and the peak after each step: the step where it jumps set it.
      + (stats && stats.peakMB && typeof stats.peakMB === 'object' ? ` (by step: ${Object.entries(stats.peakMB).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => `${k} ${v}`).join(', ')})` : '')
      + (run.regions != null ? `, ${run.regions} regions` : ', no regions')
      + (qos === 'background' ? ' (efficiency cores)' : qos === 'normal' ? ' (full speed)' : qos === 'low' ? ' (below normal priority)' : '')
      + (killed ? ` — killed (${killed})` : ''));
    return run;
  }

  /** The passes in one object for the result's stats: the live ones in sum
   *  (they run all meeting), the final one whole. */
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

  /** The helper processes this recording is running right now, for the
   *  meeting's resource samples (resourceMonitor.js): the transcriber(s) and
   *  any diarizer pass. */
  childPids() {
    const out = [];
    for (const rec of this._procs || []) if (rec && rec.child && rec.child.pid) out.push({ role: rec.speaker ? `transcriber:${rec.speaker}` : 'transcriber', pid: rec.child.pid });
    for (const [child, kind] of this._sidecars) if (child && child.pid) out.push({ role: `diarizer:${kind}`, pid: child.pid });
    return out;
  }

  /** The anchors this meeting's clocks were joined by: what a replay of its
   *  bundle needs to put the screen's observations and the far-end audio back
   *  on the segment clock exactly (scripts/eval-speakers.js replay). */
  _clockInfo() {
    return {
      engine: this._engine || null,
      startedAtMs: this.startedAt ? this.startedAt.getTime() : null,
      helperEpochWallMs: Number.isFinite(this._helperEpochWallMs) ? this._helperEpochWallMs : null,
      pcmStartOffset: Number.isFinite(this._pcmStartOffset) ? this._pcmStartOffset : null,
      pcmRate: this._pcmRate || 16000,
    };
  }

  /** _clockInfo plus the whisper engine's wall→audio anchors, one a second:
   *  written beside the audio in the bundle (clock.json), never sent anywhere. */
  replayClock() {
    const far = Array.isArray(this._farClocks) ? this._farClocks : [];
    return { ...this._clockInfo(), farClocks: far.slice(0, MAX_FAR_CLOCKS).map((c) => [c.wallMs, +Number(c.segSec).toFixed(3)]) };
  }

  /**
   * stop()'s post-processing — diarization, the screen's naming, voice
   * profiles, the audit — run on a recorded meeting's parts, recording
   * nothing: `scripts/eval-speakers.js replay` puts a saved bundle through the
   * code the app runs. `pcmPath` is consumed like a recording's temp file
   * (deleted at the end): pass a copy. `clock` is replayClock()'s shape.
   */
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
    // Chunked: the chunks the meeting would have run, one after another, then End. A stretch that
    // fails is tried again, as the live tick tries it again, until CHUNK_MAX_FAILURES stop the chunks.
    m._chunkedOn = !!chunked;   // the path asked for, whatever the app's default
    if (chunked) {
      m._chunked = m._newChunkState();
      while ((await m._chunkStep()) || (m._chunked.failures > 0 && !m._chunked.disabled)) { /* the next stretch */ }
    }
    return m.stop();
  }

  /** Judge the poller's tiles against this recorder's voice activity. On a
   *  verdict: tell the discovery (the poller applies it to the driver and saves
   *  it), and relabel every past tick's `speaking` so the whole meeting can be
   *  named. Without a verdict after enough evidence, say so ONCE — the one
   *  line that tells a reader why every voice stayed "Speaker N". */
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

  /** Bound the far-end speaker count (lib/speakerBounds.js): phantoms with too
   *  little speech join a real voice, and the meeting app's participant list —
   *  everyone the poller saw who is not the user — caps the count. ONE step for
   *  the live tick and the stop pass, so the live view cannot disagree with the
   *  saved transcript about how many people there were. Returns the regions to
   *  hand to resegmentBySpeaker; the receipt is logged once per distinct
   *  outcome live, always at stop. */
  _boundRegions(regions, { live = false } = {}) {
    // Keep the diarizer's own id on every region through the repair and the
    // bounds (both renumber): it is the key into this._lastCentroids, and so
    // the way a FINAL label gets its voiceprint (_voiceprintsFor).
    if (Array.isArray(regions)) regions = regions.map((r) => (r && r.src == null ? { ...r, src: r.speaker } : r));
    if (!Array.isArray(regions) || regions.length < 2) return regions;
    // The screen repairs the audio's grouping first (speakerFusion.js): a
    // cluster lit under two names is split, two clusters lit under one name are
    // merged. Observed intervals are on the segment clock; regions are on the
    // PCM clock, `off` apart.
    // Both steps are guarded (_step): one that throws leaves the regions as
    // they came in, rather than the whole far end as "others".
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

  /** Names by VOICE for the labels the screen left anonymous, from the
   *  profiles, with the observed roster (everyone but the user) narrowing the
   *  candidates. { label: name }. */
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

  /** At stop: name by voice what the screen did not, and teach the profiles
   *  what the screen did name — unless the two disagree, in which case the
   *  meeting teaches nothing for that label and the receipt says so. */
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
        // Measured BEFORE any teaching, against the profile as it was: this is
        // what the transcript audit reads (voice-differs-from-profile).
        const own = profiles.find((p) => _vm.keyOf(p.name) === _vm.keyOf(screen));
        const ownDist = own ? +_vm.cosDist(_vm.l2(print.centroid), own.centroid).toFixed(3) : null;
        if (own) out.profileCheck[screen] = { distance: ownDist, n: own.n };
        if (m && m.name && _vm.keyOf(m.name) !== _vm.keyOf(screen)) {
          out.conflicts.push({ label, screen, profile: m.name, distance: m.distance });
          parts.push(`${label}: screen says "${screen}", voice says "${m.name}" (d ${m.distance}) — not learned`);
          continue;
        }
        // A voice that does not sound like the person it was named after, once
        // that person's profile has enough behind it, teaches nothing: this
        // meeting is the anomaly, and the audit flags its lines.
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
    try { vp.save(); } catch { /* the store warned */ }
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
    const { bySource, speakers, rank } = resegmentBySpeaker(others, regions, off);   // pure core, unit-tested in diarize.js
    const labels = {}, splits = {};
    for (const [seg, pieces] of bySource) {
      if (!pieces.length) continue;
      // Keyed by the raw float string — the renderer stamps data-start the same way.
      if (pieces.length === 1) labels[String(seg.start)] = pieces[0].speaker;
      else splits[String(seg.start)] = pieces.map((p) => ({ speaker: p.speaker, text: p.text, start: p.start, end: p.end }));
    }
    // Real names for the live view (ADR 0012): vote the observations so far
    // against every piece and substitute into the maps. The renderer draws
    // whatever string it is given, so nothing changes there; "Me"/"others"
    // are never candidates (nameSpeakers only ever names "Speaker N").
    let names = {};
    if (this._observations && this._observations.size > 0) {
      const all = [];
      for (const list of bySource.values()) all.push(...list);
      // …and the 1:1 rule, so the live view says what the saved transcript will.
      names = withSoleRemoteName(all, nameSpeakers(all, this._observationIntervals()).names, this._observations).names;
    }
    // …and by voice, for the labels still anonymous (voiceProfiles.js).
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

  /** LIVE diarization: while recording, periodically run the same sherpa
   *  pipeline on the far-end audio SO FAR and push updated speaker labels to the
   *  live transcript — so the recording view shows Speaker 2/3 as it goes,
   *  instead of "others" until stop. It NEVER mutates the stored segments (the
   *  authoritative relabel is at stop).
   *
   *  Cadence is ADAPTIVE, not a fixed interval: each pass re-diarizes the whole
   *  far-end audio so far, so its cost grows with the meeting (≈9s at 1min →
   *  minutes by 30min). A fixed 10s interval would run passes back-to-back on a
   *  long meeting and peg the CPU. Instead the next pass is scheduled for
   *  max(base, LIVE_BACKOFF × lastPassDuration) after the last one finishes, so
   *  the live diarizer never uses more than ~1/BACKOFF of a core no matter how
   *  long the meeting runs. Self-scheduling (setTimeout, not setInterval) also
   *  means passes can never overlap. */
  _startLiveDiarization() {
    if (!this._diarize) return;
    // Chunked (docs/adr/0026): a chunk as each whole stretch of new audio arrives (_chunkTick).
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
      if (others.length < 2) return;   // need at least two turns to tell voices apart
      if (!fs.existsSync(this._pcmPath)) return;
      if (!this._diarModels) this._diarModels = await ensureDiarizationModels();
      if (!this._diarModels || !this._recording) return;   // model download can outlast the meeting
      // The audio this pass reads: the file as it stands now. It only grows,
      // so the pass reads at least this much.
      let coveredSec = 0;
      try { coveredSec = fs.statSync(this._pcmPath).size / ((this._pcmRate || 16000) * 2); } catch { /* the pass fails the same way */ }
      const raw = await this._runDiarizeSidecar(this._pcmPath, this._diarModels, (c) => { this._liveDiarChild = c; }, 'live');
      if (!raw || !raw.length || !this._recording) return;
      // The newest answer, kept raw (the stop pass bounds it its own way) with
      // the centroids its region ids index, for a final pass that comes back
      // empty (_diarizeFromDump).
      if (coveredSec > 0) this._liveAnswer = { raw: raw.map((r) => ({ ...r })), coveredSec, centroids: this._lastCentroids };
      const regions = this._boundRegions(raw, { live: true });
      const { labels, splits, speakers } = this._labelFromRegions(others, regions);
      // Push the start-key → label / pieces maps; the renderer relabels the
      // matching lines and splits the ones that span a speaker change.
      if (Object.keys(labels).length || Object.keys(splits).length) { try { this._onRelabel({ labels, splits, speakers }); } catch {} }
    } finally {
      this._liveDiarChild = null;
      this._liveDiarBusy = false;
      // Back off proportionally to how long this pass took, so live diarization
      // stays a small fraction of a core as the meeting (and each pass) grows.
      this._scheduleLiveDiar(Math.max(this._liveDiarBase || 12000, (Date.now() - t0) * (this._liveDiarBackoff || 4)));
    }
  }

  /** This meeting's chunks (docs/adr/0026): the far-end file they read, the meeting's store beside
   *  it, how far they have committed (frontier), and the region left running there (pending). */
  _newChunkState() {
    return { pcmPath: this._pcmPath, storePath: this._pcmPath ? `${this._pcmPath}.units` : null, frontier: 0, pending: null, failures: 0, disabled: false };
  }

  /** The sidecar request for the next chunk, or for the final one at End (to the end of the file). */
  _chunkRequest(final, qos = 'normal') {
    return _chunkRequestFor(this._chunked, { final, qos });
  }

  /** The chunked live tick: a chunk if a whole one of new audio is there, then look again soon. It
   *  shares the live tick's busy flag, timer and child, so stop() cancels it the same way. */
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

  /**
   * One chunk, when the far-end file holds a whole new stretch past the frontier (and the overlap
   * after it). The sidecar adds the stretch's regions to the meeting's store and answers with the
   * meeting so far, labelled: that relabels the live view, and is the newest live answer, the
   * fallback for an End that fails (Phase 2). A stretch that fails is tried again on the next tick;
   * after CHUNK_MAX_FAILURES in a row the chunks stop, and End reads the meeting whole, as before.
   * Returns true when the frontier moved.
   */
  async _chunkStep() {
    const c = this._chunked;
    if (!c || c.disabled || !this._pcmPath) return false;
    if (c.pcmPath !== this._pcmPath) {
      // A fresh far-end file (the whisper fallback re-arms the tee): its chunks start over on it.
      if (c.storePath) { try { fs.unlinkSync(c.storePath); } catch { /* none yet */ } }
      Object.assign(c, this._newChunkState());
    }
    let fileSec = 0;
    try { fileSec = fs.statSync(this._pcmPath).size / ((this._pcmRate || 16000) * 2); } catch { return false; }
    if (fileSec < c.frontier + CHUNK_SEC + CHUNK_OVERLAP_SEC) return false;
    if (!this._diarModels) this._diarModels = await ensureDiarizationModels();
    if (!this._diarModels || !this._recording) return false;
    // On the efficiency cores while it keeps up with the meeting; at full speed when it has fallen
    // behind (and in a replay, where the whole recording is there from the start).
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
      if (Object.keys(labels).length || Object.keys(splits).length) { try { this._onRelabel({ labels, splits, speakers }); } catch { /* the view is best-effort */ } }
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

/** Surface the macOS Speech Recognition consent via the bundled helper's
 *  --request-auth mode (the prompt is attributed to the app through process
 *  responsibility). Resolves true when authorized — and true where it doesn't
 *  apply (non-mac, or whisper engine which needs no Speech TCC). */
function requestSpeechAuth() {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  const bin = _macTranscriberPath();
  if (!bin || !fs.existsSync(bin)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const child = spawn(bin, ['--request-auth'], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Generous timeout — the user may sit on the consent dialog for a while.
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(false); }, 120000);
    child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

module.exports = {
  LocalMeetingStream, localEngine, ensureWhisperModel, localSetupStatus, prepareLocal, macTranscriberPath: _macTranscriberPath, requestSpeechAuth,
  // The chunks' shape, for scripts/eval-speakers.js accept (the same numbers the app runs on).
  chunkConfig: { CHUNK_SEC, CHUNK_OVERLAP_SEC, CHUNK_POLL_MS, TASKPOLICY, chunkAudioSec: _chunkAudioSec, chunkRequest: _chunkRequestFor, endThreads: _endThreads },
};
