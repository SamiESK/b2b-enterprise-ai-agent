'use strict';

const { ipcMain, app, shell, clipboard } = require('electron');
const installer = require('../lib/aiAppsInstall');
const { accessFrom } = require('../lib/aiAppsTools');
const links = require('../lib/aiAppsLinks');

function _env() {
  return { platform: process.platform, home: app.getPath('home'), appData: app.getPath('appData') };
}

function _apiBase() {
  return (process.env.API_BASE_URL || 'http://localhost:5050').replace(/\/$/, '');
}

async function _access(api) {
  let sub;
  try { sub = await api.getSubscription(); } catch { return accessFrom(null); }
  return accessFrom(sub);
}

function retireLocalEntries(env) {
  const removed = [];
  for (const target of Object.keys(installer.TARGETS)) {
    try { if (installer.uninstallLocal(target, env).changed) removed.push(target); }
    catch (e) { console.warn(`[ai-apps] could not tidy ${target}: ${e.message}`); }
  }
  return removed;
}

function register({ api }) {
  try {
    const removed = retireLocalEntries(_env());
    if (removed.length) console.log(`[ai-apps] removed the old local connector from ${removed.join(', ')}`);
  } catch (e) { console.warn('[ai-apps] tidy failed:', e.message); }

  ipcMain.handle('ai-apps:status', async () => ({
    ...(await _access(api)),
    url: links.connectorUrl(_apiBase()),
  }));

  ipcMain.handle('ai-apps:open', async (_e, { target } = {}) => {
    const l = links.appLink(target, _apiBase());
    if (!l) return { error: 'Unknown app' };
    const access = await _access(api);
    if (!access.allowed) {
      return access.reason === 'plan'
        ? { error: 'Using QuickMind in other AI apps is included with Pro and Max.', code: 'plan_required', reason: access.reason }
        : { error: 'Couldn’t confirm your plan right now — try again in a moment.', code: 'plan_unverified', reason: access.reason };
    }
    if (l.copy) { try { clipboard.writeText(l.url); } catch { } }
    try { await shell.openExternal(l.link); }
    catch (e) { return { error: `Couldn’t open ${l.label}. Is it installed?`, url: l.url, steps: l.steps }; }
    console.log(`[ai-apps] opened ${target}`);
    return { ok: true, copied: l.copy, url: l.url, steps: l.steps };
  });

  ipcMain.handle('ai-apps:copy-url', () => {
    const url = links.connectorUrl(_apiBase());
    try { clipboard.writeText(url); } catch { }
    return { ok: true, url };
  });

  ipcMain.handle('ai-apps:web-grants', async () => {
    try { return await api.listConnectorGrants(); }
    catch (e) { return { error: e.message, grants: [] }; }
  });

  ipcMain.handle('ai-apps:web-revoke', async (_e, { id } = {}) => {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return { error: 'Invalid id' };
    try { await api.revokeConnectorGrant(id); return { ok: true }; }
    catch (e) { return { error: e.message }; }
  });
}

module.exports = { register, retireLocalEntries };
