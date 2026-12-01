'use strict';

/**
 * Insights → the icons of the apps on its lists ("Where your words go",
 * "Where you ask"). The page sends the names it is showing; main answers with
 * the icon it has for each (lib/appIconLookup), only the ones found, and the
 * page keeps the monogram for the rest.
 */
const { ipcMain, nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { state } = require('../lib/appState');
const { createResolver, mdfindArgs } = require('../lib/appIconLookup');

/** Spotlight's binary by its path: a packaged app's PATH is not the shell's. */
const MDFIND = '/usr/bin/mdfind';

/** Spotlight, bounded: two seconds, only the app folders that exist (a scope
 *  that is not there made the whole search answer nothing), [] on any failure. */
function _mdfind(query) {
  return new Promise((resolve) => {
    const args = mdfindArgs(query, { home: os.homedir(), exists: (p) => fs.existsSync(p) });
    if (!args) return resolve([]);
    try {
      const child = execFile(MDFIND, args, { timeout: 2000, maxBuffer: 64 * 1024 }, (err, stdout) => {
        if (err) return resolve([]);
        resolve(String(stdout || '').split('\n').map((s) => s.trim()).filter((s) => s.endsWith('.app')));
      });
      child.on('error', () => resolve([]));
    } catch { resolve([]); }
  });
}

/** QuickMind's own icon, the way the permission coach draws it (a company's
 *  app: the company's, lib/brand.js appImage). */
function _ownIcon() {
  try {
    const own = require('../lib/brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
    if (!own) return null;
    const img = nativeImage.createFromPath(own);
    return img && !img.isEmpty() ? img.resize({ width: 64, height: 64 }).toDataURL() : null;
  } catch { return null; }
}

let _resolver = null;
function resolver() {
  if (_resolver) return _resolver;
  _resolver = createResolver({
    platform: process.platform,
    home: os.homedir(),
    known: () => {
      const ft = require('../lib/focusTracker');
      return { recentApps: state.recentApps || [], iconCache: state._appIconCache || {}, iconPathOf: ft.getIconPath };
    },
    exists: (p) => fs.existsSync(p),
    mdfind: _mdfind,
    appIcon: async (p) => {
      const r = await require('../lib/macCapture').resolveMacAppIcon(p);
      return r && r.dataUrl ? r.dataUrl : null;
    },
    domainFor: (n) => require('../lib/titleDomainHints').domainFromTitle(n),
    favicon: (domain) => require('../lib/focusTracker').fetchFavicon(`https://${domain}/`),
    ownIcon: _ownIcon,
  });
  return _resolver;
}

function register() {
  ipcMain.handle('insights:app-icons', async (_e, names) => {
    try { return await resolver().resolveMany(names); } catch { return {}; }
  });
}

module.exports = { register };
