import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * A Mac's first update after an install from the dmg downloaded the whole
 * ~430 MB zip (ADR 0042): electron-updater diffs a new version against
 * update.zip, the last update zip it downloaded itself, and a dmg install
 * leaves none. lib/updateSeed.js makes that file from the installed app and
 * keeps it only when it is the published zip byte for byte.
 *
 * The middle tests run the real 7za (7zip-bin's Linux build of the same
 * p7zip the Mac build ships) on a small app: zipped as the build zips it,
 * then "installed" by a copy that does not keep dates, then made again by
 * seed(). Nothing here runs on a Mac: the clone there is cp -c (APFS), here
 * a plain copy, and the 7za is the Mac one.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const PKG = JSON.parse(fs.readFileSync(path.join(D, 'package.json'), 'utf8'));
const S = req(path.join(D, 'lib/updateSeed.js'));
const { fixTimes } = req(path.join(D, 'lib/bundleTimes.js'));

const SEVEN_SRC = path.join(D, 'node_modules/7zip-bin/linux/x64/7za');
const real7za = process.platform === 'linux' && process.arch === 'x64' && fs.existsSync(SEVEN_SRC);
const sha = (f) => crypto.createHash('sha512').update(fs.readFileSync(f)).digest('base64');
// A copy that keeps modes and links but not dates, as a dmg install need not.
const plainClone = (src, dst) => fs.promises.cp(src, dst, { recursive: true, verbatimSymlinks: true });

let tmp;
// A runnable copy: npm unpacks 7zip-bin's binaries without their executable
// bit (electron-builder sets it on its own copy when it zips; the app's copy
// gets it in afterPack), so on a fresh install, as in CI, node_modules' 7za
// cannot be run as it is.
let SEVEN;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-update-seed-'));
  if (real7za) { SEVEN = path.join(tmp, '7za'); fs.copyFileSync(SEVEN_SRC, SEVEN); fs.chmodSync(SEVEN, 0o755); }
});
afterAll(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

/** A small Mac app: a binary, code, a framework with its links, an empty folder. */
function makeApp(dir, name = 'QuickMind') {
  const app = path.join(dir, `${name}.app`);
  const put = (rel, body, mode) => { const p = path.join(app, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); if (mode) fs.chmodSync(p, mode); };
  put('Contents/Info.plist', '<plist>' + 'x'.repeat(400) + '</plist>');
  put(`Contents/MacOS/${name}`, crypto.createHash('sha256').update('bin').digest(), 0o755);
  put('Contents/Resources/app.asar', Buffer.from(Array.from({ length: 40000 }, (_, i) => (i * 7919) % 251)));
  for (let i = 0; i < 120; i++) put(`Contents/Resources/app.asar.unpacked/node_modules/p${i % 9}/f${i}.js`, `module.exports = ${i};\n`.repeat(20 + i));
  const fw = path.join(app, 'Contents/Frameworks/Electron Framework.framework');
  fs.mkdirSync(path.join(fw, 'Versions/A/Resources'), { recursive: true });
  fs.writeFileSync(path.join(fw, 'Versions/A/Electron Framework'), 'framework');
  fs.symlinkSync('A', path.join(fw, 'Versions/Current'));
  fs.symlinkSync('Versions/Current/Electron Framework', path.join(fw, 'Electron Framework'));
  fs.symlinkSync('Versions/Current/Resources', path.join(fw, 'Resources'));
  fs.mkdirSync(path.join(app, 'Contents/Resources/empty'), { recursive: true });
  // The build ships its 7za in the app (mac.extraResources), made runnable by afterPack.
  if (real7za) put('Contents/Resources/7za', fs.readFileSync(SEVEN), 0o755);
  return app;
}

/** The build: one date (scripts/notarize.js), then electron-builder's zip, in UTC. */
async function publish(dir, name = 'QuickMind') {
  const app = makeApp(dir, name);
  await fixTimes(app);
  const zip = path.join(dir, `${name}-1.0.17-arm64-mac.zip`);
  execFileSync(SEVEN, [...S.ZIP_ARGS, zip, `${name}.app`], { cwd: dir, env: { ...process.env, ...S.ZIP_ENV }, stdio: 'ignore' });
  return { app, zip, sha512: sha(zip), size: fs.statSync(zip).size };
}

/** Installed: copied with fresh dates, in a folder named as the user likes. */
function install(fromApp, dir, as = 'QuickMind.app') {
  fs.mkdirSync(dir, { recursive: true });
  const to = path.join(dir, as);
  fs.cpSync(fromApp, to, { recursive: true, verbatimSymlinks: true });
  const later = new Date(Date.now() - 3600e3);
  for (const p of fs.readdirSync(to, { recursive: true })) fs.lutimesSync(path.join(to, p), later, later);
  return to;
}

describe('the zip is made as electron-builder makes it', () => {
  it('the same 7za arguments as electron-builder\'s Mac zip', () => {
    delete process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL;
    const { compute7zCompressArgs } = req(path.join(D, 'node_modules/app-builder-lib/out/targets/archive.js'));
    expect(S.ZIP_ARGS).toEqual(compute7zCompressArgs('zip', { compression: PKG.build.compression || 'normal' }));
  });

  it('the environment electron-builder gives 7za on a Mac, in UTC', () => {
    // builder-util's own getProcessEnv (not exported), run as on a Mac.
    const src = fs.readFileSync(path.join(D, 'node_modules/builder-util/out/util.js'), 'utf8');
    const fn = src.match(/function getProcessEnv\(env\) \{[\s\S]*?\n\}\n/);
    expect(fn, 'builder-util still has getProcessEnv').toBeTruthy();
    const getProcessEnv = new Function('process', `${fn[0]}; return getProcessEnv;`)({ platform: 'darwin', env: { LANG: 'fr_FR.ISO8859-1', PATH: '/usr/bin' } });
    const env = getProcessEnv(null);
    for (const k of ['LANG', 'LC_CTYPE', 'LC_ALL']) expect(S.ZIP_ENV[k], k).toBe(env[k]);
    expect(S.ZIP_ENV.TZ).toBe('UTC');
  });

  it('the app carries the 7za electron-builder zips with on an arm64 Mac', () => {
    const entry = PKG.build.mac.extraResources.find((e) => e.to === '7za');
    expect(entry).toEqual({ from: 'node_modules/7zip-bin/mac/arm64/7za', to: '7za' });
    const head = Buffer.alloc(8);
    const fd = fs.openSync(path.join(D, entry.from), 'r');
    try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
    expect(head.toString('hex')).toBe('cffaedfe0c000001');   // Mach-O 64-bit, arm64
    // electron-builder's 7za is 7zip-bin's mac/<arch>/7za, and the Mac runners are arm64.
    expect(fs.readFileSync(path.join(D, 'node_modules/7zip-bin/index.js'), 'utf8')).toMatch(/path\.join\(__dirname, "mac", process\.arch, "7za"\)/);
    const { companyConfig } = req(path.join(D, 'scripts/company-build.js'));
    const company = companyConfig(PKG.build, { companyId: '6725b9b7-02c1-499c-ae2c-76acb959a0d9', name: 'GOFSCO' });
    expect(company.mac.extraResources).toContainEqual(entry);
  });

  it('every Mac build makes it runnable before signing (afterPack)', async () => {
    const out = fs.mkdtempSync(path.join(tmp, 'afterpack-'));
    const res = path.join(out, 'Acme.app', 'Contents', 'Resources');
    fs.mkdirSync(res, { recursive: true });
    fs.writeFileSync(path.join(res, '7za'), 'bin', { mode: 0o644 });
    const hook = path.join(D, 'scripts/adhoc-sign.js');
    const saved = process.env.CSC_LINK;
    process.env.CSC_LINK = 'a-real-certificate';   // a signed build: the hook stops after the chmod
    process.env.QM_NO_FUSES = '1';                  // a fake app with no app.asar: lock-app.js is not what this checks
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      delete req.cache[hook];
      await req(hook)({ electronPlatformName: 'darwin', appOutDir: out, packager: { appInfo: { productFilename: 'Acme', id: 'com.acme.app' } } });
      expect(fs.statSync(path.join(res, '7za')).mode & 0o777).toBe(0o755);
      // A build without it (an older config) is left alone, and Windows never looks.
      fs.rmSync(path.join(res, '7za'));
      await req(hook)({ electronPlatformName: 'darwin', appOutDir: out, packager: { appInfo: { productFilename: 'Acme' } } });
      await req(hook)({ electronPlatformName: 'win32', appOutDir: out, packager: { appInfo: { productFilename: 'Acme' } } });
    } finally {
      log.mockRestore();
      if (saved === undefined) delete process.env.CSC_LINK; else process.env.CSC_LINK = saved;
      delete process.env.QM_NO_FUSES;
    }
  });
});

describe('what the feed says', () => {
  const info = {
    version: '1.0.17',
    files: [
      { url: 'QuickMind-1.0.17-mac.zip', sha512: 'x64zip', size: 1 },
      { url: 'QuickMind-1.0.17-arm64.dmg', sha512: 'dmg', size: 2 },
      { url: 'QuickMind-1.0.17-arm64-mac.zip', sha512: 'armzip', size: 3 },
    ],
  };
  it('the zip this Mac downloads: arm64 first, as MacUpdater picks', () => {
    expect(S.publishedZip(info, 'arm64').sha512).toBe('armzip');
    expect(S.publishedZip(info, 'x64').sha512).toBe('x64zip');
    expect(S.publishedZip({ version: '1', files: [{ url: 'A-arm64.dmg', sha512: 'd' }] }, 'arm64')).toBe(null);
    expect(S.publishedZip(null)).toBe(null);
  });

  it('the bundle the app runs from', () => {
    expect(S.bundleOf('/Applications/QuickMind.app/Contents/MacOS/QuickMind')).toBe('/Applications/QuickMind.app');
    expect(S.bundleOf('/Applications/My Copy.app/Contents/MacOS/QuickMind')).toBe('/Applications/My Copy.app');
    expect(S.bundleOf('/usr/local/bin/electron')).toBe(null);
  });
});

describe('when it is made, and when not', () => {
  const zip = { url: 'QuickMind-1.0.17-arm64-mac.zip', sha512: 's', size: 430e6 };
  const ok = {
    platform: 'darwin', packaged: true, bundle: '/Applications/QuickMind.app', sevenZip: '/x/7za',
    version: '1.0.17', info: { version: '1.0.17' }, zip, hasUpdateZip: false, failedVersion: null,
    freeBytes: 50e9, onBattery: false, busy: null,
  };
  const why = (over) => S.skipReason({ ...ok, ...over });
  it('made on an installed, up-to-date Mac with nothing in the cache', () => {
    expect(why({})).toBe(null);
  });
  it('never twice for a version, never over an update\'s own update.zip, never off a Mac', () => {
    expect(why({ hasUpdateZip: true })).toMatchObject({ why: expect.stringMatching(/already there/) });
    expect(why({ failedVersion: '1.0.17' })).toMatchObject({ why: expect.stringMatching(/made once for 1\.0\.17/) });
    expect(why({ failedVersion: '1.0.16' })).toBe(null);
    expect(why({ platform: 'win32' }).later).toBeFalsy();
    expect(why({ packaged: false }).later).toBeFalsy();
  });
  it('not for an app macOS runs from a temporary copy or a disk image, nor without its 7za', () => {
    expect(why({ bundle: '/private/var/folders/x/T/AppTranslocation/ABC/d/QuickMind.app' }).why).toMatch(/temporary copy/);
    expect(why({ bundle: '/Volumes/QuickMind/QuickMind.app' }).why).toMatch(/disk image/);
    expect(why({ bundle: null }).why).toMatch(/bundle/);
    expect(why({ sevenZip: null }).why).toMatch(/7za/);
    expect(why({ zip: null }).why).toMatch(/no zip/);
  });
  it('later, not never, on battery, low on space, busy, or when the feed is on another version', () => {
    for (const over of [{ onBattery: true }, { freeBytes: 1e9 }, { busy: 'a meeting' }, { info: { version: '1.0.16' } }]) {
      expect(why(over).later, JSON.stringify(over)).toBe(true);
    }
    expect(why({ busy: 'a meeting' }).why).toBe('busy (a meeting)');
  });
});

describe.skipIf(!real7za)('made from the installed app (the real 7za, a small app)', () => {
  it('an install that kept no dates zips again to the published bytes, as update.zip', async () => {
    const build = fs.mkdtempSync(path.join(tmp, 'build-'));
    const pub = await publish(build);
    // Renamed by the user: the zip is named by the app's executable, not the folder.
    const bundle = install(pub.app, path.join(tmp, 'Applications1'), 'QuickMind 2.app');
    const cacheDir = path.join(tmp, 'cache1');
    fs.mkdirSync(cacheDir);
    fs.writeFileSync(path.join(cacheDir, 'current.blockmap'), 'an old version\'s');
    const r = await S.seed({ sevenZip: SEVEN, bundle, name: 'QuickMind', cacheDir, version: '1.0.17', zip: pub, clone: plainClone, taskpolicy: null });
    expect(r).toMatchObject({ ok: true, size: pub.size });
    expect(sha(path.join(cacheDir, 'update.zip'))).toBe(pub.sha512);
    // The installed app is untouched (its dates are still the install's), the
    // stale blockmap is gone, and nothing of the work is left.
    expect(fs.statSync(path.join(bundle, 'Contents/Info.plist')).mtimeMs).not.toBe(Date.parse('2020-01-01T00:00:00Z'));
    expect(fs.readdirSync(cacheDir).sort()).toEqual(['update.zip']);
  }, 60000);

  it('the same app zipped as is, with the install\'s dates, is not the published zip (why the one date matters)', async () => {
    const build = fs.mkdtempSync(path.join(tmp, 'build-'));
    const pub = await publish(build);
    const inst = install(pub.app, path.join(tmp, 'Applications2'));
    const out = path.join(tmp, 'as-is.zip');
    execFileSync(SEVEN, [...S.ZIP_ARGS, out, 'QuickMind.app'], { cwd: path.dirname(inst), env: { ...process.env, ...S.ZIP_ENV }, stdio: 'ignore' });
    expect(sha(out)).not.toBe(pub.sha512);
  }, 60000);

  it('an install that differs is not kept, and is not tried again for that version', async () => {
    const build = fs.mkdtempSync(path.join(tmp, 'build-'));
    const pub = await publish(build);
    const bundle = install(pub.app, path.join(tmp, 'Applications3'));
    fs.appendFileSync(path.join(bundle, 'Contents/Resources/app.asar.unpacked/node_modules/p1/f1.js'), '// changed');
    const cacheDir = path.join(tmp, 'cache3');
    fs.mkdirSync(cacheDir);
    const r = await S.seed({ sevenZip: SEVEN, bundle, name: 'QuickMind', cacheDir, version: '1.0.17', zip: pub, clone: plainClone, taskpolicy: null });
    expect(r.ok).toBe(false);
    expect(r.why).toMatch(/bytes|SHA-512/);
    expect(fs.readdirSync(cacheDir)).toEqual([S.FAILED]);
    expect(JSON.parse(fs.readFileSync(path.join(cacheDir, S.FAILED), 'utf8')).version).toBe('1.0.17');
  }, 60000);

  it('an update that wrote update.zip meanwhile keeps its own', async () => {
    const build = fs.mkdtempSync(path.join(tmp, 'build-'));
    const pub = await publish(build);
    const bundle = install(pub.app, path.join(tmp, 'Applications4'));
    const cacheDir = path.join(tmp, 'cache4');
    fs.mkdirSync(cacheDir);
    const cloneThenUpdate = async (src, dst) => { await plainClone(src, dst); fs.writeFileSync(path.join(cacheDir, 'update.zip'), '1.0.18, downloaded'); };
    const r = await S.seed({ sevenZip: SEVEN, bundle, name: 'QuickMind', cacheDir, version: '1.0.17', zip: pub, clone: cloneThenUpdate, taskpolicy: null });
    expect(r.ok).toBe(false);
    expect(fs.readFileSync(path.join(cacheDir, 'update.zip'), 'utf8')).toBe('1.0.18, downloaded');
    expect(fs.readdirSync(cacheDir)).toEqual(['update.zip']);
  }, 60000);
});

describe.skipIf(!real7za)('the updater\'s side (forUpdater)', () => {
  async function setUp(label, over = {}) {
    const build = fs.mkdtempSync(path.join(tmp, `${label}-build-`));
    const pub = await publish(build);
    const bundle = install(pub.app, path.join(tmp, `${label}-Applications`));
    const resources = path.join(bundle, 'Contents', 'Resources');   // its own 7za is in there
    const cacheDir = path.join(tmp, `${label}-cache`);
    const timers = [];
    const logs = [];
    const info = { version: '1.0.17', files: [{ url: 'QuickMind-1.0.17-arm64-mac.zip', sha512: pub.sha512, size: pub.size }, { url: 'QuickMind-1.0.17-arm64.dmg', sha512: 'dmg', size: 9 }] };
    const seeder = S.forUpdater({
      autoUpdater: { getOrCreateDownloadHelper: async () => ({ cacheDir }) },
      app: { isPackaged: true, getVersion: () => '1.0.17', on: () => {} },
      platform: 'darwin', arch: 'arm64', resourcesPath: resources, execPath: path.join(bundle, 'Contents/MacOS/QuickMind'),
      onBattery: () => false, clone: plainClone, taskpolicy: null,
      setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
      log: (l) => logs.push(l),
      ...over,
    });
    return { seeder, timers, logs, info, cacheDir, pub };
  }

  it('once, three minutes after the feed says the app is current, and it says so', async () => {
    const t = await setUp('once');
    t.seeder.upToDate(t.info);
    t.seeder.upToDate(t.info);   // the next hourly check while it waits
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0].ms).toBe(3 * 60 * 1000);
    await t.timers[0].fn();
    expect(sha(path.join(t.cacheDir, 'update.zip'))).toBe(t.pub.sha512);
    expect(t.logs.join('\n')).toMatch(/update\.zip made from the installed app in \d+ s, and it is 1\.0\.17's published zip byte for byte/);
    t.seeder.upToDate(t.info);
    expect(t.timers).toHaveLength(1);
  }, 60000);

  it('waits out a meeting, then makes it at a later check', async () => {
    let busy = 'a meeting';
    const t = await setUp('busy', { isBusy: () => busy });
    t.seeder.upToDate(t.info);
    await t.timers[0].fn();
    expect(fs.existsSync(path.join(t.cacheDir, 'update.zip'))).toBe(false);
    expect(t.logs).toEqual(['[updater] update.zip not made from the installed app: busy (a meeting)']);
    busy = null;
    t.seeder.upToDate(t.info);
    expect(t.timers).toHaveLength(2);
    await t.timers[1].fn();
    expect(sha(path.join(t.cacheDir, 'update.zip'))).toBe(t.pub.sha512);
  }, 60000);

  it('quitting stops it without condemning the version: the next run tries again', async () => {
    const quit = [];
    const t = await setUp('quit', {
      app: { isPackaged: true, getVersion: () => '1.0.17', on: (ev, fn) => { if (ev === 'will-quit') quit.push(fn); } },
      clone: async () => { quit.forEach((fn) => fn()); throw new Error('cp was stopped (SIGKILL)'); },
    });
    t.seeder.upToDate(t.info);
    const r = await t.timers[0].fn();
    expect(r).toMatchObject({ ok: false, why: 'the app quit first' });
    expect(fs.existsSync(path.join(t.cacheDir, S.FAILED))).toBe(false);
    expect(fs.readdirSync(t.cacheDir)).toEqual([]);
  }, 60000);

  it('leaves an update\'s own update.zip alone, and nothing happens on Windows', async () => {
    const t = await setUp('has');
    fs.mkdirSync(t.cacheDir, { recursive: true });
    fs.writeFileSync(path.join(t.cacheDir, 'update.zip'), 'downloaded by an update');
    t.seeder.upToDate(t.info);
    await t.timers[0].fn();
    expect(fs.readFileSync(path.join(t.cacheDir, 'update.zip'), 'utf8')).toBe('downloaded by an update');
    t.seeder.upToDate(t.info);
    expect(t.timers).toHaveLength(1);   // a reason that holds for the run
    const win = await setUp('win', { platform: 'win32' });
    win.seeder.upToDate(win.info);
    expect(win.timers).toHaveLength(0);
  }, 60000);
});

describe('ipc/updater.js asks for it when the feed says the app is current', () => {
  let cleanup = null;
  afterEach(() => { if (cleanup) cleanup(); cleanup = null; vi.useRealTimers(); vi.restoreAllMocks(); });

  it('passes the feed\'s info on, and counts a meeting, a call, dictation and a command as busy', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    for (const m of ['log', 'info', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});
    const userData = fs.mkdtempSync(path.join(tmp, 'userdata-'));
    const autoUpdater = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(async () => null) });
    const seen = { info: [], opts: null };
    const state = { mainWindow: null };
    let meeting = false;
    const set = (id, exports) => { const f = req.resolve(id, { paths: [D] }); req.cache[f] = { id: f, filename: f, loaded: true, exports }; return f; };
    const keys = [
      set('electron', {
        app: { isPackaged: true, on: vi.fn(), getPath: () => userData, getVersion: () => '1.0.17' },
        ipcMain: { handle: () => {} },
        powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' },
      }),
      set('electron-updater', { autoUpdater }),
      set(path.join(D, 'lib/appState.js'), state),
      set(path.join(D, 'ipc/meeting.js'), { meetingBusy: () => meeting }),
      set(path.join(D, 'lib/updateSeed.js'), { forUpdater: (opts) => { seen.opts = opts; return { upToDate: (info) => seen.info.push(info) }; } }),
    ];
    const file = path.join(D, 'ipc/updater.js');
    delete req.cache[file];
    req(file).register();
    cleanup = () => { for (const k of [...keys, file]) delete req.cache[k]; };

    expect(seen.opts.autoUpdater).toBe(autoUpdater);
    const info = { version: '1.0.17', files: [] };
    autoUpdater.emit('update-not-available', info);
    expect(seen.info).toEqual([info]);

    expect(seen.opts.isBusy()).toBe(null);
    meeting = true;
    expect(seen.opts.isBusy()).toBe('a meeting');
    meeting = false;
    state.floatingPillRecording = true;
    expect(seen.opts.isBusy()).toBe('dictation');
    state.floatingPillRecording = false;
    state._pillBusyTurn = 'turn-1';
    expect(seen.opts.isBusy()).toBe('a command');
  });
});
