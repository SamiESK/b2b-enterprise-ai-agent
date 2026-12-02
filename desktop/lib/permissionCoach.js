'use strict';


const path = require('path');

function _screenPaneName() {
  try {
    const major = parseInt(String(require('os').release()).split('.')[0], 10);
    if (major >= 24) return 'Screen & System Audio Recording';
  } catch {}
  return 'Screen Recording';
}

const COACH = {
  accessibility: {
    label: 'Accessibility',
    granted() {
      try { return require('electron').systemPreferences.isTrustedAccessibilityClient(false); }
      catch { return false; }
    },
  },
  screen: {
    label: _screenPaneName(),
    relaunch: true,
    granted() {
      try { return require('electron').systemPreferences.getMediaAccessStatus('screen') === 'granted'; }
      catch { return false; }
    },
  },
  fullDisk: {
    label: 'Full Disk Access',
    relaunch: true,
    granted() {
      if (process.platform !== 'darwin') return true;
      const fs = require('fs');
      const os = require('os');
      const probes = [
        path.join(os.homedir(), 'Library', 'Messages', 'chat.db'),
        path.join(os.homedir(), 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db'),
        path.join(os.homedir(), 'Library', 'Safari', 'Bookmarks.plist'),
      ];
      for (const p of probes) {
        try { if (fs.existsSync(p)) { fs.closeSync(fs.openSync(p, 'r')); return true; } } catch {}
      }
      return false;
    },
  },
};

let _win = null;
let _kind = null;
let _poll = null;
let _autoClose = null;
let _openTimer = null;
let _freshWindow = false;
let _ipcWired = false;

function _ownBundlePath() {
  const m = process.execPath.match(/^(.*?\.app)\/Contents\/MacOS\//);
  return m ? m[1] : process.execPath;
}

function _responsibleBundlePath() {
  try {
    const { execSync } = require('child_process');
    let pid = process.ppid;
    for (let hop = 0; hop < 12 && pid && pid > 1; hop++) {
      const out = execSync(`ps -o ppid=,comm= -p ${pid}`, { encoding: 'utf8' }).trim();
      const m2 = out.match(/^(\d+)\s+(.*)$/s);
      if (!m2) break;
      const m = m2[2].trim().match(/^(.*?\.app)\//);
      if (m && m[1] !== _ownBundlePath()) return m[1];
      pid = parseInt(m2[1], 10);
    }
  } catch {}
  return null;
}

function _targetBundlePath() {
  try { if (require('electron').app.isPackaged) return _ownBundlePath(); } catch {}
  return _responsibleBundlePath() || _ownBundlePath();
}

function _displayNameFor(bundle) {
  const { execSync } = require('child_process');
  for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
    try {
      const v = execSync(`/usr/libexec/PlistBuddy -c "Print :${key}" "${bundle}/Contents/Info.plist"`, { encoding: 'utf8' }).trim();
      if (v) return v;
    } catch {}
  }
  return bundle.endsWith('.app') ? path.basename(bundle, '.app') : 'QuickMind';
}

let _target = null;
let _targetName = 'QuickMind';
let _targetIconImg = null;
let _targetIconUrl = null;
let _granted = false;

function _prepTarget() {
  _target = _targetBundlePath();
  _targetName = _displayNameFor(_target);
  _targetIconImg = null;
  _targetIconUrl = null;
  if (_target === _ownBundlePath()) {
    try {
      const { nativeImage } = require('electron');
      const own = require('./brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
      const img = own ? nativeImage.createFromPath(own) : null;
      if (img && !img.isEmpty()) {
        _targetIconImg = img;
        _targetIconUrl = img.resize({ width: 128, height: 128 }).toDataURL();
      }
    } catch {}
    return;
  }

  const target = _target;
  (async () => {
    try {
      const { resolveMacAppIcon } = require('./macCapture');
      const got = await resolveMacAppIcon(target);
      if (!got || !got.dataUrl || target !== _target) return;
      const { nativeImage } = require('electron');
      const img = nativeImage.createFromDataURL(got.dataUrl);
      if (!img || img.isEmpty()) return;
      _targetIconImg = img;
      _targetIconUrl = img.resize({ width: 64, height: 64 }).toDataURL();
      _sendState(_granted);
    } catch {}
  })();
}

function _dragIcon() {
  if (_targetIconImg && !_targetIconImg.isEmpty()) return _targetIconImg.resize({ width: 64, height: 64 });
  const { nativeImage } = require('electron');
  const own = require('./brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
  const img = own ? nativeImage.createFromPath(own) : nativeImage.createEmpty();
  return img.isEmpty() ? img : img.resize({ width: 64, height: 64 });
}

const FUSE_SETTLE_MS = 5000;
let _fuseSettle = null;

function _fusePath() {
  return path.join(require('electron').app.getPath('userData'), 'coach-window.fuse');
}
function _appVersion() {
  try { return require('electron').app.getVersion(); } catch { return '0'; }
}
function _fuseTripped() {
  let raw;
  try { raw = require('fs').readFileSync(_fusePath(), 'utf8').trim(); } catch { return null; }
  if (!raw) return null;
  const [ver, ...rest] = raw.split('|');
  if (ver !== _appVersion()) {
    console.log(`[coach] fuse from a different build (${ver} ≠ ${_appVersion()}) — clearing and re-arming`);
    _clearFuse();
    return null;
  }
  return rest.join('|') || 'unknown step';
}
function _armFuse(step) {
  try { require('fs').writeFileSync(_fusePath(), `${_appVersion()}|${step} @ ${new Date().toISOString()}`); } catch {}
}
function _clearFuse() {
  clearTimeout(_fuseSettle); _fuseSettle = null;
  try { require('fs').unlinkSync(_fusePath()); } catch {}
}

function _stopTimers() {
  clearInterval(_poll); _poll = null;
  clearTimeout(_autoClose); _autoClose = null;
  clearTimeout(_openTimer); _openTimer = null;
}

function hidePermissionCoach() {
  _stopTimers();
  _clearFuse();
  _kind = null;
  _hideHighlight();
  const w = _win; _win = null;
  try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
}

function _syncHighlight() {
  try {
    if (!_anchor || !_kind || _granted || !_win || _win.isDestroyed() || !_win.isVisible()) return;
    require('./permissionHighlight').showHighlight(_anchor, _win.getBounds(), _targetName);
  } catch (e) { console.warn(`[coach] highlight failed: ${e && e.message}`); }
}
function _hideHighlight() {
  try { require('./permissionHighlight').hideHighlight(); } catch { }
}

function _wireIpc() {
  if (_ipcWired) return;
  _ipcWired = true;
  const { ipcMain } = require('electron');

  try {
    require('electron').app.on('before-quit', () => {
      if (_fuseSettle) {
        console.log('[coach] clean quit inside the settle window — clearing the fuse (not a crash)');
        _clearFuse();
      }
    });
  } catch {}

  ipcMain.on('perm-coach-drag', (e) => {
    try { e.sender.startDrag({ file: _target || _ownBundlePath(), icon: _dragIcon() }); } catch (err) {
      console.warn('[perm-coach] startDrag failed:', err.message);
    }
  });
  ipcMain.on('perm-coach-close', () => hidePermissionCoach());
  ipcMain.on('perm-coach-restart', () => {
    console.log(`[coach] ${_kind}: restarting to apply the grant`);
    try { require('./authRemember').keepForRestart(); } catch { }
    try {
      const { app } = require('electron');
      app.relaunch();
      app.quit();
    } catch (e) { console.warn('[coach] relaunch failed:', e && e.message); }
  });
}

function _sendState(granted) {
  if (!_win || _win.isDestroyed() || !_kind) return;
  _granted = !!granted;
  if (_granted) _hideHighlight();
  const payload = {
    kind: _kind,
    label: COACH[_kind].label,
    appName: _targetName,
    icon: _targetIconUrl,
    granted: !!granted,
    relaunch: !!COACH[_kind].relaunch,
  };
  try { _win.webContents.send('perm-coach-state', payload); } catch {}
}

let _anchor = null;
let _anchorTries = 0;

const COACH_W = 620;
const COACH_H = 196;
const COACH_H_RELAUNCH = 272;
function _cardHeight(kind) {
  return (kind && COACH[kind] && COACH[kind].relaunch) ? COACH_H_RELAUNCH : COACH_H;
}

function _place(win) {
  const { screen } = require('electron');
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = d.workArea;
  try { win.setSize(COACH_W, _cardHeight(_kind)); } catch {}
  const [w, h] = win.getSize();

  let x, y;
  if (_anchor) {
    x = Math.round(_anchor.x + (_anchor.w - w) / 2);
    y = Math.round(_anchor.y + _anchor.h + 12);
  } else {
    x = Math.round(wa.x + (wa.width - w) / 2);
    y = Math.round(wa.y + wa.height - h - 28);
  }
  x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - w - 8));
  y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - h - 8));
  win.setPosition(x, y);
}

function _probeAnchor(onFound) {
  if (process.platform !== 'darwin') return;
  const { findWindow, SETTINGS_APP_NAMES } = require('./macWindowProbe');
  const attempt = () => {
    if (_anchorTries >= 4 || !_kind) return;
    _anchorTries += 1;
    findWindow(SETTINGS_APP_NAMES, (b) => {
      if (b) {
        _anchor = b;
        console.log(`[coach] anchored to ${b.owner} ${b.w}x${b.h}@${b.x},${b.y}`);
        try { onFound(); } catch {}
        return;
      }
      setTimeout(attempt, 450);
    });
  };
  attempt();
}

function showPermissionCoach(kind) {
  if (process.platform !== 'darwin') return;
  const spec = COACH[kind];
  if (!spec) return;
  try { if (spec.granted()) return; } catch {}
  _wireIpc();
  _stopTimers();
  _kind = kind;
  _granted = false;
  _anchor = null;
  _anchorTries = 0;
  _hideHighlight();

  clearTimeout(_openTimer);
  _openTimer = setTimeout(() => {
    _openTimer = null;
    if (_kind !== kind) return;
    try { if (spec.granted()) return; } catch {}
    _build(kind, spec);
  }, 250);
}

function _build(kind, spec) {
  const tripped = _fuseTripped();
  if (tripped) {
    console.warn(`[coach] ${kind}: STOOD DOWN — a previous attempt never came back (at: ${tripped}). The Settings pane still opens; only the drag-helper bar is disabled. Delete ${_fusePath()} to re-arm.`);
    return;
  }
  _armFuse(`${kind}: preparing target`);

  console.log(`[coach] ${kind}: preparing target`);
  _prepTarget();

  if (!_win || _win.isDestroyed()) {
    const { BrowserWindow, screen } = require('electron');

    const W = COACH_W, H = _cardHeight(kind);
    let pos = null;
    try {
      const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      pos = { x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + wa.height - H - 28) };
    } catch {}

    console.log(`[coach] ${kind}: creating window`);
    _armFuse(`${kind}: creating window`);
    _win = new BrowserWindow({
      width: W,
      height: H,
      ...(pos || {}),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      show: false,
      hasShadow: false,
      ...(process.platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, '..', 'preload-permission-coach.js'),
      },
    });
    require('./windowList').keepOutOfWindowList(_win);
    console.log(`[coach] ${kind}: window created`);

    const _step = (label, fn) => {
      console.log(`[coach] ${kind}: applying ${label}`);
      try { fn(); } catch (e) { console.warn(`[coach] ${kind}: ${label} failed: ${e && e.message}`); }
    };
    _step('movable:false', () => _win.setMovable(false));

    try { _win.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
    try { _win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
    const created = _win;
    created.on('closed', () => { if (_win === created) { _win = null; _stopTimers(); } });
    console.log(`[coach] ${kind}: loading page`);
    _freshWindow = true;
    try { _win.loadFile(path.join(__dirname, '..', 'permission-coach.html')); } catch {}
  }

  const w = _win;

  _probeAnchor(() => { try { if (!w.isDestroyed() && _win === w) { _place(w); _syncHighlight(); } } catch {} });

  const reveal = () => {
    if (!w || w.isDestroyed() || _win !== w) return;
    _place(w);
    _sendState(false);
    try { if (!w.isVisible()) w.showInactive(); } catch {}
    let where = '?';
    try { const b = w.getBounds(); where = `${b.width}x${b.height}@${b.x},${b.y} visible=${w.isVisible()}`; } catch {}
    console.log(`[coach] ${_kind}: shown — ${where}`);
    _armFuse(`${_kind}: settling after show`);
    clearTimeout(_fuseSettle);
    _fuseSettle = setTimeout(() => { _fuseSettle = null; _clearFuse(); }, FUSE_SETTLE_MS);
    _syncHighlight();
  };
  if (_freshWindow) { _freshWindow = false; w.webContents.once('did-finish-load', reveal); }
  else if (w.webContents.isLoading()) w.webContents.once('did-finish-load', reveal);
  else reveal();

  _poll = setInterval(() => {
    try {
      if (!_win || _win.isDestroyed()) { _stopTimers(); return; }
      if (!spec.granted()) return;
      _stopTimers();
      _clearFuse();
      _sendState(true);
      _autoClose = setTimeout(() => hidePermissionCoach(), 4500);
    } catch {}
  }, 900);
}

module.exports = { showPermissionCoach, hidePermissionCoach, _screenPaneName };
