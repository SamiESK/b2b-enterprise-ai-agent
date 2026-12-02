'use strict';


const { app, ipcMain } = require('electron');
const state = require('../lib/appState');
const restart = require('../lib/updateRestart');

function _send(channel, data) {
  for (const w of [state.mainWindow]) {
    try { if (w && !w.isDestroyed()) w.webContents.send(channel, data); } catch {}
  }
}

const MANUAL_URL = process.platform === 'darwin' ? 'https://tryquickmind.com/download/mac' : 'https://tryquickmind.com/download/windows';

function _registerUnavailable(why) {
  console.log(`[updater] auto-update disabled: ${why}`);
  ipcMain.handle('update:get-state', () => null);
  const unavailable = () => ({ ok: false, error: `unavailable: ${why}` });
  ipcMain.handle('update:check', unavailable);
  _menuCheck = async () => ({ ok: false, error: `unavailable: ${why}` });
  ipcMain.handle('update:download', unavailable);
  ipcMain.handle('update:install', () => {});
}

function register({ disabled = null, company = null, setClientInfo = null } = {}) {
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
  const _report = (state, version) => {
    try { if (typeof setClientInfo === 'function') setClientInfo({ update: version ? `${state}:${version}` : state }); } catch { }
  };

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
      if (company) { _registerUnavailable('the company\'s update feed could not be set'); return; }
    }
  }
  const manualUrl = company ? null : MANUAL_URL;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  require('../lib/updateSignature').lengthen(autoUpdater);

  let latest = null;
  const userData = app.getPath('userData');
  let launchInstall = restart.installOnLaunch(userData, app.getVersion());
  if (launchInstall) console.log(`[updater] ${launchInstall.version} was downloaded last time — installing it at this start`);
  const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
  let failed = null;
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

  autoUpdater.on('update-available', (info) => {
    const version = info?.version || '';
    const asked = userAsked; userAsked = false;
    if (latest && latest.version === version && (latest.status === 'downloading' || latest.status === 'downloaded')) {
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
    if (latest && latest.version && latest.version !== version) restartAsked = false;
    latest = { status: 'downloading', version, percent: 0 };
    _send('update:progress', { percent: 0, version });
    _startDownload(version);
  });
  const seeder = require('../lib/updateSeed').forUpdater({ autoUpdater, app, isBusy: _busyForSeed });
  autoUpdater.on('update-not-available', (info) => { _report('none'); _send('update:none', {}); seeder.upToDate(info); });
  autoUpdater.on('download-progress', (p) => {
    const percent = Math.round(p?.percent || 0);
    if (latest) latest = { ...latest, status: 'downloading', percent };
    _send('update:progress', { percent });
  });
  autoUpdater.on('update-downloaded', (info) => {
    if (latest && latest.status === 'downloaded' && latest.version === (info?.version || '')) return;
    failed = null;
    console.log(`[updater] update downloaded: ${info?.version}`);
    _report('downloaded', info?.version || '');
    latest = { status: 'downloaded', version: info?.version || '' };
    restart.writePending(userData, latest.version);
    _send('update:downloaded', { version: info?.version || '' });
    _armIdleRestart();
    if (launchInstall) _launchInstall();
  });

  let idleTimer = null;
  let restartAsked = false;
  let lastBlocker = null;

  function _snapshot() {
    let meetingBusy = !!state.meetingRecording;
    try { meetingBusy = meetingBusy || require('../lib/companyFeatures').meetingsIpc().meetingBusy(); } catch { }
    const w = state.mainWindow;
    let mainInFront = false;
    try { mainInFront = !!(w && !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused()); } catch {}
    let idleSec = 0, locked = false;
    try {
      const { powerMonitor } = require('electron');
      idleSec = powerMonitor.getSystemIdleTime();
      locked = powerMonitor.getSystemIdleState(restart.IDLE_RESTART_S) === 'locked';
    } catch { }
    let callActive = false;
    try { callActive = !!require('../lib/micUsage').getMicMeetingApp(state); } catch { }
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

  function _busyForSeed() {
    const s = _snapshot();
    if (s.meetingBusy) return 'a meeting';
    if (s.callActive) return 'a call';
    if (s.dictating) return 'dictation';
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
    state.isQuitting = true;
    try { require('../lib/authRemember').keepForRestart(); } catch { }
    try { autoUpdater.quitAndInstall(true, true); } catch (e) { console.warn('[updater] quitAndInstall failed:', e.message); }
    const undo = setTimeout(() => {
      console.warn('[updater] the app did not quit for the update — will try again');
      state.isQuitting = false;
      try { require('../lib/authRemember').cancelRestart(); } catch { }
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

  const LAUNCH_WINDOW_MS = 45 * 1000;
  const launchStartedAt = Date.now();
  let launchRetry = null;
  function _launchInstall() {
    if (!launchInstall || !latest || latest.status !== 'downloaded') return;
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

  ipcMain.handle('update:get-state', () => latest);

  const _manualReason = (msg) => /latest(-mac)?\.yml|404|Cannot find|ENOENT|status code 4\d\d/i.test(String(msg || ''));
  autoUpdater.on('error', (err) => {
    if (manualUrl && !downloading && _manualReason(err?.message)) _send('update:manual', { url: manualUrl, reason: err?.message || '' });
  });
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
  ipcMain.handle('update:install', () => {
    restartAsked = true;
    if (latest && latest.status === 'downloaded') {
      if (_tryRestart(true)) return { ok: true };
      _armIdleRestart();
      return { ok: false, deferred: lastBlocker || 'busy' };
    }
    return { ok: false, deferred: 'the update is still downloading' };
  });

  let _lastCheck = 0;
  const _checkNow = () => {
    _lastCheck = Date.now();
    if (process.platform === 'darwin' && latest && latest.status === 'downloaded') return;
    autoUpdater.checkForUpdates().catch(() => {});
  };
  setTimeout(_checkNow, launchInstall ? 2000 : 8000);
  setInterval(_checkNow, 60 * 60 * 1000);
  app.on('browser-window-focus', () => {
    if (Date.now() - _lastCheck > 10 * 60 * 1000) _checkNow();
  });
  console.log(`[updater] auto-update enabled — feed: ${feedUrl || 'app-update.yml (build publish config)'}`);
}

let _menuCheck = async () => ({ ok: false, error: 'updater not started' });
function checkNow() { return _menuCheck(); }

module.exports = { register, checkNow };
