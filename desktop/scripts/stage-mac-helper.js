'use strict';

/**
 * stage-mac-helper.js — compile the macOS "Local" engine (Apple SpeechAnalyzer)
 * and stage it so electron-builder BUNDLES it into the Mac installer. After this
 * runs, a fresh macOS 26+ install transcribes meetings on-device with zero
 * download — no whisper model, no per-minute cost, Apple-native accuracy.
 *
 * Stages into desktop/build/mac-stage/mac-transcriber/QuickMindTranscriber
 * (gitignored, → resources/mac-transcriber/). At runtime
 * lib/localMeetingStream.js resolves it via _macTranscriberPath() and
 * localEngine() returns 'mac-native' on macOS 26+.
 *
 * Universal binary: builds arm64 + x86_64 and lipo-merges them, so the helper
 * itself runs on Apple Silicon and Intel alike.
 *
 * NOTE THAT THE INSTALLER AROUND IT IS ARM64-ONLY. `build:mac` passes
 * `--mac --arm64` and package.json's `mac.target` declares `arch: ["arm64"]`
 * for both dmg and zip, so the x86_64 half of this lipo currently ships nowhere
 * — it is built, merged, and then packaged into an Apple-Silicon-only app.
 * Harmless (a universal binary runs fine on arm64) but wasted, and Intel Macs
 * get no installer at all. Add `--x64` to both if that changes.
 *
 * SOFT-FAIL by default. The helper targets `platforms: [.macOS("26.0")]` and uses
 * SpeechAnalyzer, so it only compiles with the macOS 26 SDK (Xcode 26). GitHub's
 * macos-latest runner lags that, so if the toolchain/SDK can't build it we WARN,
 * stage nothing, and let the build continue — the Mac installer still ships and
 * macOS 26+ users fall back to the whisper engine (download-on-first-use). Set
 * QM_REQUIRE_MAC_BUNDLE=1 (on a runner that HAS Xcode 26) to make failure fatal
 * so a release can't silently omit the native engine.
 *
 * macOS-only (SwiftPM + lipo). No-ops on other hosts. Skip with
 * QM_SKIP_MAC_BUNDLE=1.
 */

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

/** Toolchain/SDK limitation → fatal only under QM_REQUIRE_MAC_BUNDLE, else warn+continue. */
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

// -parse-as-library: the entry point lives in main.swift with an @main
// attribute; Swift treats a file named main.swift as top-level code, and
// Swift 6 hard-errors on that combination unless the module parses as a
// library. (Renaming the file would also work; the flag is less churn.)
const SWIFT_FLAGS = ['-Xswiftc', '-parse-as-library'];

/** `swift build --show-bin-path` for one arch → the release bin dir, or null. */
function binPathFor(arch) {
  const r = sh('swift', ['build', '-c', 'release', '--arch', arch, ...SWIFT_FLAGS, '--show-bin-path']);
  if (r.status !== 0) return null;
  return (r.stdout || '').trim() || null;
}

/** Build one arch. Throws on failure so the caller can decide soft vs hard. */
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

  // Build each arch, then lipo into a universal binary. A single arch failing is
  // tolerated (we ship what built); ALL arches failing is the SDK-too-old case.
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
