'use strict';

/**
 * stage-whisper-helper.js — provision the on-device ("Local") meeting engine so
 * electron-builder can BUNDLE it into the installer. After this runs, a fresh
 * install is "primed and ready": local transcription works with zero download.
 *
 * What it stages into desktop/build/whisper-stage/ (gitignored, → resources/):
 *   whisper-transcriber/   the helper source + its node_modules (native addons)
 *   whisper-models/        the ggml speech model + Silero VAD model
 *
 * electron-builder copies both to the app's resources dir; at runtime
 * lib/localMeetingStream.js resolves them there first (see _bundledModelDir /
 * _resolveModelFile / _whisperScriptPath).
 *
 * ┌─ IMPORTANT: NATIVE MODULES ARE PER-PLATFORM ──────────────────────────────┐
 * │ `npm install` here fetches prebuilt native binaries (onnxruntime-node,     │
 * │ smart-whisper) for the HOST OS/arch only. So build each target on its own  │
 * │ OS runner: run `npm run build:win` on Windows, `build:mac` on macOS.       │
 * │ A single machine CANNOT correctly bundle the other platform's binaries —   │
 * │ don't ship a cross-built installer. The model files are platform-neutral.  │
 * └───────────────────────────────────────────────────────────────────────────┘
 *
 * Idempotent: skips the model download when already staged, and skips the helper
 * npm install when node_modules already looks complete. Fails LOUD (non-zero
 * exit) if it can't produce a complete bundle — better a failed build than a
 * shipped installer whose "Local" engine silently doesn't work.
 *
 * Skip entirely with QM_SKIP_WHISPER_BUNDLE=1 (produces a smaller installer that
 * falls back to download-on-first-use — the pre-bundling behavior).
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const HELPER_SRC = path.join(__dirname, '..', 'native', 'whisper-transcriber');
const STAGE_ROOT = path.join(__dirname, '..', 'build', 'whisper-stage');
const STAGE_HELPER = path.join(STAGE_ROOT, 'whisper-transcriber');
const STAGE_MODELS = path.join(STAGE_ROOT, 'whisper-models');

// Keep this in sync with lib/localMeetingStream.js: the shipped default model
// and the Silero VAD source. (The helper's modules are not listed here — they
// come from native/whisper-transcriber/package.json, see moduleProblems.)
const MODEL_NAME = process.env.QM_WHISPER_MODEL_NAME || 'ggml-base.en.bin';
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/' + MODEL_NAME;
const SILERO_URL = 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx';
const SILERO_NAME = 'silero_vad.onnx';
// Sanity floors so a truncated/HTML-error download never ships as a "model".
const MIN_BYTES = { [MODEL_NAME]: 20 * 1e6, [SILERO_NAME]: 0.5 * 1e6 };

// diarize-audio.js + speaker-cluster.js are the diarization sidecar (resolved
// from resources/whisper-transcriber in a packaged app — see
// lib/localMeetingStream.js _diarizeScriptPath); without them a shipped build
// silently has no speaker labels.
// Every file the sidecars `require('./…')` must be here, or the packaged helper
// dies on load and the installed app has no Local engine (segment-filters.js
// was missing for two releases; a test now derives the list from the requires).
// package-lock.json is in this list ON PURPOSE, and it is the difference between
// `npm ci` and `npm install` below. Without it the staged tree resolves the
// ranges in package.json FRESH at build time, so the installer's native modules
// are whatever npm felt like that day — while a developer's tree stays on the
// lock. That is not a hypothetical class of bug here: the onnxruntimeNote in
// native/whisper-transcriber/package.json documents a shipped crash caused by
// exactly one such divergence, and diagnosing the next one means comparing two
// trees you no longer have.
const HELPER_FILES = ['transcribe.js', 'vad.js', 'embedder.js', 'segment-filters.js', 'diarize-audio.js', 'speaker-cluster.js', 'region-split.js', 'chunk-diarize.js', 'transcribeLock.js', 'package.json', 'package-lock.json'];

const REQUIRE = process.env.QM_REQUIRE_WHISPER_BUNDLE === '1';

function log(msg) { console.log(`[stage-whisper] ${msg}`); }
function die(msg) { console.error(`[stage-whisper] ERROR: ${msg}`); process.exit(1); }

/**
 * Toolchain/compile limitation → fatal only under QM_REQUIRE_WHISPER_BUNDLE.
 * Otherwise WARN, wipe the stage so no half-built bundle ships, and continue —
 * the installer builds without the bundled Local engine (Windows meetings then
 * need the Deepgram toggle until the compile is fixed). smart-whisper builds
 * whisper.cpp from C++ source (node-gyp), so this needs a working MSVC toolchain
 * the runner's node-gyp actually recognizes.
 */
function soft(msg) {
  if (REQUIRE) die(`${msg} (QM_REQUIRE_WHISPER_BUNDLE=1)`);
  log(`WARN: ${msg}`);
  try { fs.rmSync(STAGE_ROOT, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(STAGE_HELPER, { recursive: true });
  fs.mkdirSync(STAGE_MODELS, { recursive: true });
  log('Wiped the whisper stage (empty) so no broken bundle ships. Build continues');
  log('WITHOUT the on-device engine bundled — set QM_REQUIRE_WHISPER_BUNDLE=1 to make this fatal.');
  process.exit(0);
}

/**
 * Download with retry. HuggingFace rate-limits shared CI egress hard, and a
 * single 429 used to fail the entire Windows publish (no retry existed at all).
 * Retries 429/5xx and network errors with exponential backoff, honouring the
 * Retry-After header when the server sends one. 4xx other than 429 fail fast —
 * those don't get better by asking again.
 */
const RETRY_MAX = parseInt(process.env.QM_WHISPER_RETRIES || '', 10) || 5;
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function downloadWithRetry(url, dest, name) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRY_MAX; attempt++) {
    try {
      return await download(url, dest);
    } catch (e) {
      lastErr = e;
      const status = e && e.statusCode;
      const retryable = !status || status === 429 || (status >= 500 && status < 600);
      if (!retryable || attempt === RETRY_MAX) break;
      // Retry-After (seconds) when provided, else exponential backoff 5/10/20/40s.
      const wait = (e && e.retryAfterMs) || Math.min(60000, 5000 * Math.pow(2, attempt - 1));
      log(`${name}: ${e.message} — retry ${attempt}/${RETRY_MAX - 1} in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

/** Download url→dest following HuggingFace's CDN redirects. Rejects on !200. */
function download(url, dest) {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.part';
    https.get(url, { headers: { 'User-Agent': 'QuickMind-build' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return download(res.headers.location, dest).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        const err = new Error(`HTTP ${res.statusCode} for ${url}`);
        err.statusCode = res.statusCode;
        const ra = parseInt(res.headers['retry-after'] || '', 10);
        if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = Math.min(60000, ra * 1000);
        return reject(err);
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let got = 0, lastPct = -1;
      const out = fs.createWriteStream(tmp);
      res.on('data', (c) => {
        got += c.length;
        if (total) { const p = Math.floor((got / total) * 100); if (p !== lastPct && p % 10 === 0) { lastPct = p; process.stdout.write(`\r[stage-whisper] ${path.basename(dest)} ${p}%`); } }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => { process.stdout.write('\n'); try { fs.renameSync(tmp, dest); resolve(dest); } catch (e) { reject(e); } }));
      out.on('error', (e) => { try { fs.unlinkSync(tmp); } catch {} reject(e); });
    }).on('error', (e) => { try { fs.unlinkSync(tmp); } catch {} reject(e); });
  });
}

async function ensureModel(name, url) {
  const dest = path.join(STAGE_MODELS, name);
  const floor = MIN_BYTES[name] || 0;
  if (fs.existsSync(dest) && fs.statSync(dest).size >= floor) { log(`model ${name} already staged (${(fs.statSync(dest).size / 1e6).toFixed(0)} MB)`); return; }
  log(`downloading ${name} …`);
  await downloadWithRetry(url, dest, name);
  const size = fs.statSync(dest).size;
  if (size < floor) die(`${name} is only ${size} bytes (< ${floor}) — download looks corrupt`);
  log(`model ${name} staged (${(size / 1e6).toFixed(0)} MB)`);
}

function stageHelperSource() {
  fs.mkdirSync(STAGE_HELPER, { recursive: true });
  for (const f of HELPER_FILES) {
    const src = path.join(HELPER_SRC, f);
    if (!fs.existsSync(src)) die(`helper source missing: ${src}`);
    fs.copyFileSync(src, path.join(STAGE_HELPER, f));
  }
  log(`helper source staged (${HELPER_FILES.join(', ')})`);
}

/**
 * Is the staged node_modules the tree the helper's package.json asks for?
 *
 * Ask npm, not a hand-kept list. This used to check that three named dirs
 * existed, and a stage installed before diarization existed passed it: it had
 * those three, so `npm install` was skipped, and the bundle went out with no
 * sherpa-onnx-node at all and onnxruntime-node 1.29 beside transformers' 1.24.3
 * pin — the two-ORT crash the helper package.json warns about. Nothing failed:
 * the stage scripts soft-fail, and a missing module only shows up as "no
 * speaker labels" in the installed app. `npm ls` reads package.json and reports
 * every missing, wrong-version or extraneous package, so a dependency bump in
 * native/whisper-transcriber/package.json is enough to force the reinstall.
 * Returns the list of problems (empty = complete).
 */
function moduleProblems() {
  const nm = path.join(STAGE_HELPER, 'node_modules');
  if (!fs.existsSync(nm)) return ['node_modules missing'];
  const r = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['ls', '--omit=dev', '--json'],
    { cwd: STAGE_HELPER, encoding: 'utf8', shell: process.platform === 'win32' }
  );
  let problems;
  try { problems = JSON.parse(r.stdout || '{}').problems || []; }
  catch { problems = [`npm ls unreadable (exit ${r.status})`]; }
  if (r.status !== 0 && problems.length === 0) problems.push(`npm ls exit ${r.status}`);
  // A satisfied tree isn't enough: a failed native build leaves smart-whisper
  // extracted but addon-less. Never stage (or skip-reinstall over) a bundle
  // whose compiled addon doesn't exist.
  if (!fs.existsSync(path.join(nm, 'smart-whisper', 'build', 'Release', 'smart-whisper.node'))) problems.push('smart-whisper addon not built');
  return problems;
}

function installHelperDeps() {
  const before = moduleProblems();
  if (before.length === 0) { log('helper node_modules already complete — skipping npm install'); return; }
  log(`helper node_modules incomplete: ${before.join('; ')}`);
  log(`installing helper deps for ${process.platform}-${process.arch} (prebuilt native binaries) …`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Scrub inherited npm config (this script usually runs under `npm run`,
  // which exports its whole config as npm_config_* — an inherited
  // ignore_scripts silently skips the native build; see localMeetingStream).
  for (const k of Object.keys(env)) { if (/^npm_/i.test(k)) delete env[k]; }
  // node-gyp picks the first python3 on PATH — on Macs with a broken Homebrew
  // Python (3.14's pyexpat ImportError killed gyp-mac-tool in the field), pin
  // it to the system interpreter, which always works with Xcode/CLT.
  if (process.platform === 'darwin' && !env.PYTHON && fs.existsSync('/usr/bin/python3')) env.PYTHON = '/usr/bin/python3';
  // `ci` WHEN THERE IS A LOCK, and there now always is (HELPER_FILES stages it).
  // `install` re-resolves the ranges in package.json, so the shipped native tree
  // could differ from the one every developer runs — with no record of how. `ci`
  // installs the lock exactly, which makes the installer's helper reproducible
  // and makes "works in dev, crashes packaged" a question about the code rather
  // than about which versions each tree happened to get.
  //
  // Fall back to `install` if the lock is somehow absent, rather than failing the
  // whole build: a stage without a lock is worse than a stage that drifts.
  const hasLock = fs.existsSync(path.join(STAGE_HELPER, 'package-lock.json'));
  const cmd = hasLock
    ? ['ci', '--omit=dev', '--no-audit', '--no-fund']
    : ['install', '--omit=dev', '--no-audit', '--no-fund'];
  if (!hasLock) log('WARN: no package-lock.json staged — falling back to `npm install` (versions may drift from dev)');
  const r = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    cmd,
    { cwd: STAGE_HELPER, stdio: 'inherit', shell: process.platform === 'win32', env }
  );
  if (r.status !== 0) throw new Error(`npm ${cmd[0]} failed in ${STAGE_HELPER} (exit ${r.status}) — smart-whisper's node-gyp compile needs a recognized MSVC/Xcode toolchain${hasLock ? ', or package-lock.json is out of sync with package.json (npm ci refuses to reconcile)' : ''}`);
  const after = moduleProblems();
  if (after.length) throw new Error(`npm install finished but the helper tree is still not what package.json asks for: ${after.join('; ')}`);
  log('helper native dependencies installed');
}

async function main() {
  if (process.env.QM_SKIP_WHISPER_BUNDLE === '1') {
    log('QM_SKIP_WHISPER_BUNDLE=1 — skipping. Installer will fall back to download-on-first-use.');
    // Still create empty dirs so electron-builder extraResources `from` paths exist.
    fs.mkdirSync(STAGE_HELPER, { recursive: true });
    fs.mkdirSync(STAGE_MODELS, { recursive: true });
    return;
  }
  fs.mkdirSync(STAGE_MODELS, { recursive: true });
  try {
    stageHelperSource();
    installHelperDeps();
    await ensureModel(MODEL_NAME, MODEL_URL);
    await ensureModel(SILERO_NAME, SILERO_URL);
  } catch (e) {
    soft(e && e.message ? e.message : String(e));
    return;
  }
  log(`done → ${STAGE_ROOT}`);
  log(`bundle: model=${MODEL_NAME}, platform=${process.platform}-${process.arch}`);
}

main().catch((e) => soft(e && e.message ? e.message : String(e)));
