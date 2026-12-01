'use strict';
/**
 * ipc/aiApps.js — Settings → Connect, "Use QuickMind in your AI apps"
 * (ADR 0014, ADR 0015).
 *
 * One button per app, all to the SAME hosted connector (`<API>/mcp`): Claude
 * (web, desktop and phone from one connection), ChatGPT, Gemini, Cursor, and a
 * copyable address for everything else. What each app may read is chosen on
 * QuickMind's consent screen when it connects, and every connection is listed
 * here with Disconnect.
 *
 * ── THE LOCAL CONNECTOR IS RETIRED FROM THE UI ──────────────────────────────
 * ADR 0014 wrote a local stdio server into Claude Desktop's / Cursor's config.
 * Claude listed it as "Local dev", beside the hosted one — two QuickMinds, one
 * confusing. At launch this removes any entry an earlier build wrote (only
 * ours: it carries QM_BRIDGE_FILE), and nothing writes one any more.
 *
 * Pro and Max only: the renderer shows Upgrade on Free, this re-checks before
 * opening anything (fail closed), and the server checks on every call anyway.
 */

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

/** Fail closed — see lib/aiAppsTools.js `accessFrom` for the reasons. */
async function _access(api) {
  let sub;
  try { sub = await api.getSubscription(); } catch { return accessFrom(null); }
  return accessFrom(sub);
}

/** Remove the local-connector entries earlier builds wrote. Exported for tests. */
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

  // "Add to <app>". The URL is built HERE from a fixed table — the renderer
  // names an app, never a link.
  ipcMain.handle('ai-apps:open', async (_e, { target } = {}) => {
    const l = links.appLink(target, _apiBase());
    if (!l) return { error: 'Unknown app' };
    const access = await _access(api);
    if (!access.allowed) {
      return access.reason === 'plan'
        ? { error: 'Using QuickMind in other AI apps is included with Pro and Max.', code: 'plan_required', reason: access.reason }
        : { error: 'Couldn’t confirm your plan right now — try again in a moment.', code: 'plan_unverified', reason: access.reason };
    }
    if (l.copy) { try { clipboard.writeText(l.url); } catch { /* the address is on screen too */ } }
    try { await shell.openExternal(l.link); }
    catch (e) { return { error: `Couldn’t open ${l.label}. Is it installed?`, url: l.url, steps: l.steps }; }
    console.log(`[ai-apps] opened ${target}`);
    return { ok: true, copied: l.copy, url: l.url, steps: l.steps };
  });

  ipcMain.handle('ai-apps:copy-url', () => {
    const url = links.connectorUrl(_apiBase());
    try { clipboard.writeText(url); } catch { /* ignore */ }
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
