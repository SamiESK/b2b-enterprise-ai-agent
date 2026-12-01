import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * "If we make autoDownload = true, will users on Windows have to go through
 * the installer and click Next? Can it just be downloaded?"
 *
 * Updates download in the background and install with no window: on quit
 * (`--updated /S`), or on Restart (`/S --force-run`, the app reopens). That
 * holds only while the install is per-user (Program Files = UAC on every
 * update) and the installer is signed by win.publisherName (the updater
 * refuses anything else). Each of those is pinned here, including the
 * electron-updater behaviour it rests on, so a dependency bump that changes
 * it fails a test instead of a user's update.
 */

// ── The real ipc/updater.js, with electron and electron-updater faked ─────────
const req = createRequire(import.meta.url);
function loadUpdater(opts = {}) {
  const env = { idleSec: 0, idleState: 'active', meetingBusy: false, appVersion: '2.0.4', userData: mkdtempSync(path.join(os.tmpdir(), 'qm-upd-')) };
  if (opts.pending) writeFileSync(path.join(env.userData, 'update-pending.json'), JSON.stringify(opts.pending));
  if (opts.appVersion) env.appVersion = opts.appVersion;
  const handlers = {};
  const sent = [];
  const updater = new EventEmitter();
  updater.checkForUpdates = vi.fn(async () => { updater.emit('update-available', { version: updater.nextVersion }); return {}; });
  updater.downloadUpdate = vi.fn(() => new Promise((resolve, reject) => { updater._finish = (ok) => (ok ? (updater.emit('update-downloaded', { version: updater.nextVersion }), resolve([])) : reject(new Error('net::ERR_CONNECTION_RESET'))); }));
  updater.quitAndInstall = vi.fn();
  updater.setFeedURL = vi.fn();
  updater.nextVersion = '2.0.5';
  const win = {
    isDestroyed: () => false, webContents: { send: (ch, d) => sent.push([ch, d]) },
    visible: false, focused: false,
    isVisible() { return this.visible; }, isMinimized: () => false, isFocused() { return this.focused; },
  };
  const appState = { mainWindow: win, meetingRecording: false, floatingPillRecording: false, stripMicRecording: false, _pillBusyTurn: 0 };
  const fakes = {
    electron: {
      app: { isPackaged: true, on: vi.fn(), getPath: () => env.userData, getVersion: () => env.appVersion },
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
      powerMonitor: { getSystemIdleTime: () => env.idleSec, getSystemIdleState: () => env.idleState },
    },
    'electron-updater': { autoUpdater: updater },
  };
  const set = (id, exports) => { const f = req.resolve(id, { paths: [D] }); req.cache[f] = { id: f, filename: f, loaded: true, exports }; return f; };
  const keys = [set('electron', fakes.electron), set('electron-updater', fakes['electron-updater']),
    set(path.join(D, 'lib/appState.js'), appState),
    set(path.join(D, 'ipc/meeting.js'), { meetingBusy: () => env.meetingBusy })];
  const file = path.join(D, 'ipc/updater.js');
  delete req.cache[file];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  req(file).register();
  const cleanup = () => { for (const k of [...keys, file]) delete req.cache[k]; try { rmSync(env.userData, { recursive: true, force: true }); } catch {} };
  return { updater, handlers, sent, cleanup, env, appState, win, channels: () => sent.map(([c]) => c) };
}
// Settles promise chains under fake timers (setTimeout is faked too).
const tick = () => vi.advanceTimersByTimeAsync(1);

describe('the app downloads and installs updates by itself', () => {
  let u;
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] }); u = loadUpdater(); });
  afterEach(() => { u.cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('installs on the next quit, and the download needs no click', async () => {
    const U = read('ipc/updater.js');
    expect(U).toMatch(/autoUpdater\.autoInstallOnAppQuit = true;/);
    await u.handlers['update:check']();
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(u.channels()).toEqual(['update:progress']);          // never update:available — nothing to click
    u.updater._finish(true); await tick();
    expect(u.channels()).toEqual(['update:progress', 'update:downloaded']);
    expect(await u.handlers['update:get-state']()).toEqual({ status: 'downloaded', version: '2.0.5' });
  });

  it('a re-check of a version already on its way or on disk is silent', async () => {
    await u.handlers['update:check']();
    u.updater.emit('update-available', { version: '2.0.5' });   // the hourly re-check, mid-download
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(u.channels()).toEqual(['update:progress']);
    u.updater._finish(true); await tick();
    u.updater.emit('update-available', { version: '2.0.5' });   // after it is on disk
    u.updater.emit('update-downloaded', { version: '2.0.5' });  // electron-updater re-announces a cached file
    expect(u.channels()).toEqual(['update:progress', 'update:downloaded']);
  });

  it('a failed download clears the state and is not retried every hour, but Check retries it', async () => {
    await u.handlers['update:check']();
    u.updater._finish(false); await tick(); await tick();
    expect(await u.handlers['update:get-state']()).toBe(null);
    u.updater.emit('update-available', { version: '2.0.5' });   // automatic re-check
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    await u.handlers['update:check']();                          // a person asks
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('a Check that finds nothing does not leave "a person asked" behind for the next automatic check', async () => {
    await u.handlers['update:check']();
    u.updater._finish(false); await tick(); await tick();       // 2.0.5 failed → backed off
    u.updater.checkForUpdates.mockImplementationOnce(async () => { u.updater.emit('update-not-available', {}); return {}; });
    await u.handlers['update:check']();
    u.updater.emit('update-available', { version: '2.0.5' });   // a later automatic check
    // The manual Check cleared the back-off, so this one may download — once.
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('Windows keeps checking after a download, so a hotfix published on top of it still arrives', async () => {
    await u.handlers['update:check']();
    u.updater._finish(true); await tick();
    expect(read('ipc/updater.js')).toMatch(/if \(process\.platform === 'darwin' && latest && latest\.status === 'downloaded'\) return;/);
    u.updater.emit('update-available', { version: '2.0.6' });   // the hourly check finds the hotfix
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('a 404 during a download is a failed download, not "this build has no feed"', async () => {
    await u.handlers['update:check']();
    u.updater.emit('error', new Error('HttpError: 404 Not Found'));   // the installer was pruned mid-download
    expect(u.channels()).not.toContain('update:manual');
  });

  it('a download error does not swallow a person\'s Check', async () => {
    await u.handlers['update:check']();
    u.updater._finish(false); await tick(); await tick();
    u.updater.checkForUpdates.mockImplementationOnce(async () => { u.updater.emit('error', new Error('boom')); u.updater.emit('update-available', { version: '2.0.5' }); return {}; });
    await u.handlers['update:check']();
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('a newer version is fetched even right after an older one failed', async () => {
    await u.handlers['update:check']();
    u.updater._finish(false); await tick(); await tick();
    u.updater.emit('update-available', { version: '2.0.6' });
    expect(u.updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('Restart installs silently and reopens the app', async () => {
    await u.handlers['update:check']();
    u.updater._finish(true); await tick();
    // The click is input: idle time is 0 the moment Restart is pressed. It
    // must still restart at once (it waited for a "quiet minute" instead).
    u.env.idleSec = 0; u.win.visible = true; u.win.focused = true;
    expect(u.handlers['update:install']()).toEqual({ ok: true });
    expect(u.updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(u.appState.isQuitting).toBe(true);     // or the window's close handler cancels the quit
  });

  it('Restart while a newer update is still downloading waits for it, then goes through the same checks', async () => {
    await u.handlers['update:check']();             // downloading, not done
    expect(u.handlers['update:install']()).toEqual({ ok: false, deferred: 'the update is still downloading' });
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    u.env.meetingBusy = true;
    u.updater._finish(true); await tick(); minute();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();   // a meeting started meanwhile
    u.env.meetingBusy = false; u.env.idleSec = 60; minute();
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('an install that does not start is undone and tried again later', async () => {
    await downloaded();
    u.env.idleSec = 600; minute();
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30 * 1000);             // still alive: electron-updater declined
    expect(u.appState.isQuitting).toBe(false);
    expect(existsSync(path.join(u.env.userData, 'idle-restart.json'))).toBe(false);
    minute();
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it('never during onboarding', async () => {
    await downloaded();
    u.appState.onboardingWindow = { isDestroyed: () => false };
    u.env.idleSec = 3600; minute(); minute();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  const downloaded = async () => { await u.handlers['update:check'](); u.updater._finish(true); await tick(); };
  const minute = () => vi.advanceTimersByTime(60 * 1000);

  it('restarts by itself once the user has been away 10 minutes, and comes back hidden if it was hidden', async () => {
    await downloaded();
    u.env.idleSec = 120; minute();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    u.env.idleSec = 600; minute();
    expect(u.updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(existsSync(path.join(u.env.userData, 'idle-restart.json'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(u.env.userData, 'idle-restart.json'), 'utf8')).mainVisible).toBe(false);
  });

  it('a two-hour meeting with nobody touching the keyboard is never interrupted; it installs after', async () => {
    await downloaded();
    u.env.meetingBusy = true; u.env.idleSec = 7200;
    for (let i = 0; i < 120; i++) minute();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    u.env.meetingBusy = false; minute();                     // meeting over, notes written, still away
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('never during a dictation, a command turn, or an AI request', async () => {
    await downloaded();
    u.env.idleSec = 900;
    u.appState.floatingPillRecording = true; minute();
    u.appState.floatingPillRecording = false; u.appState._pillBusyTurn = 3; minute();
    u.appState._pillBusyTurn = 0;
    const end = req(path.join(D, 'lib/updateRestart.js')).beginBusy('a chat request'); minute();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    end(); minute();
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('Restart pressed mid-meeting waits, says why, and goes the moment the meeting is done', async () => {
    await downloaded();
    u.env.meetingBusy = true;
    const r = u.handlers['update:install']();
    expect(r.ok).toBe(false);
    expect(r.deferred).toMatch(/meeting/);
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    u.env.meetingBusy = false; u.win.visible = true; u.win.focused = true;
    u.env.idleSec = 4; minute();                     // reading the notes just written: not yet
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    u.env.idleSec = 60; minute();                    // a quiet minute, in front: they asked, it goes
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('a failed download is caught, never an unhandled rejection', () => {
    const U = read('ipc/updater.js');
    expect(U).toMatch(/autoUpdater\.autoDownload = false;/);   // electron-updater's own download promise went unhandled
    expect(U).toMatch(/downloading = autoUpdater\.downloadUpdate\(\)\s*\.catch\(/);
  });
});

// "I didn't click it and tried restarting my computer, and it was still
// telling me to click to restart." Windows ends the app at shutdown rather
// than quitting it, so install-on-quit never ran. Now an update downloaded
// last session installs at the next start, with no click.
describe('an update downloaded last time installs at the next start', () => {
  let u;
  const startup = async () => { vi.advanceTimersByTime(2000); await tick(); u.updater._finish(true); await tick(); };
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { u.cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a download notes itself, so the next start knows', async () => {
    u = loadUpdater();
    await u.handlers['update:check'](); u.updater._finish(true); await tick();
    expect(JSON.parse(readFileSync(path.join(u.env.userData, 'update-pending.json'), 'utf8'))).toEqual({ version: '2.0.5', attempts: 0 });
  });

  it('installs within seconds of starting — QuickMind in front, the user active, nothing clicked', async () => {
    u = loadUpdater({ pending: { version: '2.0.5', attempts: 0 } });
    u.win.visible = true; u.win.focused = true; u.env.idleSec = 0;
    await startup();
    expect(u.updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(JSON.parse(readFileSync(path.join(u.env.userData, 'update-pending.json'), 'utf8')).attempts).toBe(1);
  });

  it('waits for a meeting or dictation started in the first seconds, then goes', async () => {
    u = loadUpdater({ pending: { version: '2.0.5', attempts: 0 } });
    u.env.meetingBusy = true;
    await startup();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
    u.env.meetingBusy = false;
    vi.advanceTimersByTime(5000);
    expect(u.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('a hotfix that has to download first, finishing minutes in, is left to the idle rule', async () => {
    u = loadUpdater({ pending: { version: '2.0.5', attempts: 0 } });
    u.updater.nextVersion = '2.0.6';
    vi.advanceTimersByTime(2000); await tick();
    vi.advanceTimersByTime(3 * 60 * 1000);           // a long download; the user is working meanwhile
    u.updater._finish(true); await tick();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('a version that already installed is forgotten, and nothing restarts', async () => {
    u = loadUpdater({ pending: { version: '2.0.5', attempts: 1 }, appVersion: '2.0.5' });
    expect(existsSync(path.join(u.env.userData, 'update-pending.json'))).toBe(false);
  });

  it('two failed starts for one version stop it trying at start: no restart loop', async () => {
    u = loadUpdater({ pending: { version: '2.0.5', attempts: 2 } });
    vi.advanceTimersByTime(8000); await tick();      // the ordinary 8 s check: nothing waiting at start
    u.updater._finish(true); await tick();
    expect(u.updater.quitAndInstall).not.toHaveBeenCalled();
  });
});

describe('the bell stays quiet until the update is ready', () => {
  const N = read('src/overlay/notifications.js');

  it('progress only moves a row that already exists', () => {
    const at = N.indexOf('window.electronAPI?.onUpdateProgress?.(');
    const handler = N.slice(at, N.indexOf('});', at));
    expect(handler).toMatch(/if \(!_items\.some\(\(i\) => i\.kind === 'update' && i\.state === 'downloading'\)\) return;/);
  });

  it('re-sync on open does not surface a background download', () => {
    const at = N.indexOf("} else if (s.status === 'downloading') {");
    expect(at).toBeGreaterThan(-1);
    expect(N.slice(at, at + 160)).toMatch(/return;/);
  });

  it('"Update ready" still appears, so a restart now stays possible', () => {
    expect(N).toMatch(/window\.electronAPI\?\.onUpdateDownloaded\?\.\(/);
    expect(N).toMatch(/title: 'Update ready'/);
  });
});

describe('what electron-updater does with those settings (node_modules)', () => {
  const base = read('node_modules/electron-updater/out/BaseUpdater.js');
  const nsis = read('node_modules/electron-updater/out/NsisUpdater.js');

  it('install-on-quit runs silent', () => {
    expect(base).toMatch(/this\.app\.onQuit\(/);
    expect(base).toMatch(/this\.install\(true, false\);/);
  });

  it('silent means the NSIS installer gets /S, and force-run gets --force-run', () => {
    expect(nsis).toMatch(/const args = \["--updated"\];\s*if \(options\.isSilent\) \{\s*args\.push\("\/S"\);/);
    expect(nsis).toMatch(/if \(options\.isForceRunAfter\) \{\s*args\.push\("--force-run"\);/);
  });
});

describe('Windows installs are per-user, so updates need no admin prompt', () => {
  const pkg = JSON.parse(read('package.json'));
  const NSH = read('build/installer.nsh');

  it('the assisted installer is not per-machine', () => {
    expect(pkg.build.nsis.oneClick).toBe(false);
    expect(pkg.build.nsis.perMachine).toBe(false);
    expect(pkg.build.nsis.selectPerMachineByDefault).not.toBe(true);
  });

  it('a new install is forced to "Only for me", unless an all-users copy already exists; the uninstaller still asks', () => {
    expect(NSH).toMatch(/!macro customInstallMode\s+!ifndef BUILD_UNINSTALLER\s+\$\{if\} \$hasPerMachineInstallation != "1"\s+StrCpy \$isForceCurrentInstall "1"\s+\$\{endIf\}\s+!endif\s+!macroend/);
  });

  it('an update never force-kills the app while it is saving notes on quit, and a fresh install kills only this user\'s copy', () => {
    const init = NSH.slice(NSH.indexOf('!macro customInit'), NSH.indexOf('!macroend', NSH.indexOf('!macro customInit')));
    expect(init).toMatch(/\$\{ifNot\} \$\{isUpdated\}\s+nsExec::ExecToLog/);
    // ${APP_EXECUTABLE_FILENAME} is QuickMind.exe in QuickMind's build, the company's in a company's (ADR 0037).
    expect(init).toMatch(/taskkill \/f \/im "\$\{APP_EXECUTABLE_FILENAME\}" \/fi "USERNAME eq %USERNAME%"/);
  });

  it('electron-builder still offers that hook and still reads the existing install first', () => {
    const ui = read('node_modules/app-builder-lib/templates/nsis/multiUserUi.nsh');
    expect(ui).toMatch(/!ifmacrodef customInstallmode\s+!insertmacro customInstallMode/i);
    expect(ui).toMatch(/\$\{if\} \$isForceCurrentInstall == "1"/);
    const assisted = read('node_modules/app-builder-lib/templates/nsis/assistedInstaller.nsh');
    expect(assisted).toMatch(/ReadRegStr \$perMachineInstallationFolder HKLM/);
  });

  it('the updater only accepts installers signed by this publisher', () => {
    expect(pkg.build.win.publisherName).toBe('Sami Eskirjeh');
  });
});

describe('the Windows release builds refuse to ship without signing or the glass', () => {
  const wf = (f) => readFileSync(path.join(D, '..', '.github', 'workflows', f), 'utf8');
  const job = (src, name) => {
    const at = src.indexOf(`\n  ${name}:`);
    expect(at, `${name} job`).toBeGreaterThan(-1);
    const next = src.slice(at + 2).search(/\n {2}[a-z][\w-]*:\n/);
    return next === -1 ? src.slice(at) : src.slice(at, at + 2 + next);
  };

  // A company's app has no meeting engine, so no whisper gate (company-build.test.js).
  it('apps.yml windows', () => {
    const j = job(wf('apps.yml'), 'windows');
    expect(j).toMatch(/runs-on: windows-/);
    for (const gate of ["QM_REQUIRE_SIGNING: '1'", "QM_REQUIRE_BACKDROP: '1'"]) {
      expect(j, `apps.yml windows lacks ${gate}`).toContain(gate);
    }
  });

  it('the backdrop build turns a failed compile into a failed release under that gate', () => {
    const b = read('native/qm-backdrop/scripts/build.js');
    expect(b).toMatch(/const REQUIRE = process\.env\.QM_REQUIRE_BACKDROP === '1';/);
    expect(b).toMatch(/if \(REQUIRE\) \{\s*console\.error\([^)]*\);\s*process\.exit\(1\);/);
  });

  it('a release cannot skip the backdrop build', () => {
    const b = read('native/qm-backdrop/scripts/build.js');
    expect(b).toMatch(/if \(REQUIRE\) bail\('QM_SKIP_BACKDROP_BUILD=1 and QM_REQUIRE_BACKDROP=1/);
  });

  it('build:win builds the backdrop, and the installer carries it outside the asar', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['build:win']).toMatch(/npm run build:backdrop &&[^]*electron-builder --win/);
    expect(pkg.build.files).toContain('native/qm-backdrop/prebuilds/**');
    expect(pkg.build.asarUnpack).toContain('native/qm-backdrop/prebuilds/**');
  });

  it('the Windows native modules are signed — only the Windows x64 builds, never another platform\'s binary', () => {
    const exts = JSON.parse(read('package.json')).build.win.signExts;
    // electron-builder walks with path.sep and matches with endsWith, so on the
    // Windows runner these are backslash suffixes.
    expect(exts).toEqual(['win32-x64\\qm_backdrop.node', 'win32_x64\\koffi.node', 'win32-x64\\uiohook-napi.node', 'skia.win32-x64-msvc.node']);
    // A bare ".node" would hand the linux/darwin/freebsd builds koffi and
    // uiohook ship to signtool, which fails.
    expect(exts).not.toContain('.node');
  });

  it('apps.yml windows proves the glass shipped and is signed before it publishes', () => {
    const j = job(wf('apps.yml'), 'windows');
    const verify = j.indexOf('- name: Verify the glass backdrop shipped and is signed');
    expect(verify).toBeGreaterThan(j.indexOf('- name: Build Windows'));
    const publish = j.indexOf("- name: Publish to the company's update feed");
    expect(publish).toBeGreaterThan(-1);
    expect(verify).toBeLessThan(publish);
    expect(j).toContain("$f = 'dist-company/win-unpacked/resources/app.asar.unpacked/native/qm-backdrop/prebuilds/win32-x64/qm_backdrop.node'");
    expect(j).toMatch(/if \(\$sig\.Status -ne 'Valid'\) \{ throw/);
    expect(j).toMatch(/-notmatch 'CN=Sami Eskirjeh'\) \{ throw/);
  });
});
