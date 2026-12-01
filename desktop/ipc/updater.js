'use strict';

/**
 * updater.js — In-app auto-update (the "New update available → click to update"
 * flow). Uses electron-updater against a self-hosted generic feed, so end users
 * never see GitHub or any web page.
 *
 * Host: set UPDATE_FEED_URL (shipped in the client env) to the base URL serving
 * the build output — latest.yml + the installer (.exe / .blockmap, or the mac
 * equivalents). e.g. https://downloads.quickmind.app/  Any static host works
 * (object store, CDN, your own server). The package.json `publish` block makes
 * electron-builder generate latest.yml at build time; this points the running
 * app at wherever you actually host it.
 *
 * IMPORTANT: the app's `version` in package.json must INCREMENT every release —
 * the updater compares versions, so shipping 1.0.0 forever means no update is
 * ever detected.
 *
 * Flow (silent, nobody has to click anything): check on startup, every hour
 * and on focus → an update found is downloaded in the background straight away
 * (_startDownload) → it installs silently (the NSIS installer with `--updated
 * /S`, no pages, no Next buttons) at the first of:
 *   · the NEXT START of QuickMind — after a computer restart, or reopening it.
 *     The download is noted (update-pending.json); at start the updater checks
 *     early, electron-updater re-finds the installer in its cache, and it
 *     installs and reopens (_launchInstall). This is what makes "I restarted
 *     my PC" mean "I'm on the new version", as with Slack, Discord or Chrome:
 *     Windows ENDS the app at shutdown rather than quitting it, so
 *     install-on-quit alone never ran then;
 *   · a quit (autoInstallOnAppQuit);
 *   · nobody using QuickMind for 10 minutes (lib/updateRestart.js);
 *   · "Restart now", for anyone who wants it sooner (quitAndInstall(true,
 *     true): `/S --force-run`, the app reopens by itself).
 * Nothing pops up while it downloads; the bell says "Update ready" once it is
 * on disk. Settings ▸ the version footer shows the progress.
 *
 * Silent install on Windows needs two things the build owns: a per-user
 * install (nsis.perMachine false — Program Files would need a UAC prompt on
 * every update), and a signed installer (win.publisherName: the updater
 * refuses an update not signed by that publisher; auto-update.yml sets
 * QM_REQUIRE_SIGNING so an unsigned build fails instead of shipping).
 */

const { app, ipcMain } = require('electron');
const state = require('../lib/appState');
const restart = require('../lib/updateRestart');

function _send(channel, data) {
  for (const w of [state.mainWindow]) {
    try { if (w && !w.isDestroyed()) w.webContents.send(channel, data); } catch {}
  }
}

// Where a build without a feed gets its update: the site's fixed download route
// for this platform (website/public/_redirects).
const MANUAL_URL = process.platform === 'darwin' ? 'https://tryquickmind.com/download/mac' : 'https://tryquickmind.com/download/windows';

/** No updater: every channel the renderer can invoke still answers, cleanly. */
function _registerUnavailable(why) {
  console.log(`[updater] auto-update disabled: ${why}`);
  ipcMain.handle('update:get-state', () => null);
  const unavailable = () => ({ ok: false, error: `unavailable: ${why}` });
  ipcMain.handle('update:check', unavailable);
  _menuCheck = async () => ({ ok: false, error: `unavailable: ${why}` });
  ipcMain.handle('update:download', unavailable);
  ipcMain.handle('update:install', () => {});
}

/**
 * @param {{ disabled?: string|null, company?: { id: string, feedUrl: string }|null, setClientInfo?: Function }} opts
 *   disabled  why there are no updates (a development run, a company build
 *             without a feed of its own); null to run them
 *   company   a company's own build whose baked feed main.js checked is the
 *             company's folder (lib/companyFeed.js): it updates from there and
 *             ONLY there
 *   setClientInfo  apiClient's: how the update stands rides on every request
 */
function register({ disabled = null, company = null, setClientInfo = null } = {}) {
  // No updates in dev (unpackaged) — electron-updater requires a packaged app.
  // Nor in a company's app without a feed of its own (ADR 0037): QuickMind's
  // feed would replace it with QuickMind. `disabled` says why.
  // Still register every channel the renderer can invoke, so the bell's query
  // on load and the Settings footer's "Check for updates" click get a clean
  // answer instead of a 'No handler registered' error in the main log. The
  // footer reads `unavailable` and shows "Updates: installed app only".
  if (!app.isPackaged || disabled) {
    _registerUnavailable(disabled || 'a development run has no updater');
    return;
  }

  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    console.warn('[updater] electron-updater unavailable:', e.message);
    return;
  }
  // How the update stands rides on every request (x-qm-update), so a company's
  // admins can see whose app keeps failing to update (ADR 0037 addendum
  // 2026-11-06, phase 3). Never allowed to touch the update itself.
  const _report = (state, version) => {
    try { if (typeof setClientInfo === 'function') setClientInfo({ update: version ? `${state}:${version}` : state }); } catch { /* a detail */ }
  };

  // The feed comes from the publish config baked into the build (app-update.yml).
  // UPDATE_FEED_URL, if present, overrides it at runtime — handy for pointing a
  // build at a different host without rebuilding.
  //
  // NEVER IN A COMPANY'S APP. The client env is QuickMind's
  // (scripts/make-client-env.js ships UPDATE_FEED_URL), and QuickMind's feed
  // would replace the company's app with QuickMind. A company's app is pointed
  // at the feed it was built with, its own folder, which main.js checked.
  const feedOverride = company ? null : process.env.UPDATE_FEED_URL;
  if (company && process.env.UPDATE_FEED_URL && process.env.UPDATE_FEED_URL !== company.feedUrl) {
    console.log('[updater] UPDATE_FEED_URL ignored: a company\'s app updates only from its own feed');
  }
  const feedUrl = feedOverride || (company && company.feedUrl) || null;
  if (feedUrl) {
    try {
      autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl, channel: 'latest' });
      console.log(`[updater] feed ${feedOverride ? 'override' : 'of the company'}: ${feedUrl}`);
    } catch (e) {
      console.warn('[updater] setFeedURL failed:', e.message);
      // A company's app never falls back to whatever else it might reach.
      if (company) { _registerUnavailable('the company\'s update feed could not be set'); return; }
    }
  }
  // Where a build without a feed manifest sends people: QuickMind's download
  // page, which a company's app never offers (it would be QuickMind's app).
  const manualUrl = company ? null : MANUAL_URL;

  // The download starts by itself (_startDownload below), not through
  // electron-updater's autoDownload: a re-check of a version that is already
  // downloading or downloaded must stay silent, and a version whose download
  // failed must not be fetched again every hour (hundreds of MB, metered
  // connections included). autoDownload re-ran the download on every check.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;     // install it silently on the next quit
  // Windows: the downloaded installer's signature check gets 3 minutes, not
  // electron-updater's 20 s (lib/updateSignature.js). On a tester's PC it
  // took 22 s, and every download was thrown away. Same check, same verdicts.
  require('../lib/updateSignature').lengthen(autoUpdater);

  // Remember the latest update status so a renderer that loads AFTER the event
  // fired (slow load, or the overlay was opened from the tray later) can pull it
  // via 'update:get-state' instead of missing the one-shot push forever.
  let latest = null;
  const userData = app.getPath('userData');
  // An update downloaded last session and not yet installed: install it at
  // this start (see the flow above).
  let launchInstall = restart.installOnLaunch(userData, app.getVersion());
  if (launchInstall) console.log(`[updater] ${launchInstall.version} was downloaded last time — installing it at this start`);
  // A version whose download failed is not retried automatically for a day.
  // "Check for updates" clears it: a person asking is a retry.
  const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
  let failed = null;   // { version, at }
  let downloading = null;
  let userAsked = false;

  function _startDownload(version) {
    if (downloading) return;
    _report('downloading', version);
    downloading = autoUpdater.downloadUpdate()
      .catch((e) => {
        console.warn(`[updater] download of ${version} failed: ${e?.message}`);
        _report('failed', version);
        failed = { version, at: Date.now() };
        if (latest && latest.status === 'downloading') latest = null;
      })
      .finally(() => { downloading = null; });
  }

  // Found → downloading, reported as progress, not as "available": there is
  // nothing for the user to click. The bell ignores progress it did not ask
  // for, so a background download is silent.
  autoUpdater.on('update-available', (info) => {
    const version = info?.version || '';
    const asked = userAsked; userAsked = false;
    if (latest && latest.version === version && (latest.status === 'downloading' || latest.status === 'downloaded')) {
      // Already on its way or on disk. A person who pressed Check gets the
      // state back; an automatic re-check stays quiet.
      if (asked) {
        if (latest.status === 'downloaded') _send('update:downloaded', { version });
        else _send('update:progress', { percent: latest.percent || 0, version });
      }
      return;
    }
    if (!asked && failed && failed.version === version && Date.now() - failed.at < RETRY_AFTER_MS) {
      console.log(`[updater] ${version} failed to download recently — not retrying until tomorrow or a manual check`);
      return;
    }
    console.log(`[updater] update available: ${version} — downloading in the background`);
    // A Restart pressed for an older version was not a yes to this one.
    if (latest && latest.version && latest.version !== version) restartAsked = false;
    latest = { status: 'downloading', version, percent: 0 };
    _send('update:progress', { percent: 0, version });
    _startDownload(version);
  });
  // A Mac installed from the dmg has no update.zip, the file its updater
  // compares a new version with, so its first update would come down whole.
  // Once the feed says this version is current, it is made from the installed
  // app and kept only if it is the published zip byte for byte
  // (lib/updateSeed.js, ADR 0042). Never during a meeting, call, dictation or
  // command; nothing on Windows.
  const seeder = require('../lib/updateSeed').forUpdater({ autoUpdater, app, isBusy: _busyForSeed });
  autoUpdater.on('update-not-available', (info) => { _report('none'); _send('update:none', {}); seeder.upToDate(info); });
  autoUpdater.on('download-progress', (p) => {
    const percent = Math.round(p?.percent || 0);
    if (latest) latest = { ...latest, status: 'downloading', percent };
    _send('update:progress', { percent });
  });
  autoUpdater.on('update-downloaded', (info) => {
    if (latest && latest.status === 'downloaded' && latest.version === (info?.version || '')) return;   // already said
    failed = null;
    console.log(`[updater] update downloaded: ${info?.version}`);
    _report('downloaded', info?.version || '');
    latest = { status: 'downloaded', version: info?.version || '' };
    restart.writePending(userData, latest.version);   // so the next start installs it
    _send('update:downloaded', { version: info?.version || '' });
    _armIdleRestart();
    if (launchInstall) _launchInstall();
  });

  // ── Restart into the update when nobody will notice (lib/updateRestart.js) ──
  // The app rarely quits (close minimises, it lives in the tray), so waiting
  // for a quit could mean days on an old version with the new one on disk.
  // Once downloaded, ask every minute; restart the first time nothing is
  // running and the user is away (10 min without input) or the screen is
  // locked. `restartAsked` is the user's Restart, deferred while a meeting,
  // dictation or command runs: it goes the moment that work ends.
  let idleTimer = null;
  let restartAsked = false;
  let lastBlocker = null;

  function _snapshot() {
    let meetingBusy = !!state.meetingRecording;
    try { meetingBusy = meetingBusy || require('../lib/companyFeatures').meetingsIpc().meetingBusy(); } catch { /* module not loaded: the flag alone */ }
    const w = state.mainWindow;
    let mainInFront = false;
    try { mainInFront = !!(w && !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused()); } catch {}
    let idleSec = 0, locked = false;
    try {
      const { powerMonitor } = require('electron');
      idleSec = powerMonitor.getSystemIdleTime();
      locked = powerMonitor.getSystemIdleState(restart.IDLE_RESTART_S) === 'locked';
    } catch { /* unknown: idleSec 0 reads as active, never restarts */ }
    let callActive = false;
    try { callActive = !!require('../lib/micUsage').getMicMeetingApp(state); } catch { /* unknown: not a call */ }
    let signedOut = !w || (() => { try { return w.isDestroyed(); } catch { return true; } })();
    if (state.onboardingWindow) { try { signedOut = signedOut || !state.onboardingWindow.isDestroyed(); } catch {} }
    return {
      signedOut,
      meetingBusy,
      dictating: !!(state.floatingPillRecording || state.stripMicRecording || state.overlayMicActive),
      commandTurn: !!state._pillBusyTurn,
      aiInFlight: restart.busyNow(),
      callActive,
      mainInFront, idleSec, locked,
      asked: restartAsked,
    };
  }

  // What would make a background zip of the app unwelcome right now.
  function _busyForSeed() {
    const s = _snapshot();
    if (s.meetingBusy) return 'a meeting';
    if (s.callActive) return 'a call';
    if (s.dictating) return 'dictation';
    // aiInFlight is the list of what is running (restart.busyNow), [] when nothing.
    if (s.commandTurn || (s.aiInFlight && s.aiInFlight.length)) return 'a command';
    return null;
  }

  function _restartNow(why) {
    clearInterval(idleTimer); idleTimer = null;
    const w = state.mainWindow;
    let mainVisible = false;
    try { mainVisible = !!(w && !w.isDestroyed() && w.isVisible() && !w.isMinimized()); } catch {}
    const userData = app.getPath('userData');
    restart.writeMarker(userData, { mainVisible });
    console.log(`[updater] installing ${latest?.version} now (${why}) — silent, and the app reopens`);
    // Quitting from here on: the main window's close handler cancels a close
    // unless this is set, and on a Mac the native updater closes the windows
    // before before-quit runs, so the restart would hang.
    state.isQuitting = true;
    // An update is not the user quitting: a this-run-only sign-in ("Remember
    // me" off) comes back with the app (lib/authRemember.js).
    try { require('../lib/authRemember').keepForRestart(); } catch { /* best effort */ }
    try { autoUpdater.quitAndInstall(true, true); } catch (e) { console.warn('[updater] quitAndInstall failed:', e.message); }
    // Still here 30 s later = the install did not start (electron-updater's
    // install() can decline without throwing). Undo and try again later.
    const undo = setTimeout(() => {
      console.warn('[updater] the app did not quit for the update — will try again');
      state.isQuitting = false;
      try { require('../lib/authRemember').cancelRestart(); } catch { /* best effort */ }
      restart.consumeMarker(userData);
      _armIdleRestart();
    }, 30 * 1000);
    if (undo.unref) undo.unref();
  }

  function _tryRestart(pressedNow = false, why = null) {
    if (!latest || latest.status !== 'downloaded') { clearInterval(idleTimer); idleTimer = null; return false; }
    const snap = _snapshot();
    if (pressedNow) snap.asked = 'now';
    const blocker = restart.restartBlocker(snap);
    if (blocker) {
      if (blocker !== lastBlocker) console.log(`[updater] update ${latest.version} waiting: ${blocker}`);
      lastBlocker = blocker;
      return false;
    }
    _restartNow(why || (restartAsked ? 'you pressed Restart' : 'nobody is using QuickMind'));
    return true;
  }

  // ── At start: install the update downloaded last session ─────────────────
  // Runs once the cached installer is re-found (update-downloaded). Only
  // running work stops it (as for Restart now: a meeting, dictation or command
  // started in the first seconds) or no window yet / signed out; it retries
  // for LAUNCH_WINDOW_MS, then leaves it to the idle restart. Each try that
  // starts an install counts an attempt, so a broken installer stops after
  // LAUNCH_ATTEMPTS starts instead of restarting the app forever.
  const LAUNCH_WINDOW_MS = 45 * 1000;
  const launchStartedAt = Date.now();
  let launchRetry = null;
  function _launchInstall() {
    if (!launchInstall || !latest || latest.status !== 'downloaded') return;
    // Only at START. A hotfix found at start has to download first, which can
    // take minutes; by then the user is working, and the idle rule decides.
    if (Date.now() - launchStartedAt > LAUNCH_WINDOW_MS) {
      console.log(`[updater] ${latest.version} arrived after start — the idle restart will install it`);
      launchInstall = null;
      return;
    }
    if (restart.compareVersions(latest.version, app.getVersion()) <= 0) { launchInstall = null; return; }
    clearTimeout(launchRetry); launchRetry = null;
    const pending = restart.readPending(userData) || { version: latest.version, attempts: 0 };
    restart.writePending(userData, latest.version, pending.attempts + 1);
    if (_tryRestart(true, 'it was downloaded last time — installing at start')) { launchInstall = null; return; }
    // Blocked: undo the attempt (nothing was started) and try again shortly.
    restart.writePending(userData, latest.version, pending.attempts);
    if (Date.now() - launchStartedAt < LAUNCH_WINDOW_MS) {
      launchRetry = setTimeout(_launchInstall, 5000);
      if (launchRetry.unref) launchRetry.unref();
    } else {
      console.log(`[updater] ${latest.version} not installed at start (${lastBlocker}) — the idle restart will`);
      launchInstall = null;
    }
  }

  function _armIdleRestart() {
    if (idleTimer) return;
    idleTimer = setInterval(_tryRestart, restart.CHECK_EVERY_MS);
    if (idleTimer.unref) idleTimer.unref();
  }
  autoUpdater.on('error', (err) => {
    console.warn('[updater] error:', err?.message);
    _send('update:error', { message: err?.message || 'Update error' });
  });

  // Pull-based fallback: the bell calls this on load to render any pending update
  // even if it missed the live push.
  ipcMain.handle('update:get-state', () => latest);

  // No feed manifest = no auto-update for THIS build, not a broken check. The
  // Mac build ships unsigned (`publish:mac -- --dmg-only` uploads the dmg and
  // nothing else, and electron-updater refuses to install unsigned apps), so
  // latest-mac.yml is a 404 by design until the app is signed. The footer
  // turns that into "Get the latest from the website" instead of an error.
  const _manualReason = (msg) => /latest(-mac)?\.yml|404|Cannot find|ENOENT|status code 4\d\d/i.test(String(msg || ''));
  // A CHECK that finds no manifest. Not a download error: a 404 on an
  // installer the next publish pruned mid-download is a failed download (it
  // is retried), not "this build has no feed".
  autoUpdater.on('error', (err) => {
    if (manualUrl && !downloading && _manualReason(err?.message)) _send('update:manual', { url: manualUrl, reason: err?.message || '' });
  });
  // The menu bar's "Check for updates…": the same check as the Settings
  // button, and it says what it found (a download starts on its own).
  _menuCheck = async () => {
    userAsked = true;
    failed = null;
    try {
      const r = await autoUpdater.checkForUpdates();
      const version = (r && r.updateInfo && r.updateInfo.version) || '';
      const available = r && typeof r.isUpdateAvailable === 'boolean'
        ? r.isUpdateAvailable
        : !!(version && version !== app.getVersion());
      return { ok: true, available, version };
    } catch (e) {
      return { ok: false, error: e.message, manual: !!manualUrl && _manualReason(e.message), url: manualUrl };
    } finally { userAsked = false; }
  };
  ipcMain.handle('update:check', async () => {
    userAsked = true;
    failed = null;
    try { await autoUpdater.checkForUpdates(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message, manual: !!manualUrl && _manualReason(e.message), url: manualUrl }; }
    // Consumed by this check's update-available, or by nothing: never left
    // for a later automatic check, and never cleared by an unrelated error.
    finally { userAsked = false; }
  });
  ipcMain.handle('update:download', async () => {
    try {
      if (latest && latest.status === 'downloaded') return { ok: true };
      _startDownload(latest?.version || '');
      await downloading;
      return latest && latest.status === 'downloaded' ? { ok: true } : { ok: false, error: 'Download failed' };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  // Restart now: silent (`/S`, no installer window) and reopen afterwards
  // (`--force-run`). The defaults ran the installer with its window showing.
  // Never under a meeting, a dictation or a running command: then it waits
  // for that to end and says so ({ deferred: reason }).
  ipcMain.handle('update:install', () => {
    restartAsked = true;
    if (latest && latest.status === 'downloaded') {
      // The press: restart now unless a meeting, dictation or command is
      // running (then wait for it, and a quiet minute after).
      if (_tryRestart(true)) return { ok: true };
      _armIdleRestart();
      return { ok: false, deferred: lastBlocker || 'busy' };
    }
    // A newer version is still downloading (the bell can still show the older
    // one's Restart): the request stands and goes through the same checks
    // once it is on disk (update-downloaded arms the timer).
    return { ok: false, deferred: 'the update is still downloading' };
  });

  // Check shortly after launch, then every hour — and whenever the main window
  // regains focus (throttled to once per 10 min), so an app left running still
  // hears about new versions within minutes of the user actually looking at it.
  let _lastCheck = 0;
  const _checkNow = () => {
    _lastCheck = Date.now();
    // Windows keeps checking after a download: a hotfix published on top of it
    // must replace it, and a re-check of the same version is silent (above).
    // A Mac stops here: there every check re-runs Squirrel's own download.
    if (process.platform === 'darwin' && latest && latest.status === 'downloaded') return;
    autoUpdater.checkForUpdates().catch(() => {});
  };
  // Sooner when an update is waiting from last session: it is in the cache,
  // so the check re-finds it in a moment and the install happens before the
  // user is far into anything.
  setTimeout(_checkNow, launchInstall ? 2000 : 8000);
  setInterval(_checkNow, 60 * 60 * 1000);
  app.on('browser-window-focus', () => {
    if (Date.now() - _lastCheck > 10 * 60 * 1000) _checkNow();
  });
  console.log(`[updater] auto-update enabled — feed: ${feedUrl || 'app-update.yml (build publish config)'}`);
}

// Set by register(): packaged builds check, development runs say they cannot.
let _menuCheck = async () => ({ ok: false, error: 'updater not started' });
function checkNow() { return _menuCheck(); }

module.exports = { register, checkNow };
