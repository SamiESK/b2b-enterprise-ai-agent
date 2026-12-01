#!/usr/bin/env node
'use strict';

/**
 * update-size-probe.js — what an update from one version of the app to
 * another downloads, measured with the tools a build and the updater use
 * (ADR 0042): @electron/asar, 7za with electron-builder's arguments for the
 * Windows installer's package and the Mac update zip, app-builder's blockmap,
 * and electron-updater's own download plan. Run it before changing how the
 * app is packaged.
 *
 *   node scripts/update-size-probe.js <old desktop/> <new desktop/> [--layout current|before]
 *
 * Both folders need dist-renderer/ built and server/ staged (npm run
 * build:renderer, npm run stage:server); a second version is easiest as a
 * git worktree with this node_modules linked in. The dependencies are this
 * checkout's production ones (npm ls --omit=dev). It packages the app's own
 * part (app.asar and what sits beside it); the Electron runtime and the
 * speech models are the same bytes in both versions and are skipped by any
 * update that downloads only what changed.
 *
 * --layout current   this package.json's asarUnpack and one date per file
 *                    (lib/bundleTimes.js), as a build does today
 * --layout before    the dependencies inside app.asar and fresh dates (before ADR 0042)
 *
 * Measured on 1.0.16 → 1.0.17: before, Windows 35.9 MB and Mac 46.0 MB to
 * download; current, 6.7–6.9 MB and 6.4–9.4 MB (the Mac's share of the
 * one entry that changes, app.asar, varies from build to build).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const D = path.join(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(D, 'package.json'), 'utf8'));
const asar = require(path.join(D, 'node_modules/@electron/asar'));
const glob = require(path.join(D, 'node_modules/glob'));
const { fixTimes } = require('../lib/bundleTimes');
const { computeOperations } = require(path.join(D, 'node_modules/electron-updater/out/differentialDownloader/downloadPlanBuilder.js'));

const BIN = process.platform === 'darwin'
  ? { seven: `node_modules/7zip-bin/mac/${process.arch}/7za`, ab: `node_modules/app-builder-bin/mac/app-builder_${process.arch === 'arm64' ? 'arm64' : 'amd64'}` }
  : { seven: 'node_modules/7zip-bin/linux/x64/7za', ab: 'node_modules/app-builder-bin/linux/x64/app-builder' };
const SEVEN = path.join(D, BIN.seven);
const AB = path.join(D, BIN.ab);
// npm unpacks 7zip-bin's binaries without their executable bit; electron-builder
// sets it on its own copy before it zips (builder-util getPath7za), and so does this.
for (const bin of [SEVEN, AB]) { try { fs.chmodSync(bin, 0o755); } catch { /* the run says what is missing */ } }
const BEFORE = ['node_modules/koffi/**', 'node_modules/uiohook-napi/**', 'native/qm-backdrop/prebuilds/**', 'mcp/**', 'node_modules/electron-liquid-glass/prebuilds/**'];
const MB = (n) => (n / 1048576).toFixed(1) + ' MB';

function dependencyFiles() {
  const out = execFileSync('npm', ['ls', '--omit=dev', '--parseable', '--all'], { cwd: D, encoding: 'utf8', maxBuffer: 64 << 20 });
  const dirs = out.split('\n').slice(1).filter(Boolean);
  const files = new Set();
  const skipTop = /^(test|tests|__tests__|example|examples|powered-test|\.bin|\.github)$/i;
  const skipFile = /^(readme(\.md)?|changelog(\.md)?|history\.md|\.DS_Store|\.npmignore|\.gitignore|\.editorconfig|\.travis\.yml|appveyor\.yml)$/i;
  for (const dir of dirs) {
    const walk = (d, depth) => {
      for (const n of fs.readdirSync(d).sort()) {
        const p = path.join(d, n);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) { if (n !== 'node_modules' && !(depth === 0 && skipTop.test(n))) walk(p, depth + 1); }
        else if (st.isFile() && !skipFile.test(n) && !n.endsWith('.d.ts')) files.add(path.relative(D, p));
      }
    };
    walk(dir, 0);
  }
  return [...files].sort();
}

function appFiles(desktop) {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));
  const out = new Set();
  for (const pat of pkg.build.files) if (!pat.startsWith('node_modules')) for (const f of glob.sync(pat, { cwd: desktop, nodir: true })) out.add(f);
  return [...out].sort();
}

async function build(desktop, deps, layout, work) {
  const stage = path.join(work, 'stage');
  const link = (from, rel) => { const to = path.join(stage, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to); } };
  const app = appFiles(desktop);
  for (const f of app) link(path.join(desktop, f), f);
  for (const f of deps) link(path.join(D, f), f);
  const res = path.join(work, 'appdir', 'resources');
  fs.mkdirSync(res, { recursive: true });
  const dirs = (layout === 'before' ? BEFORE : PKG.build.asarUnpack).map((g) => g.replace(/\/\*\*$/, ''));
  // electron-builder writes the app's own files first, then the dependencies.
  await asar.createPackageFromFiles(stage, path.join(res, 'app.asar'), [...app, ...deps].map((f) => path.join(stage, f)), undefined,
    { unpackDir: '{' + dirs.flatMap((d) => [d, d + '/**']).join(',') + '}' });
  fs.rmSync(stage, { recursive: true, force: true });
  const appdir = path.join(work, 'appdir');
  if (layout !== 'before') await fixTimes(appdir);
  execFileSync(SEVEN, ['a', '-bd', '-mx=9', '-md=1m', '-mtc=off', '-ms=off', '-mhc=off', '-mtm=off', '-mta=off', path.join(work, 'win.7z'), '.'], { cwd: appdir, stdio: 'ignore' });
  execFileSync(SEVEN, ['a', '-bd', '-mx=7', '-mtc=off', '-mm=Deflate', '-mcu', path.join(work, 'mac.zip'), '.'], { cwd: appdir, stdio: 'ignore' });
  for (const a of ['win.7z', 'mac.zip']) execFileSync(AB, ['blockmap', '-i', path.join(work, a), '-o', path.join(work, a + '.blockmap')], { stdio: 'ignore' });
}

function toDownload(oldDir, newDir, archive) {
  const bm = (dir) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, archive + '.blockmap'))).toString());
  const quiet = { info() {}, warn() {}, debug() {} };
  return computeOperations(bm(oldDir), bm(newDir), quiet).filter((o) => o.kind === 1).reduce((s, o) => s + (o.end - o.start), 0);
}

async function main() {
  const args = process.argv.slice(2);
  const layout = args.includes('--layout') ? args[args.indexOf('--layout') + 1] : 'current';
  const [oldDir, newDir] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--layout').map((p) => path.resolve(p));
  if (!oldDir || !newDir || !['current', 'before'].includes(layout)) {
    console.error('usage: node scripts/update-size-probe.js <old desktop/> <new desktop/> [--layout current|before]');
    process.exit(2);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-update-size-'));
  try {
    const deps = dependencyFiles();
    const [a, b] = [path.join(tmp, 'old'), path.join(tmp, 'new')];
    await build(oldDir, deps, layout, a);
    await build(newDir, deps, layout, b);
    console.log(`layout: ${layout} (${deps.length} dependency files)`);
    for (const archive of ['win.7z', 'mac.zip']) {
      const full = fs.statSync(path.join(b, archive)).size;
      const down = toDownload(a, b, archive);
      console.log(`${archive === 'win.7z' ? 'Windows' : 'Mac    '}  the app's part ${MB(full).padStart(9)}   to download ${MB(down).padStart(9)} (${Math.round(down / full * 100)}%)`);
    }
  } finally {
    // QM_KEEP_TMP=1 keeps both builds (appdir, archives, blockmaps) to look into.
    if (process.env.QM_KEEP_TMP) console.log(`kept: ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
