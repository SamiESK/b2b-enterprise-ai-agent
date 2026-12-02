'use strict';


const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HELPER_SRC = path.join(__dirname, '..', 'native', 'mac-transcriber');
const STAGE_DIR = path.join(__dirname, '..', 'build', 'mac-stage', 'mac-transcriber');
const BIN_NAME = 'QuickMindTranscriber';
const ARCHES = ['arm64', 'x86_64'];
const REQUIRE = process.env.QM_REQUIRE_MAC_BUNDLE === '1';

function log(msg) { console.log(`[stage-mac] ${msg}`); }
function die(msg) { console.error(`[stage-mac] ERROR: ${msg}`); process.exit(1); }

function soft(msg) {
  if (REQUIRE) die(`${msg} (QM_REQUIRE_MAC_BUNDLE=1)`);
  log(`WARN: ${msg}`);
  log('Continuing WITHOUT the native Mac engine — macOS 26+ users fall back to the whisper');
  log('engine (download-on-first-use). Build on a macOS 26 / Xcode 26 runner, or set');
  log('QM_REQUIRE_MAC_BUNDLE=1 to make this fatal.');
  process.exit(0);
}

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: HELPER_SRC, encoding: 'utf8', ...opts });
}

const SWIFT_FLAGS = ['-Xswiftc', '-parse-as-library'];

function binPathFor(arch) {
  const r = sh('swift', ['build', '-c', 'release', '--arch', arch, ...SWIFT_FLAGS, '--show-bin-path']);
  if (r.status !== 0) return null;
  return (r.stdout || '').trim() || null;
}

function buildArch(arch) {
  log(`swift build (release, ${arch}) …`);
  const r = sh('swift', ['build', '-c', 'release', '--arch', arch, ...SWIFT_FLAGS], { stdio: 'inherit', encoding: undefined });
  if (r.status !== 0) throw new Error(`swift build failed for ${arch} (exit ${r.status})`);
  const dir = binPathFor(arch);
  const bin = dir && path.join(dir, BIN_NAME);
  if (!bin || !fs.existsSync(bin)) throw new Error(`built ${arch} but binary not found (looked in ${dir})`);
  return bin;
}

function main() {
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  const out = path.join(STAGE_DIR, BIN_NAME);

  if (process.env.QM_SKIP_MAC_BUNDLE === '1') {
    log('QM_SKIP_MAC_BUNDLE=1 — skipping. Mac falls back to whisper download-on-first-use.');
    return;
  }
  if (process.platform !== 'darwin') {
    log(`host is ${process.platform}, not darwin — cannot compile the Swift helper here.`);
    log('Staged an empty dir; build this target on a macOS runner to bundle the native engine.');
    return;
  }
  if (!fs.existsSync(path.join(HELPER_SRC, 'Package.swift'))) die(`Swift package not found at ${HELPER_SRC}`);
  if (spawnSync('swift', ['--version']).status !== 0) soft('`swift` toolchain not found on PATH (install Xcode / Command Line Tools)');

  const built = [];
  const errs = [];
  for (const arch of ARCHES) {
    try { built.push(buildArch(arch)); }
    catch (e) { errs.push(`${arch}: ${e && e.message}`); log(`WARN: ${arch} build unavailable (${e && e.message})`); }
  }
  if (built.length === 0) soft(`no architecture built successfully — ${errs.join('; ')}`);

  if (built.length >= 2 && spawnSync('lipo', ['-info', built[0]]).status === 0) {
    const r = spawnSync('lipo', ['-create', '-output', out, ...built], { stdio: 'inherit' });
    if (r.status !== 0) { log(`WARN: lipo failed (exit ${r.status}) — staging single-arch instead`); fs.copyFileSync(built[0], out); }
    else log(`universal binary staged (${built.length} arches)`);
  } else {
    fs.copyFileSync(built[0], out);
    log(`single-arch binary staged (${built.length === 1 ? 'only one arch built' : 'lipo unavailable'})`);
  }
  fs.chmodSync(out, 0o755);

  const info = spawnSync('lipo', ['-archs', out], { encoding: 'utf8' });
  log(`done → ${out}${info.status === 0 ? ` (archs: ${info.stdout.trim()})` : ''}`);
  log('NOTE: verify the nested helper is code-signed + notarized with the app (hardenedRuntime).');
}

main();
