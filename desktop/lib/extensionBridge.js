'use strict';

/**
 * extensionBridge.js — desktop side of the QuickMind Connector extension.
 *
 * The sanctioned, zero-toggle path to full page text from Chromium browsers:
 *   desktop ⇄ (local socket) ⇄ qm-native-host broker ⇄ (native messaging) ⇄
 *   QuickMind Connector extension ⇄ active tab's document.body.innerText.
 *
 * Every profile and signed-in account works; no "Allow JavaScript from Apple
 * Events", no AppleScript, no accessibility-tree caps. When the extension
 * isn't installed (or its service worker is momentarily dead), requests time
 * out fast and callers fall back to the existing extraction ladder — this
 * bridge only ever ADDS a better first rung.
 *
 * init() is called once at app boot:
 *   1. Starts a local socket server (unix socket; named pipe on Windows).
 *   2. macOS: registers the native-messaging host with installed Chromium
 *      browsers — copies the broker script + a launcher into userData (the
 *      packaged app's scripts live inside asar, which plain node can't read)
 *      and writes each browser's NativeMessagingHosts manifest. Idempotent.
 *
 * getActiveTabText(timeoutMs) → { url, title, text } | null.
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const EXT_ID = 'koeojbomcinnjheoaddnijidhlfdobna'; // pinned by "key" in extension/manifest.json
const HOST_NAME = 'com.quickmind.connector';

let _server = null;
let _hostConn = null;         // most recent live broker connection
let _reqId = 0;
const _pending = new Map();   // id → { resolve, timer }

function _sockPath() {
  if (process.platform === 'win32') return '\\\\.\\pipe\\quickmind-ext-bridge';
  // sun_path is capped (~104 bytes) — keep it short and per-user in tmpdir.
  return path.join(os.tmpdir(), `qm-ext-${process.getuid ? process.getuid() : 'u'}.sock`);
}

// ── Local socket server (broker connects here) ───────────────────────────────
function _startServer() {
  const sock = _sockPath();
  if (process.platform !== 'win32') { try { fs.unlinkSync(sock); } catch {} }
  _server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'host-hello') {
          _hostConn = conn;
          console.log('[QM ext] connector attached (broker pid ' + (msg.pid || '?') + ')');
          continue;
        }
        const p = _pending.get(msg.id);
        if (p) { _pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg); }
      }
    });
    const drop = () => { if (_hostConn === conn) _hostConn = null; };
    conn.on('close', drop);
    conn.on('error', drop);
  });
  _server.on('error', (e) => console.warn('[QM ext] bridge server error:', e.message));
  _server.listen(sock);
  return sock;
}

// ── Native-messaging host registration (macOS) ───────────────────────────────
// Copies the broker out of the (possibly asar-packed) app, writes a launcher
// that runs it under the current runtime (ELECTRON_RUN_AS_NODE works for both
// the packaged binary and dev Electron), and drops the host manifest into
// every installed Chromium browser's NativeMessagingHosts dir. Idempotent —
// rewrites only when content differs.
function _registerHost(sockPath) {
  if (process.platform !== 'darwin') return; // Windows needs registry keys — tracked separately
  const { app } = require('electron');
  const dir = app.getPath('userData');

  const hostSrc = path.join(__dirname, '..', 'scripts', 'qm-native-host.js');
  const hostDst = path.join(dir, 'qm-native-host.js');
  const launcher = path.join(dir, 'qm-native-host.sh');

  const _writeIfChanged = (file, content, mode) => {
    try { if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return; } catch {}
    fs.writeFileSync(file, content, mode ? { mode } : undefined);
  };

  try {
    const hostJs = fs.readFileSync(hostSrc, 'utf8'); // readable even inside asar from Electron
    _writeIfChanged(hostDst, hostJs);
    _writeIfChanged(launcher,
      `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${process.execPath}" "${hostDst}" "${sockPath}"\n`,
      0o755);
    try { fs.chmodSync(launcher, 0o755); } catch {}

    const manifest = JSON.stringify({
      name: HOST_NAME,
      description: 'QuickMind Connector broker',
      path: launcher,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ID}/`],
    }, null, 2);

    const home = os.homedir();
    const browsers = [
      'Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary',
      'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge', 'Arc/User Data',
    ];
    for (const b of browsers) {
      const base = path.join(home, 'Library', 'Application Support', b);
      if (!fs.existsSync(base)) continue; // only registers with browsers actually installed
      const hostsDir = path.join(base, 'NativeMessagingHosts');
      try {
        fs.mkdirSync(hostsDir, { recursive: true });
        _writeIfChanged(path.join(hostsDir, `${HOST_NAME}.json`), manifest);
      } catch {}
    }
    console.log('[QM ext] native host registered (launcher: ' + launcher + ')');
  } catch (e) {
    console.warn('[QM ext] native host registration failed:', e.message);
  }
}

// ── Loadable extension copy ──────────────────────────────────────────────────
// Chrome's "Load unpacked" needs a real folder — the app's own extension/
// files live inside asar in packaged builds, which Chrome can't read. Deploy
// a copy into userData at boot (idempotent) and point the install prompt at
// it; works identically for dev runs.
const EXT_FILES = ['manifest.json', 'background.js', 'README.md'];
function _deployExtensionCopy() {
  const { app } = require('electron');
  const dst = path.join(app.getPath('userData'), 'quickmind-extension');
  try {
    fs.mkdirSync(dst, { recursive: true });
    for (const f of EXT_FILES) {
      const content = fs.readFileSync(path.join(__dirname, '..', 'extension', f), 'utf8');
      const target = path.join(dst, f);
      try { if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) continue; } catch {}
      fs.writeFileSync(target, content);
    }
  } catch (e) { console.warn('[QM ext] extension deploy failed:', e.message); }
  return dst;
}

// ── Install prompt (JIT, permissionGuard-style) ──────────────────────────────
// Shown when a Chrome extraction runs WITHOUT the extension attached: once
// per boot, with a persistent opt-out (marker file — this module has no
// settings store). force=true (the Settings "Fix" button) bypasses both.
let _promptedThisBoot = false;
function _optOutMarker() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), '.qm-ext-prompt-optout');
}
async function promptInstallOnce(force = false) {
  if (process.platform !== 'darwin') return; // no host registration on Windows yet — a prompt would dead-end
  if (!force) {
    if (_promptedThisBoot) return;
    try { if (fs.existsSync(_optOutMarker())) return; } catch {}
  }
  _promptedThisBoot = true;
  try {
    const { dialog, shell, clipboard } = require('electron');
    const dir = _deployExtensionCopy();
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'Read pages perfectly',
      message: 'Install the QuickMind browser extension',
      detail: 'It reads the full page you\'re viewing — every Chrome profile and account, no Chrome settings required.\n\n1. Open chrome://extensions in Chrome\n2. Turn on "Developer mode" (top right)\n3. Click "Load unpacked" and pick the folder that opens\n\nThe folder path is also on your clipboard.',
      buttons: ['Show Folder', 'Not Now', "Don't Ask Again"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      try { clipboard.writeText(dir); } catch {}
      shell.openPath(dir).catch(() => {});
    } else if (response === 2) {
      try { fs.writeFileSync(_optOutMarker(), String(Date.now())); } catch {}
    }
  } catch (e) { console.warn('[QM ext] install prompt failed:', e.message); }
}

// ── Public API ───────────────────────────────────────────────────────────────
function init() {
  if (_server) return;
  try {
    const sock = _startServer();
    _registerHost(sock);
    if (process.platform === 'darwin') _deployExtensionCopy();
  } catch (e) {
    console.warn('[QM ext] init failed:', e.message);
  }
}

/** Ask the extension for the active tab's full text. Resolves null when the
 *  extension isn't installed/awake in time — callers fall back. */
function getActiveTabText(timeoutMs = 1200) {
  return new Promise((resolve) => {
    if (!_hostConn) return resolve(null);
    const id = ++_reqId;
    const timer = setTimeout(() => { _pending.delete(id); resolve(null); }, timeoutMs);
    _pending.set(id, { resolve: (msg) => resolve(msg && msg.ok ? { url: msg.url, title: msg.title, text: msg.text } : null), timer });
    try { _hostConn.write(JSON.stringify({ id, type: 'get-active-tab-text' }) + '\n'); }
    catch { clearTimeout(timer); _pending.delete(id); resolve(null); }
  });
}

/** True when the extension's broker is currently attached. */
function isConnected() { return !!_hostConn; }

module.exports = { init, getActiveTabText, isConnected, promptInstallOnce };
