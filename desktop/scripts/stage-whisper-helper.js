'use strict';


const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const HELPER_SRC = path.join(__dirname, '..', 'native', 'whisper-transcriber');
const STAGE_ROOT = path.join(__dirname, '..', 'build', 'whisper-stage');
const STAGE_HELPER = path.join(STAGE_ROOT, 'whisper-transcriber');
const STAGE_MODELS = path.join(STAGE_ROOT, 'whisper-models');

const MODEL_NAME = process.env.QM_WHISPER_MODEL_NAME || 'ggml-base.en.bin';
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/' + MODEL_NAME;
const SILERO_URL = 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx';
const SILERO_NAME = 'silero_vad.onnx';
const MIN_BYTES = { [MODEL_NAME]: 20 * 1e6, [SILERO_NAME]: 0.5 * 1e6 };

const HELPER_FILES = ['transcribe.js', 'vad.js', 'embedder.js', 'segment-filters.js', 'diarize-audio.js', 'speaker-cluster.js', 'region-split.js', 'chunk-diarize.js', 'transcribeLock.js', 'package.json', 'package-lock.json'];

const REQUIRE = process.env.QM_REQUIRE_WHISPER_BUNDLE === '1';

function log(msg) { console.log(`[stage-whisper] ${msg}`); }
function die(msg) { console.error(`[stage-whisper] ERROR: ${msg}`); process.exit(1); }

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
      const wait = (e && e.retryAfterMs) || Math.min(60000, 5000 * Math.pow(2, attempt - 1));
      log(`${name}: ${e.message} — retry ${attempt}/${RETRY_MAX - 1} in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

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
  for (const k of Object.keys(env)) { if (/^npm_/i.test(k)) delete env[k]; }
  if (process.platform === 'darwin' && !env.PYTHON && fs.existsSync('/usr/bin/python3')) env.PYTHON = '/usr/bin/python3';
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
