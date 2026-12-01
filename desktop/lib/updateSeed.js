'use strict';

/**
 * updateSeed.js — a Mac's first update after an install from the dmg
 * downloads only what changed (ADR 0042, addendum).
 *
 * electron-updater (6.8.9) downloads part of a Mac update by comparing the
 * new zip with update.zip in its cache, the last update zip it downloaded
 * itself ("Unable to locate previous update.zip for differential download (is
 * this first install?)"). A Mac installed from the dmg has none, so its first
 * update came down whole: about 430 MB.
 *
 * This makes that file from the installed app, once, after the feed has said
 * the app is up to date:
 *   1. the app is cloned into the updater's cache (cp -c: an APFS clone, no
 *      space taken, and the installed app is never changed);
 *   2. every file in the clone gets the build's one date (lib/bundleTimes.js;
 *      the build gives the app that date before it zips it, and an install
 *      from the dmg need not keep it);
 *   3. it is zipped by the 7za the build zipped it with (Resources/7za), with
 *      electron-builder's arguments and environment, in UTC (a zip records
 *      local times; the build zips in UTC too, scripts/notarize.js), at
 *      background priority;
 *   4. it is kept as update.zip only when its SHA-512 is the published zip's
 *      (latest-mac.yml). Otherwise it is deleted and not made again for this
 *      version.
 * electron-updater checks a partial download against the release's SHA-512
 * as well, so a wrong update.zip could only ever mean a full download, never
 * a broken update. Measured on Linux with the same 7za build and arguments:
 * a copy whose dates were not kept, given the one date again, zips byte for
 * byte as published (update-seed.test.js). NOT yet run on a real Mac: the
 * log line "[updater] update.zip made from the installed app …" is the
 * measurement, then electron-updater's "Full: …, To download: …".
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { fixTimes } = require('./bundleTimes');

// electron-builder 24.13.3's compute7zCompressArgs('zip', { compression: 'normal' })
// (app-builder-lib/out/targets/archive.js), which makes the Mac zip. The test
// holds them equal.
const ZIP_ARGS = ['a', '-bd', '-mx=7', '-mtc=off', '-mm=Deflate', '-mcu'];
// What electron-builder's exec hands 7za on a Mac (builder-util getProcessEnv),
// with the build's time zone.
const ZIP_ENV = { TZ: 'UTC', LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };

const UPDATE_ZIP = 'update.zip';                 // electron-updater's name (MacUpdater)
const CURRENT_BLOCKMAP = 'current.blockmap';     // electron-updater's name (AppUpdater)
const WORK = 'seed-work.noindex';                // .noindex: Spotlight leaves the clone alone
const OUT = 'seed-update.zip';
const FAILED = 'seed-failed.json';
const DELAY_MS = 3 * 60 * 1000;                  // after the check: never at the app's start
const LIMIT_MS = 20 * 60 * 1000;

const MB = (n) => `${Math.round((n || 0) / 1048576)} MB`;

/** /Applications/X.app/Contents/MacOS/X → /Applications/X.app; anything else → null. */
function bundleOf(execPath) {
  const macos = path.dirname(execPath || '');
  const contents = path.dirname(macos);
  const bundle = path.dirname(contents);
  if (path.basename(macos) !== 'MacOS' || path.basename(contents) !== 'Contents' || !/\.app$/i.test(bundle)) return null;
  return bundle;
}

/**
 * The zip this Mac's updater would download, from the feed's info: the arm64
 * files when there are any on an arm64 Mac, else the others
 * (MacUpdater.filterFilesForArch), then the first zip with a SHA-512.
 */
function publishedZip(info, arch = process.arch) {
  const files = (info && Array.isArray(info.files) ? info.files : [])
    .filter((f) => f && typeof f.url === 'string' && /\.zip$/i.test(f.url.split(/[?#]/)[0]) && typeof f.sha512 === 'string' && f.sha512);
  const arm = (f) => f.url.includes('arm64');
  const mine = arch === 'arm64' && files.some(arm) ? files.filter(arm) : files.filter((f) => !arm(f));
  return mine[0] || null;
}

/**
 * Why not to make it now, or null to make it. `later: true` means the next
 * up-to-date check may try again in this run; anything else holds for the run.
 */
function skipReason(f) {
  if (f.platform !== 'darwin') return { why: 'not a Mac' };
  if (!f.packaged) return { why: 'a development run' };
  if (!f.bundle) return { why: 'the app is not an .app bundle' };
  if (/\/AppTranslocation\//.test(f.bundle)) return { why: 'macOS runs the app from a temporary copy (opened where it was downloaded, not from Applications)' };
  if (f.bundle.startsWith('/Volumes/')) return { why: 'the app runs from a disk image or another disk' };
  if (!f.sevenZip) return { why: 'this build has no runnable 7za' };
  if (!f.info || f.info.version !== f.version) return { why: `the feed's version (${(f.info && f.info.version) || 'none'}) is not this app's (${f.version})`, later: true };
  if (!f.zip) return { why: 'the feed names no zip for this Mac' };
  if (f.hasUpdateZip) return { why: 'update.zip is already there (an update downloaded it)' };
  if (f.failedVersion && f.failedVersion === f.version) return { why: `it was made once for ${f.version} and not kept` };
  if (f.freeBytes != null && f.zip.size && f.freeBytes < 4 * f.zip.size) return { why: `low disk space (${MB(f.freeBytes)} free)`, later: true };
  if (f.onBattery) return { why: 'the Mac is on battery', later: true };
  if (f.busy) return { why: `busy (${f.busy})`, later: true };
  return null;
}

/** Runs a program to its end, killed past limitMs. Rejects with the end of what it printed. */
function run(cmd, args, { cwd, env, limitMs = LIMIT_MS, onChild = null } = {}) {
  return new Promise((resolve, reject) => {
    let tail = '';
    const keep = (b) => { tail = (tail + b.toString()).slice(-1500); };
    let child;
    try { child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    if (onChild) onChild(child);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, limitMs);
    if (timer.unref) timer.unref();
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (onChild) onChild(null);
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(cmd)} ${signal ? `was stopped (${signal})` : `exited ${code}`}${tail.trim() ? `: ${tail.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
    });
  });
}

/** An APFS clone of the app (cp -c), modes kept; links stay links. */
function cloneApp(src, dst) {
  return run('/bin/cp', ['-c', '-R', '-p', src, dst]);
}

function sha512(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512');
    fs.createReadStream(file).on('error', reject).on('data', (b) => h.update(b)).on('end', () => resolve(h.digest('base64')));
  });
}

async function clean(cacheDir) {
  const work = path.join(cacheDir, WORK);
  try { await fs.promises.rm(work, { recursive: true, force: true }); } catch {
    // A folder the app ships read-only cannot be emptied until it is writable.
    try { await run('/bin/chmod', ['-R', 'u+w', work]); await fs.promises.rm(work, { recursive: true, force: true }); } catch { /* left for the next run */ }
  }
  await fs.promises.rm(path.join(cacheDir, OUT), { force: true }).catch(() => {});
}

function readFailed(cacheDir) {
  try { return JSON.parse(fs.readFileSync(path.join(cacheDir, FAILED), 'utf8')).version || null; } catch { return null; }
}

/**
 * Makes update.zip in cacheDir from the app at `bundle`, keeps it only when it
 * is the published zip byte for byte. Resolves { ok, seconds, why? }.
 */
async function seed({
  sevenZip, bundle, name, cacheDir, version, zip,
  clone = cloneApp, taskpolicy = '/usr/sbin/taskpolicy', limitMs = LIMIT_MS, onChild = null, now = Date.now,
  stopped = () => false,   // true once the app is quitting: not a verdict on this version
}) {
  const started = now();
  const work = path.join(cacheDir, WORK);
  const out = path.join(cacheDir, OUT);
  const seconds = () => Math.round((now() - started) / 1000);
  const notKept = async (why, extra = {}) => {
    try { fs.writeFileSync(path.join(cacheDir, FAILED), JSON.stringify({ version, why, at: new Date().toISOString(), ...extra })); } catch { /* the log still says it */ }
    return { ok: false, seconds: seconds(), why };
  };
  await clean(cacheDir);
  try {
    await fs.promises.mkdir(work, { recursive: true });
    const app = path.join(work, `${name}.app`);
    await clone(bundle, app);
    await fixTimes(app);
    // Background priority (efficiency cores, throttled disk) where macOS has it.
    const bg = taskpolicy && fs.existsSync(taskpolicy);
    await run(bg ? taskpolicy : sevenZip, [...(bg ? ['-b', sevenZip] : []), ...ZIP_ARGS, out, `${name}.app`],
      { cwd: work, env: { ...process.env, ...ZIP_ENV }, limitMs, onChild });
    await fs.promises.rm(work, { recursive: true, force: true });
    const size = (await fs.promises.stat(out)).size;
    if (zip.size && size !== zip.size) return await notKept(`it is ${size} bytes and the published zip ${zip.size}`, { size, publishedSize: zip.size });
    if ((await sha512(out)) !== zip.sha512) return await notKept('its SHA-512 is not the published zip\'s', { size });
    // Placed only where there is none: an update that finished meanwhile
    // wrote its own, which is newer and stays.
    try { await fs.promises.link(out, path.join(cacheDir, UPDATE_ZIP)); } catch (e) {
      if (e.code === 'EEXIST') return { ok: false, seconds: seconds(), why: 'an update wrote update.zip meanwhile (kept)' };
      throw e;
    }
    // The old file's blockmap must be this version's. electron-updater reads
    // current.blockmap from the cache before it asks the feed for the
    // installed version's, and one left from another version would plan the
    // download against the wrong file (then fall back to a full one).
    await fs.promises.rm(path.join(cacheDir, CURRENT_BLOCKMAP), { force: true }).catch(() => {});
    return { ok: true, seconds: seconds(), size };
  } catch (e) {
    if (stopped()) return { ok: false, seconds: seconds(), why: 'the app quit first' };
    return notKept(e.message || String(e));
  } finally {
    await clean(cacheDir);
  }
}

function defaultOnBattery() {
  try { return !!require('electron').powerMonitor.isOnBatteryPower(); } catch { return false; }
}

function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return null; }
}

function runnable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * The updater's side: `upToDate(info)` on every update-not-available. It
 * makes update.zip at most once a run, DELAY_MS after the check, and says
 * each reason it does not once.
 */
function forUpdater({
  autoUpdater, app,
  platform = process.platform, resourcesPath = process.resourcesPath, execPath = process.execPath, arch = process.arch,
  isBusy = () => null, onBattery = defaultOnBattery, clone = cloneApp, taskpolicy = '/usr/sbin/taskpolicy',
  delayMs = DELAY_MS, setTimeoutImpl = setTimeout, log = console.log,
} = {}) {
  if (platform !== 'darwin') return { upToDate() {} };
  let settled = false;     // made, or a reason that holds for the run
  let timer = null;
  let running = null;
  let child = null;
  let quitting = false;
  const said = new Set();
  const say = (why) => { if (!said.has(why)) { said.add(why); log(`[updater] update.zip not made from the installed app: ${why}`); } };
  // Quitting (an update's restart too) stops a 7za still running, and the
  // next run of this version tries again.
  try {
    if (app && typeof app.on === 'function') {
      app.on('will-quit', () => { quitting = true; try { if (child) child.kill('SIGKILL'); } catch { /* gone */ } });
    }
  } catch { /* no app events */ }

  async function attempt(info) {
    let cacheDir = null;
    try { cacheDir = (await autoUpdater.getOrCreateDownloadHelper()).cacheDir; } catch { /* below */ }
    if (!cacheDir) { settled = true; return say('the updater\'s cache folder is not known'); }
    await fs.promises.mkdir(cacheDir, { recursive: true });
    await clean(cacheDir);   // what a run cut short left behind
    const version = app.getVersion();
    const zip = publishedZip(info, arch);
    const sevenZip = path.join(resourcesPath || '', '7za');
    const skip = skipReason({
      platform, packaged: !!app.isPackaged, bundle: bundleOf(execPath),
      sevenZip: runnable(sevenZip) ? sevenZip : null,
      version, info, zip,
      hasUpdateZip: fs.existsSync(path.join(cacheDir, UPDATE_ZIP)),
      failedVersion: readFailed(cacheDir),
      freeBytes: freeBytes(cacheDir),
      onBattery: (() => { try { return !!onBattery(); } catch { return false; } })(),
      busy: (() => { try { return isBusy() || null; } catch { return null; } })(),
    });
    if (skip) { if (!skip.later) settled = true; return say(skip.why); }
    settled = true;
    log(`[updater] making update.zip from the installed app (${version}, the published zip is ${MB(zip.size)}), so the next update downloads only what changed`);
    const r = await seed({
      sevenZip, bundle: bundleOf(execPath), name: path.basename(execPath), cacheDir, version, zip, clone, taskpolicy,
      onChild: (c) => { child = c; }, stopped: () => quitting,
    });
    log(r.ok
      ? `[updater] update.zip made from the installed app in ${r.seconds} s, and it is ${version}'s published zip byte for byte: the next update downloads only what changed`
      : `[updater] update.zip from the installed app not kept after ${r.seconds} s (${r.why}); the next update downloads in full`);
    return r;
  }

  return {
    upToDate(info) {
      if (settled || timer || running) return;
      timer = setTimeoutImpl(() => {
        timer = null;
        running = attempt(info)
          .catch((e) => { settled = true; log(`[updater] update.zip not made from the installed app: ${e && e.message}`); })
          .finally(() => { running = null; });
        return running;
      }, delayMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
  };
}

module.exports = { forUpdater, seed, skipReason, publishedZip, bundleOf, ZIP_ARGS, ZIP_ENV, UPDATE_ZIP, FAILED, WORK, OUT, DELAY_MS };
