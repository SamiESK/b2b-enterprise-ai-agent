'use strict';

/**
 * build-backdrop-if-stale.js — rebuild the native glass module ONLY when its
 * source is newer than the compiled binary. Runs at the front of `npm start`.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * The whole app is driven by `npm start`, which builds the RENDERER (vite) and
 * runs the MAIN process JS fresh every time — so every JS change is live on the
 * next start. The one thing it does NOT rebuild is the native addon
 * (`native/qm-backdrop/prebuilds/<platform>-<arch>/qm_backdrop.node`), the
 * compiled C++ that actually paints the acrylic and runs the Mercury mask
 * animation.
 *
 * That binary is `.gitignore`d — it is a build artifact, not source — so
 * `git pull` never updates it either. The result was a genuine trap: you pull a
 * change to `vibrancy.mm`/`backdrop.cpp`, run `npm start`, and see NOTHING new,
 * because you are still running the `.node` you compiled weeks ago. The only
 * ways out were to remember `npm run build:backdrop` by hand, or — as one person
 * actually did — delete the repo and clone it fresh, which forced a rebuild and
 * "magically" produced the new animation and glass.
 *
 * So: compare mtimes. If any source file (src/*, binding.gyp) is newer than the
 * built `.node`, or the `.node` is missing, rebuild it before the app launches.
 * Otherwise do nothing — a native build is ~10-30s and must not tax every start.
 *
 * ── FAILS SOFT, ALWAYS ──────────────────────────────────────────────────────
 * A broken toolchain (no Xcode CLT, a node-gyp hiccup) must NEVER stop the app
 * from starting — the glass degrades to the opaque fallback and the app is fully
 * usable without it. So a failed rebuild prints a loud, actionable warning and
 * exits 0. The one thing worse than stale glass is an app that will not launch.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const NATIVE = path.join(DESKTOP, 'native', 'qm-backdrop');

// The module is Windows + macOS only; binding.gyp makes it a no-op elsewhere,
// so there is nothing to build or check on Linux/other.
if (process.platform !== 'win32' && process.platform !== 'darwin') process.exit(0);

// Honour the same kill switch the runtime does — if the user forces the old WCA
// path there is no reason to compile the module they have opted out of.
if (process.env.QM_BACKDROP === '0') process.exit(0);

const arch = process.env.QM_BACKDROP_ARCH || process.arch;
const builtNode = path.join(NATIVE, 'prebuilds', `${process.platform}-${arch}`, 'qm_backdrop.node');

/** Newest mtime among the addon's actual inputs. */
function newestSourceMtime() {
  let newest = 0;
  const consider = (p) => {
    try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch { /* absent — ignore */ }
  };
  consider(path.join(NATIVE, 'binding.gyp'));
  const srcDir = path.join(NATIVE, 'src');
  try {
    for (const f of fs.readdirSync(srcDir)) consider(path.join(srcDir, f));
  } catch { /* no src dir — nothing to compare, treat as not-stale */ }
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

if (!reason) process.exit(0);   // up to date — the common path, silent and fast

console.log(`[backdrop] ${reason} — rebuilding (npm run build:backdrop). This is a one-time cost until the source changes again.`);

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = spawnSync(npmCmd, ['run', 'build:backdrop'], {
  cwd: DESKTOP,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (res.status !== 0) {
  // FAIL SOFT. A usable app with old/no glass beats an app that will not start.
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
