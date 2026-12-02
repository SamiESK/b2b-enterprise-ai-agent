'use strict';


const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const NATIVE = path.join(DESKTOP, 'native', 'qm-backdrop');

if (process.platform !== 'win32' && process.platform !== 'darwin') process.exit(0);

if (process.env.QM_BACKDROP === '0') process.exit(0);

const arch = process.env.QM_BACKDROP_ARCH || process.arch;
const builtNode = path.join(NATIVE, 'prebuilds', `${process.platform}-${arch}`, 'qm_backdrop.node');

function newestSourceMtime() {
  let newest = 0;
  const consider = (p) => {
    try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch { }
  };
  consider(path.join(NATIVE, 'binding.gyp'));
  const srcDir = path.join(NATIVE, 'src');
  try {
    for (const f of fs.readdirSync(srcDir)) consider(path.join(srcDir, f));
  } catch { }
  return newest;
}

let reason = null;
let builtMtime = 0;
try {
  builtMtime = fs.statSync(builtNode).mtimeMs;
} catch {
  reason = 'the native glass module is not built yet';
}
if (!reason && newestSourceMtime() > builtMtime) {
  reason = 'the native glass source is newer than the compiled module';
}

if (!reason) process.exit(0);

console.log(`[backdrop] ${reason} — rebuilding (npm run build:backdrop). This is a one-time cost until the source changes again.`);

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = spawnSync(npmCmd, ['run', 'build:backdrop'], {
  cwd: DESKTOP,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (res.status !== 0) {
  console.warn(
    '\n[backdrop] ⚠ native rebuild FAILED — the app will start with the previous '
    + '(or no) glass. The acrylic and the Mercury morph may look stale until this '
    + 'builds. Fix the toolchain and run `npm run build:backdrop` manually:\n'
    + (process.platform === 'darwin'
      ? '  • ensure Xcode Command Line Tools are installed: xcode-select --install\n'
      : '  • ensure the Visual Studio C++ build tools are installed\n'),
  );
}

process.exit(0);
