'use strict';


function register({ ipcMain, BrowserWindow }) {
  const policy = require('../lib/companyPolicy');

  ipcMain.handle('company-policy:get', () => policy.snapshot());

  ipcMain.handle('company-policy:set-mine', (_e, key, on) => {
    if (!policy.KEYS.includes(key)) return { ok: false, error: 'No such setting.' };
    if (key === 'screenContext') return require('./contextPicker').setScreenContext(on !== false) || { ok: false };
    return policy.setMine(key, on !== false);
  });

  policy.onChange(({ policy: snap }) => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send('company-policy:changed', snap); } catch {}
    }
  });
}

module.exports = { register };
