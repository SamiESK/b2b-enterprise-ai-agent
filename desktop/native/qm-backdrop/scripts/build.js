'use strict';

/**
 * build.js — compile qm_backdrop.node against ELECTRON's headers.
 *
 * This exists so the wrong build is hard to produce. node-gyp's default is to
 * build against the local NODE headers; that binary loads fine in `node` and
 * then fails inside Electron with a NODE_MODULE_VERSION mismatch, which shows
 * up as "the backdrop silently does nothing" rather than as a build error.
 * package.json's `install` hook is a deliberate no-op for the same reason.
 *
 *   npm run build              build for the current arch
 *   npm run rebuild            clean, then build
 *   npm run clean              remove build output only
 *
 * Env:
 *   QM_SKIP_BACKDROP_BUILD=1   skip entirely (produces an app that falls back)
 *   QM_REQUIRE_BACKDROP=1      make any failure FATAL (exit 1). Set this in
 *                              release builds so a broken toolchain cannot
 *                              quietly ship an installer with no backdrop.
 *   QM_BACKDROP_ARCH=x64|arm64 override the target arch (default process.arch)
 *
 * WINDOWS AND MACOS BOTH BUILD IT. On win32 the addon is the Windows.UI
 * Composition backdrop; on darwin it is the NSVisualEffectView + CALayer mask
 * engine, and the result lands in `prebuilds/darwin-arm64/`. Every OTHER
 * platform is a no-op that exits 0 (binding.gyp makes the target `type: none`
 * there), so a Linux checkout builds and packages without a toolchain.
 *
 * This paragraph used to say macOS never built the addon — true before the mac
 * engine was productionized, and badly wrong afterwards: anyone preparing a Mac
 * release would read it and conclude `QM_REQUIRE_BACKDROP=1` was pointless.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DESKTOP = path.join(ROOT, '..', '..');
const BUILD_DIR = path.join(ROOT, 'build');

const args = process.argv.slice(2);
const CLEAN = args.includes('--clean') || args.includes('--clean-only');
const CLEAN_ONLY = args.includes('--clean-only');
const REQUIRE = process.env.QM_REQUIRE_BACKDROP === '1';

function log(msg) { console.log(`[qm-backdrop] ${msg}`); }
function warn(msg) { console.warn(`[qm-backdrop] WARNING: ${msg}`); }

/**
 * Non-fatal by default: the backdrop is cosmetic and the app has a documented
 * fallback (CSS / the existing WCA glass path), so a missing C++ toolchain on a
 * dev machine must not break `npm run build:win`. Release builds should set
 * QM_REQUIRE_BACKDROP=1 to turn that judgement around.
 */
function bail(msg) {
  if (REQUIRE) {
    console.error(`[qm-backdrop] ERROR: ${msg}`);
    process.exit(1);
  }
  warn(`${msg} — continuing without a native backdrop (the app falls back).`);
  process.exit(0);
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

if (CLEAN) {
  log(`cleaning ${BUILD_DIR}`);
  rmrf(BUILD_DIR);
  if (CLEAN_ONLY) process.exit(0);
}

// ONE MODULE, TWO PLATFORM SOURCES. src/backdrop.cpp is the Windows.UI.Composition
// implementation; src/vibrancy.mm is the NSVisualEffectView + CALayer one. They
// export an IDENTICAL N-API surface, so index.js, lib/backdrop.js, the packaging
// entries and the whole app above them are platform-neutral and exist ONCE.
//
// Writing a second module with its own index.js was the obvious move and the
// wrong one: four separate bugs in this subsystem came from two parallel copies
// of the same thing drifting apart, and a 755-line twin of the JS contract is
// that mistake at the largest scale available.
if (process.platform !== 'win32' && process.platform !== 'darwin') {
  log(`no-op on ${process.platform} (this module is Windows + macOS only)`);
  process.exit(0);
}

if (process.env.QM_SKIP_BACKDROP_BUILD === '1') {
  // A release that requires the glass cannot also skip it: the skip would
  // ship an installer with only the CSS fallback, the exact thing the gate
  // exists to stop.
  if (REQUIRE) bail('QM_SKIP_BACKDROP_BUILD=1 and QM_REQUIRE_BACKDROP=1 — a release cannot skip the backdrop');
  log('QM_SKIP_BACKDROP_BUILD=1 — skipping');
  process.exit(0);
}

// ── which Electron are we building for? ─────────────────────────────────────
// Prefer the version ACTUALLY INSTALLED in desktop/node_modules over the range
// in package.json: a "^33.0.0" range says nothing about whether 33.4.11 is what
// will run, and the ABI has to match what runs, not what was requested.
function electronVersion() {
  try {
    const p = path.join(DESKTOP, 'node_modules', 'electron', 'package.json');
    const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
    if (v) return { version: v, source: 'desktop/node_modules/electron' };
  } catch { /* fall through */ }
  try {
    const p = path.join(DESKTOP, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
    const range = (pkg.devDependencies && pkg.devDependencies.electron) ||
                  (pkg.dependencies && pkg.dependencies.electron);
    if (range) {
      const v = String(range).replace(/^[^0-9]*/, '');
      if (v) return { version: v, source: 'desktop/package.json (range)' };
    }
  } catch { /* fall through */ }
  return null;
}

const el = electronVersion();
if (!el) bail('could not determine the Electron version to build against');
log(`target Electron ${el.version} (from ${el.source})`);

const arch = process.env.QM_BACKDROP_ARCH || process.arch;
if (arch !== 'x64' && arch !== 'arm64') {
  bail(`unsupported target arch "${arch}" (expected x64 or arm64)`);
}

// ── deps ────────────────────────────────────────────────────────────────────
// node-addon-api is header-only and build-time only, so this module keeps its
// own node_modules (same pattern as native/whisper-transcriber) rather than
// polluting the app's dependency list with something the runtime never loads.
function haveAddonApi() {
  try {
    require.resolve('node-addon-api/package.json', { paths: [ROOT] });
    return true;
  } catch {
    return false;
  }
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

if (!haveAddonApi()) {
  log('node-addon-api missing — running npm install in native/qm-backdrop');
  const r = spawnSync(npmCmd, ['install', '--no-audit', '--no-fund'], {
    cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32',
  });
  if (r.status !== 0) bail('npm install failed in native/qm-backdrop');
  if (!haveAddonApi()) bail('node-addon-api still missing after npm install');
}

// ── compile ─────────────────────────────────────────────────────────────────
// --dist-url + --target are what point node-gyp at Electron's headers instead
// of the local Node's. Both are required; neither has a safe default here.
const gypArgs = [
  'rebuild',
  `--target=${el.version}`,
  '--dist-url=https://electronjs.org/headers',
  `--arch=${arch}`,
];

log(`node-gyp ${gypArgs.join(' ')}`);

function runGyp(cmd, extra) {
  return spawnSync(cmd, extra.concat(gypArgs), {
    cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32',
    env: Object.assign({}, process.env, {
      // Belt and braces: some node-gyp versions read these instead of the flags.
      npm_config_target: el.version,
      npm_config_disturl: 'https://electronjs.org/headers',
      npm_config_arch: arch,
      npm_config_runtime: 'electron',
      npm_config_build_from_source: 'true',
    }),
  });
}

// Prefer the locally installed node-gyp; fall back to npx.
let res = runGyp(npmCmd, ['exec', '--no', '--', 'node-gyp']);
if (res.status !== 0) {
  log('local node-gyp failed or was unavailable — retrying via npx');
  res = runGyp(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', 'node-gyp']);
}
if (res.status !== 0) {
  bail(process.platform === 'darwin'
    ? 'node-gyp build failed. Install the toolchain:\n  xcode-select --install'
    : 'node-gyp build failed. Install the C++ toolchain:\n' +
      '  winget install Microsoft.VisualStudio.2022.BuildTools --override ' +
      '"--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"');
}

// ── verify + stage ──────────────────────────────────────────────────────────
const built = path.join(BUILD_DIR, 'Release', 'qm_backdrop.node');
if (!fs.existsSync(built)) bail(`build reported success but ${built} is missing`);
const size = fs.statSync(built).size;
if (size < 10 * 1024) bail(`${built} is suspiciously small (${size} bytes)`);

// Copy to prebuilds/<platform>-<arch>/ — the ONE location electron-builder
// packages and index.js prefers at runtime. build/ is gitignored dev output;
// prebuilds/ is the shippable artifact, so packaging never has to know about
// node-gyp's directory layout.
//
// Keyed by platform as well as arch so the same tree holds win32-x64 and
// darwin-arm64 side by side, which is what lets ONE asarUnpack entry
// ("native/qm-backdrop/prebuilds/**") cover both installers.
const outDir = path.join(ROOT, 'prebuilds', `${process.platform}-${arch}`);
fs.mkdirSync(outDir, { recursive: true });
const staged = path.join(outDir, 'qm_backdrop.node');
fs.copyFileSync(built, staged);

log(`built ${(size / 1024).toFixed(0)} KB → ${path.relative(DESKTOP, staged)}`);
log('remember: this binary is tied to Electron ' + el.version +
    ' (ABI). Bump Electron => rebuild.');
