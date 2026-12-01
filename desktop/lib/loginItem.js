'use strict';

/**
 * loginItem.js — one place that manages "launch QuickMind at login".
 *
 * Registers through the Windows registry Run key under a STABLE value name and
 * the CURRENT executable path, so every write updates ONE value instead of
 * leaving a second behind. The "two QuickMind entries in Settings → Startup"
 * bug came from the default registry name/path drifting across a reinstall or
 * version bump, so a fresh registration didn't overwrite the old one.
 */

const path = require('path');
const fs = require('fs');

// Stable registry value name — never derive it from app.getName()/exe (which can
// differ between builds and cause a duplicate under a second name).
const LOGIN_ITEM_NAME = 'QuickMind';

/** Enable/disable launch-at-login idempotently (one canonical entry). No-op in dev. */
function setLoginItem(app, enabled) {
  if (!app || !app.isPackaged) return;
  try {
    if (process.platform === 'win32') {
      app.setLoginItemSettings({
        openAtLogin: !!enabled,
        name: LOGIN_ITEM_NAME,   // pin the registry value name → always overwrites, never duplicates
        path: process.execPath,  // pin the CURRENT exe → an update can't strand a stale path
        args: ['--hidden'],      // start minimized at login (see main.js isLoginLaunch)
      });
    } else {
      app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true });
    }
  } catch (e) {
    console.warn('[login-item] set failed:', e.message);
  }
}

/**
 * Remove any QuickMind shortcut sitting in the per-user Startup folder. We manage
 * launch-at-login via the registry Run key, so a Startup-folder shortcut is always
 * a stray duplicate (a second "QuickMind" in Settings → Startup). Safe + targeted:
 * only ever deletes QuickMind*.lnk in %APPDATA%\...\Startup.
 */
function pruneStrayStartupShortcuts(app) {
  if (!app || !app.isPackaged || process.platform !== 'win32') return;
  try {
    const dir = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    for (const f of fs.readdirSync(dir)) {
      if (/^quickmind.*\.lnk$/i.test(f)) {
        try {
          fs.unlinkSync(path.join(dir, f));
          console.log(`[login-item] removed stray Startup-folder shortcut: ${f}`);
        } catch { /* locked/permission — leave it */ }
      }
    }
  } catch { /* no Startup folder or unreadable — nothing to prune */ }
}

module.exports = { LOGIN_ITEM_NAME, setLoginItem, pruneStrayStartupShortcuts };
