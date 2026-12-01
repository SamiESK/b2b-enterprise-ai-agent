import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * "It feels like when I am downloading the new update, it's like I'm
 * downloading the entire app again, not just the updates" (2026-11-06).
 *
 * electron-builder writes the app's own files first in app.asar and every
 * dependency after them, and the update compresses app.asar as one stream.
 * Any change to our code moved every byte behind it, so the whole compressed
 * archive came down with every update: 36 MB on Windows and 46 MB on a Mac
 * for 1.0.16 → 1.0.17, whose code changed by well under 1 MB. ADR 0042: the
 * dependencies live outside app.asar (asarUnpack node_modules/**), and on a
 * Mac every file in the app gets one date (lib/bundleTimes.js), since the
 * Mac update is a zip that records each file's date.
 *
 * The middle test runs the real tools on a small app, as a build and the
 * updater do: @electron/asar, 7za with electron-builder's arguments,
 * app-builder's blockmap and electron-updater's own download plan.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const PKG = JSON.parse(fs.readFileSync(path.join(D, 'package.json'), 'utf8'));
const { fixTimes, FIXED } = req(path.join(D, 'lib/bundleTimes.js'));

describe('where the dependencies live', () => {
  it('outside app.asar, in QuickMind\'s build and in every company\'s', () => {
    expect(PKG.build.asarUnpack).toContain('node_modules/**');
    const { companyConfig } = req(path.join(D, 'scripts/company-build.js'));
    const company = companyConfig(PKG.build, { companyId: '6725b9b7-02c1-499c-ae2c-76acb959a0d9', name: 'GOFSCO' });
    expect(company.asarUnpack).toContain('node_modules/**');
    expect(company.afterSign).toBe('scripts/notarize.js');
    expect(company.mac.signIgnore).toEqual(PKG.build.mac.signIgnore);
  });

  it('the Mac app gets one date after notarization staples it, signed or not', () => {
    expect(PKG.build.afterSign).toBe('scripts/notarize.js');
  });

  it('the Mac build signs the native code that moved out, not the ~650 data files beside it', () => {
    // Signing each data file one by one asks Apple's timestamp server each
    // time; the app's own signature seals them anyway.
    const ignore = [].concat(PKG.build.mac.signIgnore).map((r) => new RegExp(r));
    const skipped = (p) => ignore.some((r) => r.test(p));
    const nm = '/b/mac-arm64/Acme.app/Contents/Resources/app.asar.unpacked/node_modules/';
    for (const f of ['pdfjs-dist/cmaps/78-EUC-H.bcmap', 'pdf-parse/lib/pdf.js/v2.0.550/build/cmaps/GB-H.bcmap', 'pdfkit/js/data/Helvetica.afm',
      'pdfjs-dist/standard_fonts/FoxitDingbats.pfb', 'fontkit/data.trie', 'koffi/build/koffi/win32_x64/koffi.lib', 'koffi/build/koffi/win32_x64/koffi.exp',
      'jszip/.jekyll-metadata', 'pdfjs-dist/legacy/web/images/loading-icon.gif', 'pdfjs-dist/build/openjpeg.wasm']) {
      expect(skipped(nm + f), f).toBe(true);
    }
    for (const f of ['koffi/build/koffi/darwin_arm64/koffi.node', '@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node',
      'uiohook-napi/prebuilds/darwin-arm64/node.napi.node', 'some-native/lib/libthing.dylib', 'some-native/bin/helper']) {
      expect(skipped(nm + f), f).toBe(false);
    }
    for (const p of ['/b/Acme.app/Contents/Resources/mac-transcriber', '/b/Acme.app/Contents/Resources/app.asar', '/b/Acme.app/Contents/MacOS/Acme']) {
      expect(skipped(p), p).toBe(false);
    }
  });
});

describe('what an update downloads (the real tools, a small app)', () => {
  const linux = process.platform === 'linux' && process.arch === 'x64';
  const SEVEN_SRC = path.join(D, 'node_modules/7zip-bin/linux/x64/7za');
  const AB = path.join(D, 'node_modules/app-builder-bin/linux/x64/app-builder');
  const tools = linux && fs.existsSync(SEVEN_SRC) && fs.existsSync(AB);
  let tmp;
  // A runnable copy: npm unpacks 7zip-bin's binaries without their executable
  // bit (electron-builder sets it on its own copy when it zips), so on a fresh
  // install, as in CI, node_modules' 7za cannot be run as it is.
  let SEVEN;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-update-size-'));
    if (tools) { SEVEN = path.join(tmp, '7za'); fs.copyFileSync(SEVEN_SRC, SEVEN); fs.chmodSync(SEVEN, 0o755); }
  });
  afterAll(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  // Text that compresses about as well as minified code (keywords and
  // identifiers), the same every run. Too regular and every file compresses
  // to less than one blockmap chunk, which no real file does.
  function text(seed, bytes) {
    const words = ['const', 'return', 'function', 'value', 'window', 'render', 'state', 'update', 'export', 'import', 'module', 'length'];
    let s = seed >>> 0, out = '';
    while (out.length < bytes) {
      s = (s * 1103515245 + 12345) >>> 0;
      out += words[s % words.length] + ' _' + (s >>> 4).toString(36) + (s % 7 === 0 ? ';\n' : ' ');
    }
    return out.slice(0, bytes);
  }

  /** One build of the app: our code (version-dependent), then a dependency that never changes. */
  async function build(label, version, { unpack, oneDate }) {
    const asar = req(path.join(D, 'node_modules/@electron/asar'));
    const work = path.join(tmp, label);
    const stage = path.join(work, 'stage');
    const files = [];
    const put = (rel, body) => { const p = path.join(stage, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); files.push(p); };
    for (let i = 0; i < 8; i++) put(`lib/part${i}.js`, text(100 + i, 20000) + (version === 2 && i === 1 ? text(999, 3000) : ''));
    put('main.js', `// version ${version}\n` + text(7, 4000));
    for (let i = 0; i < 40; i++) put(`node_modules/bigdep/file${i}.js`, text(5000 + i, 60000));
    const res = path.join(work, 'appdir', 'resources');
    fs.mkdirSync(res, { recursive: true });
    // electron-builder's asarUnpack globs, as @electron/asar's unpackDir.
    const dirs = unpack.map((g) => g.replace(/\/\*\*$/, ''));
    await asar.createPackageFromFiles(stage, path.join(res, 'app.asar'), files, undefined,
      { unpackDir: '{' + dirs.flatMap((d) => [d, d + '/**']).join(',') + '}' });
    const appdir = path.join(work, 'appdir');
    if (oneDate) await fixTimes(appdir);
    // NSIS's app package (differential-aware 7z) and the Mac update zip, electron-builder's arguments.
    execFileSync(SEVEN, ['a', '-bd', '-mx=9', '-md=1m', '-mtc=off', '-ms=off', '-mhc=off', '-mtm=off', '-mta=off', path.join(work, 'win.7z'), '.'], { cwd: appdir, stdio: 'ignore' });
    execFileSync(SEVEN, ['a', '-bd', '-mx=7', '-mtc=off', '-mm=Deflate', '-mcu', path.join(work, 'mac.zip'), '.'], { cwd: appdir, stdio: 'ignore' });
    for (const a of ['win.7z', 'mac.zip']) execFileSync(AB, ['blockmap', '-i', path.join(work, a), '-o', path.join(work, a + '.blockmap')], { stdio: 'ignore' });
    return work;
  }

  /** What electron-updater downloads to go from one build's archive to the other's. */
  function toDownload(oldDir, newDir, archive) {
    const { computeOperations } = req(path.join(D, 'node_modules/electron-updater/out/differentialDownloader/downloadPlanBuilder.js'));
    const bm = (dir) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, archive + '.blockmap'))).toString());
    const quiet = { info() {}, warn() {}, debug() {} };
    return computeOperations(bm(oldDir), bm(newDir), quiet).filter((o) => o.kind === 1).reduce((s, o) => s + (o.end - o.start), 0);
  }

  const BEFORE = ['node_modules/koffi/**', 'node_modules/uiohook-napi/**', 'native/qm-backdrop/prebuilds/**', 'mcp/**'];

  it.skipIf(!tools)('our code changing no longer brings every dependency down again', async () => {
    const before = [await build('b1', 1, { unpack: BEFORE }), await build('b2', 2, { unpack: BEFORE })];
    const now = [await build('n1', 1, { unpack: PKG.build.asarUnpack, oneDate: true }), await build('n2', 2, { unpack: PKG.build.asarUnpack, oneDate: true })];
    const win = { before: toDownload(...before, 'win.7z'), now: toDownload(...now, 'win.7z') };
    const mac = { before: toDownload(...before, 'mac.zip'), now: toDownload(...now, 'mac.zip') };
    // Inside app.asar the unchanged dependency rode along with our code.
    expect(win.now).toBeLessThan(win.before / 3);
    expect(mac.now).toBeLessThan(mac.before / 3);
  }, 120000);

  it.skipIf(!tools)('on a Mac, files written fresh by each build come down again unless they share one date', async () => {
    const fresh = [await build('f1', 1, { unpack: PKG.build.asarUnpack }), await build('f2', 2, { unpack: PKG.build.asarUnpack })];
    // A build writes each file anew; its date is when it was written.
    const later = new Date(Date.now() + 3600e3);
    for (const p of fs.readdirSync(path.join(fresh[1], 'appdir'), { recursive: true })) fs.utimesSync(path.join(fresh[1], 'appdir', p), later, later);
    fs.rmSync(path.join(fresh[1], 'mac.zip'));
    execFileSync(SEVEN, ['a', '-bd', '-mx=7', '-mtc=off', '-mm=Deflate', '-mcu', path.join(fresh[1], 'mac.zip'), '.'], { cwd: path.join(fresh[1], 'appdir'), stdio: 'ignore' });
    execFileSync(AB, ['blockmap', '-i', path.join(fresh[1], 'mac.zip'), '-o', path.join(fresh[1], 'mac.zip.blockmap')], { stdio: 'ignore' });
    const dated = [await build('d1', 1, { unpack: PKG.build.asarUnpack, oneDate: true }), await build('d2', 2, { unpack: PKG.build.asarUnpack, oneDate: true })];
    expect(toDownload(...dated, 'mac.zip')).toBeLessThan(toDownload(...fresh, 'mac.zip') / 2);
  }, 120000);
});

describe('one date for every file in the app (lib/bundleTimes.js)', () => {
  it('files, folders and links get it; nothing outside the app is touched', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-bundle-times-'));
    try {
      const app = path.join(tmp, 'Acme.app', 'Contents');
      fs.mkdirSync(path.join(app, 'Frameworks', 'Versions', 'A'), { recursive: true });
      fs.writeFileSync(path.join(app, 'Info.plist'), 'x');
      fs.writeFileSync(path.join(app, 'Frameworks', 'Versions', 'A', 'lib'), 'y');
      fs.symlinkSync('A', path.join(app, 'Frameworks', 'Versions', 'Current'));
      const outside = path.join(tmp, 'outside.txt');
      fs.writeFileSync(outside, 'z');
      fs.symlinkSync(outside, path.join(app, 'link-out'));
      const before = fs.statSync(outside).mtimeMs;
      const n = await fixTimes(path.join(tmp, 'Acme.app'));
      expect(n).toBe(9);   // Acme.app, Contents, Info.plist, Frameworks, Versions, A, lib, Current, link-out
      for (const p of ['', 'Contents', 'Contents/Info.plist', 'Contents/Frameworks/Versions/A/lib']) {
        expect(fs.statSync(path.join(tmp, 'Acme.app', p)).mtimeMs).toBe(FIXED.getTime());
      }
      expect(fs.lstatSync(path.join(app, 'link-out')).mtimeMs).toBe(FIXED.getTime());
      expect(fs.statSync(outside).mtimeMs).toBe(before);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('the afterSign hook gives the app its date last', () => {
  async function runHook({ platform, env }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-notarize-'));
    const appPath = path.join(tmp, 'Acme.app');
    fs.mkdirSync(path.join(appPath, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'x');
    const calls = [];
    const notarizePath = req.resolve('@electron/notarize', { paths: [D] });
    const hookPath = path.join(D, 'scripts/notarize.js');
    const saved = { n: req.cache[notarizePath], h: req.cache[hookPath], env: { ...process.env } };
    req.cache[notarizePath] = { id: notarizePath, filename: notarizePath, loaded: true, exports: { notarize: async (o) => { calls.push(['notarize', o.appPath, fs.statSync(path.join(o.appPath, 'Contents', 'Info.plist')).mtimeMs === FIXED.getTime()]); } } };
    delete req.cache[hookPath];
    for (const k of ['APPLE_ID', 'APPLE_APP_PASSWORD', 'APPLE_TEAM_ID', 'QM_REQUIRE_NOTARIZATION', 'TZ']) delete process.env[k];
    Object.assign(process.env, env);
    const log = console.log; console.log = () => {};
    try {
      await req(hookPath)({ electronPlatformName: platform, appOutDir: tmp, packager: { appInfo: { productFilename: 'Acme' } } });
      // The zip electron-builder makes next, in this process, inherits the time zone.
      return { calls, dated: fs.statSync(path.join(appPath, 'Contents', 'Info.plist')).mtimeMs === FIXED.getTime(), appPath, tz: process.env.TZ };
    } finally {
      console.log = log;
      if (saved.n) req.cache[notarizePath] = saved.n; else delete req.cache[notarizePath];
      if (saved.h) req.cache[hookPath] = saved.h; else delete req.cache[hookPath];
      for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
      Object.assign(process.env, saved.env);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  it('after notarization, which staples the app (the date comes after, not before)', async () => {
    const r = await runHook({ platform: 'darwin', env: { APPLE_ID: 'a', APPLE_APP_PASSWORD: 'b', APPLE_TEAM_ID: 'c' } });
    expect(r.calls).toEqual([['notarize', r.appPath, false]]);
    expect(r.dated).toBe(true);
    // A zip records local times: the Mac makes it again in UTC (lib/updateSeed.js).
    expect(r.tz).toBe('UTC');
  });

  it('on a build that is not notarized too, and never on Windows', async () => {
    const unsigned = await runHook({ platform: 'darwin', env: {} });
    expect(unsigned.dated).toBe(true);
    expect(unsigned.tz).toBe('UTC');
    const win = await runHook({ platform: 'win32', env: { APPLE_ID: 'a', APPLE_APP_PASSWORD: 'b', APPLE_TEAM_ID: 'c' } });
    expect(win.calls).toEqual([]);
    expect(win.dated).toBe(false);
    expect(win.tz).toBe(undefined);
  });
});

describe('a Mac build on CI packs a package that two installs both hold (Auto-update #1094)', () => {
  // The release jobs install the repo root's dependencies and desktop's, and
  // electron-builder's dependency tree takes some packages from each (46 from
  // the root, among them balanced-match, glob, minimatch), so the same file
  // reaches app/node_modules twice. Inside app.asar the later copy (desktop's)
  // won quietly. Since ADR 0042 the dependencies are copied out beside it, and
  // on CI electron-builder copies by hard link, which refuses a file that is
  // already there: every Mac build failed, "EEXIST: file already exists, link
  // node_modules/balanced-match/LICENSE.md". Windows copies, so it built.
  // build:mac copies too (USE_HARD_LINKS=false): the 6,577 dependency files
  // then come out the same as in the old layout, path and content.
  const CHILD = `
const fs = require('fs'), path = require('path'), os = require('os');
const D = process.argv[2];
const { AsarPackager } = require(path.join(D, 'node_modules/app-builder-lib/out/asar/asarUtil.js'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-packdup-'));
const put = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };
const rootNm = path.join(work, 'repo', 'node_modules'), deskNm = path.join(work, 'repo', 'desktop', 'node_modules');
const out = path.join(work, 'out', 'resources');
const set = (src, files) => ({ src, destination: path.join(out, 'app', 'node_modules'), files, metadata: new Map(files.map((f) => [f, fs.statSync(f)])) });
const sets = [
  set(rootNm, [put(path.join(rootNm, 'minimatch', 'package.json'), '{"version":"3.1.5"}')]),
  set(deskNm, [put(path.join(deskNm, 'minimatch', 'package.json'), '{"version":"5.1.9"}')]),
];
new AsarPackager(path.join(work, 'repo', 'desktop'), out, { smartUnpack: false }, (f) => f.includes(path.sep + 'node_modules' + path.sep))
  .pack(sets, { info: { cancellationToken: { cancelled: false } } })
  .then(() => console.log('packed ' + fs.readFileSync(path.join(out, 'app.asar.unpacked', 'node_modules', 'minimatch', 'package.json'), 'utf8')))
  .catch((e) => console.log('failed ' + (String(e.message || e).match(/EEXIST[^\\n]*/) || [String(e)])[0]))
  .finally(() => fs.rmSync(work, { recursive: true, force: true }));
`;
  const linux = process.platform !== 'win32';

  /** electron-builder's packer in a process of its own, as CI starts it. */
  function packOnCi(env) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-packdup-test-'));
    try {
      const script = path.join(tmp, 'pack.js');
      fs.writeFileSync(script, CHILD);
      const clean = { ...process.env };
      delete clean.USE_HARD_LINKS;
      return execFileSync(process.execPath, [script, D], { env: { ...clean, CI: 'true', ...env }, encoding: 'utf8' }).trim();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  /** The variables build:mac sets on its electron-builder command. */
  function buildMacEnv() {
    const last = PKG.scripts['build:mac'].split('&&').pop();
    const env = {};
    for (const [, k, v] of last.matchAll(/\b([A-Z_]+)=("[^"]*"|\S+)\s/g)) if (last.indexOf(k) < last.indexOf('electron-builder')) env[k] = v.replace(/^"|"$/g, '');
    return env;
  }

  it.skipIf(!linux)('with build:mac\'s settings it packs, and desktop\'s copy is the one shipped', () => {
    expect(buildMacEnv().USE_HARD_LINKS).toBe('false');
    expect(packOnCi({ USE_HARD_LINKS: buildMacEnv().USE_HARD_LINKS })).toBe('packed {"version":"5.1.9"}');
  });

  it.skipIf(!linux)('with hard links, CI\'s default, it fails as every Mac build did', () => {
    expect(packOnCi({})).toMatch(/^failed EEXIST: file already exists, link .*minimatch[/\\]package\.json/);
  });

  it('every Mac build goes through build:mac', () => {
    for (const wf of ['apps.yml']) {
      const text = fs.readFileSync(path.join(D, '..', '.github', 'workflows', wf), 'utf8');
      expect(text, wf).toMatch(/npm run build:mac/);
      expect(text, wf).not.toMatch(/electron-builder[^\n]*--mac/);
    }
  });
});
