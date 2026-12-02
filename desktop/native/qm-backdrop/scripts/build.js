'use strict';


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

function bail(msg) {
  if (REQUIRE) {
    console.error(`[qm-backdrop] ERROR: ${msg}`);
    process.exit(1);
  }
  warn(`${msg} — continuing without a native backdrop (the app falls back).`);
  process.exit(0);
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { }
}

if (CLEAN) {
  log(`cleaning ${BUILD_DIR}`);
  rmrf(BUILD_DIR);
  if (CLEAN_ONLY) process.exit(0);
}

if (process.platform !== 'win32' && process.platform !== 'darwin') {
  log(`no-op on ${process.platform} (this module is Windows + macOS only)`);
  process.exit(0);
}

if (process.env.QM_SKIP_BACKDROP_BUILD === '1') {
  if (REQUIRE) bail('QM_SKIP_BACKDROP_BUILD=1 and QM_REQUIRE_BACKDROP=1 — a release cannot skip the backdrop');
  log('QM_SKIP_BACKDROP_BUILD=1 — skipping');
  process.exit(0);
}

function electronVersion() {
  try {
    const p = path.join(DESKTOP, 'node_modules', 'electron', 'package.json');
    const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
    if (v) return { version: v, source: 'desktop/node_modules/electron' };
  } catch { }
  try {
    const p = path.join(DESKTOP, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
    const range = (pkg.devDependencies && pkg.devDependencies.electron) ||
                  (pkg.dependencies && pkg.dependencies.electron);
    if (range) {
      const v = String(range).replace(/^[^0-9]*/, '');
      if (v) return { version: v, source: 'desktop/package.json (range)' };
    }
  } catch { }
  return null;
}

const el = electronVersion();
if (!el) bail('could not determine the Electron version to build against');
log(`target Electron ${el.version} (from ${el.source})`);

const arch = process.env.QM_BACKDROP_ARCH || process.arch;
if (arch !== 'x64' && arch !== 'arm64') {
  bail(`unsupported target arch "${arch}" (expected x64 or arm64)`);
}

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
      npm_config_target: el.version,
      npm_config_disturl: 'https://electronjs.org/headers',
      npm_config_arch: arch,
      npm_config_runtime: 'electron',
      npm_config_build_from_source: 'true',
    }),
  });
}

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

const built = path.join(BUILD_DIR, 'Release', 'qm_backdrop.node');
if (!fs.existsSync(built)) bail(`build reported success but ${built} is missing`);
const size = fs.statSync(built).size;
if (size < 10 * 1024) bail(`${built} is suspiciously small (${size} bytes)`);

const outDir = path.join(ROOT, 'prebuilds', `${process.platform}-${arch}`);
fs.mkdirSync(outDir, { recursive: true });
const staged = path.join(outDir, 'qm_backdrop.node');
fs.copyFileSync(built, staged);

log(`built ${(size / 1024).toFixed(0)} KB → ${path.relative(DESKTOP, staged)}`);
log('remember: this binary is tied to Electron ' + el.version +
    ' (ABI). Bump Electron => rebuild.');
