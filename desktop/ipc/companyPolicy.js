'use strict';

/**
 * ipc/companyPolicy.js — the windows' side of what a company's admins decide
 * for everyone (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06).
 *
 *   company-policy:get         { active, screenContext: { on, locked }, magicDot, runningApps }
 *   company-policy:set-mine    (key, on) → the person's own flip; refused while an admin locked it
 *   'company-policy:changed'   sent to every window whenever what a person gets changes
 *
 * The policy itself is changed by admins through enterprise:policies-set
 * (ipc/enterprise.js). In QuickMind's own app `active` is false, every switch
 * reads as it always has, and nothing here changes anything.
 */

function register({ ipcMain, BrowserWindow }) {
  const policy = require('../lib/companyPolicy');

  ipcMain.handle('company-policy:get', () => policy.snapshot());

  ipcMain.handle('company-policy:set-mine', (_e, key, on) => {
    if (!policy.KEYS.includes(key)) return { ok: false, error: 'No such setting.' };
    // Screen context goes through its own switch, which every capture path
    // reads and every window hears (ipc/contextPicker.js).
    if (key === 'screenContext') return require('./contextPicker').setScreenContext(on !== false) || { ok: false };
    return policy.setMine(key, on !== false);
  });

  // Every window that draws one of the three switches listens; the rest ignore it.
  policy.onChange(({ policy: snap }) => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send('company-policy:changed', snap); } catch {}
    }
  });
}

module.exports = { register };
