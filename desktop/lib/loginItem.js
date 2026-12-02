'use strict';


const path = require('path');
const fs = require('fs');

const LOGIN_ITEM_NAME = 'QuickMind';

function setLoginItem(app, enabled) {
  if (!app || !app.isPackaged) return;
  try {
    if (process.platform === 'win32') {
      app.setLoginItemSettings({
        openAtLogin: !!enabled,
        name: LOGIN_ITEM_NAME,
        path: process.execPath,
        args: ['--hidden'],
      });
    } else {
      app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true });
    }
  } catch (e) {
    console.warn('[login-item] set failed:', e.message);
  }
}

function pruneStrayStartupShortcuts(app) {
  if (!app || !app.isPackaged || process.platform !== 'win32') return;
  try {
    const dir = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    for (const f of fs.readdirSync(dir)) {
      if (/^quickmind.*\.lnk$/i.test(f)) {
        try {
          fs.unlinkSync(path.join(dir, f));
          console.log(`[login-item] removed stray Startup-folder shortcut: ${f}`);
        } catch { }
      }
    }
  } catch { }
}

module.exports = { LOGIN_ITEM_NAME, setLoginItem, pruneStrayStartupShortcuts };
