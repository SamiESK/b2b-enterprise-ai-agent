'use strict';

/**
 * ipc/enterprise.js — a company's app talking to its organization (ADR 0037):
 * who I am in it, and, for its admins, its people and invitations
 * (the Admin pages, and the last setup step, "Invite your team"), and the
 * AI the organization runs on (Admin › AI models & keys).
 *
 * Every answer is { ok: true, ...data } or { ok: false, error } with the
 * server's own sentence, which never names QuickMind. QuickMind's own app
 * registers these too and they answer "not part of an organization".
 */

function register({ ipcMain, api, auth = null }) {
  const brand = require('../lib/brand');
  const msg = (e, fallback) => (e && e.body && e.body.error) || (e && e.message && !/^API error/.test(e.message) ? e.message : null) || fallback;
  const call = (fn) => async (_e, ...args) => {
    if (!brand.isEnterprise()) return { ok: false, error: "You're not part of an organization." };
    try { return { ok: true, ...(await fn(...args)) }; }
    catch (e) { return { ok: false, error: msg(e, 'Something went wrong. Try again.'), code: e && e.body && e.body.code }; }
  };

  ipcMain.handle('brand:get-async', () => brand.get());
  ipcMain.handle('enterprise:me', call(() => api.enterpriseMe()));
  ipcMain.handle('enterprise:people', call(() => api.enterprisePeople()));
  ipcMain.handle('enterprise:invite', call((emails, role) => api.enterpriseInvite(emails, role)));
  ipcMain.handle('enterprise:resend', call((id) => api.enterpriseResendInvite(id)));
  ipcMain.handle('enterprise:revoke', call((id) => api.enterpriseRevokeInvite(id)));
  ipcMain.handle('enterprise:set-role', call((userId, role) => api.enterpriseSetRole(userId, role)));
  ipcMain.handle('enterprise:remove', call((userId) => api.enterpriseRemoveMember(userId)));
  ipcMain.handle('enterprise:domain-join', call((on) => api.enterpriseSetDomainJoin(on)));

  // What the admins decide for everyone (ADR 0037, addendum 2026-11-06):
  // screen context, MagicDot and the running apps in the + menu. The server
  // lets only admins change it; the admin's own app takes the new policy at
  // once instead of at its next refresh (lib/companyPolicy.js).
  const policy = require('../lib/companyPolicy');
  const CHOICES = policy.CHOICES;
  ipcMain.handle('enterprise:policies', call(() => api.enterprisePolicies()));
  ipcMain.handle('enterprise:policies-set', call(async (patch = {}) => {
    const clean = {};
    for (const k of policy.KEYS) if (CHOICES.includes(patch[k])) clean[k] = patch[k];
    const r = await api.enterpriseSetPolicies(clean);
    if (r && r.policies) policy.apply(r.policies, { reason: 'changed by this admin' });
    return r;
  }));

  // Admin › AI models & keys (ADR 0037 addendum 2026-11-06, phase 2), its
  // admins only (the server refuses anyone else): a key per provider, a model
  // per task, a monthly budget that warns. Every answer is the whole page. A
  // pasted key passes through here once, on its way to the server, and is
  // never logged or kept.
  const PROVIDERS = ['anthropic', 'openai', 'openrouter'];
  const provider = (fn) => (p, ...rest) => {
    if (!PROVIDERS.includes(p)) throw Object.assign(new Error('Pick OpenRouter, Anthropic or OpenAI.'), { body: { error: 'Pick OpenRouter, Anthropic or OpenAI.' } });
    return fn(p, ...rest);
  };
  ipcMain.handle('enterprise:ai', call(() => api.enterpriseAi()));
  ipcMain.handle('enterprise:ai-key-set', call(provider((p, input = {}) => api.enterpriseAiSetKey(p, {
    apiKey: String(input.apiKey || ''),
    workspaceId: input.workspaceId ? String(input.workspaceId) : undefined,
    acknowledgeTraining: input.acknowledgeTraining === true,
  }))));
  ipcMain.handle('enterprise:ai-key-check', call(provider((p) => api.enterpriseAiCheckKey(p))));
  ipcMain.handle('enterprise:ai-key-remove', call(provider((p) => api.enterpriseAiRemoveKey(p))));
  ipcMain.handle('enterprise:ai-models', call((input = {}) => api.enterpriseAiSetModels(input.mode === 'per_task'
    ? { mode: 'per_task', commands: String(input.commands || ''), quick: String(input.quick || ''), long: String(input.long || ''), web: String(input.web || '') }
    : { mode: 'auto' })));
  ipcMain.handle('enterprise:ai-budget', call((input = {}) => api.enterpriseAiSetBudget({
    limitUsd: input.limitUsd == null || input.limitUsd === '' ? null : String(input.limitUsd),
    warnPct: Number(input.warnPct) || 80,
  })));

  // The organization's own data sources (MCP servers, ADR 0040). Anyone in
  // the company lists them and connects or disconnects their own account; the
  // server lets only admins add, change or remove one. Adding and signing in
  // open the browser through ipc/auth.js; the result arrives as
  // 'org-mcp-updated' / 'org-mcp-error'.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const id = (fn) => (serverId, ...rest) => {
    if (!UUID_RE.test(String(serverId || ''))) throw Object.assign(new Error('That data source is gone.'), { body: { error: 'That data source is gone.' } });
    return fn(String(serverId), ...rest);
  };
  const signIn = async (args) => {
    if (!auth || typeof auth.connectCompanyMcpAppBound !== 'function') throw new Error('Signing in is not available right now.');
    const r = await auth.connectCompanyMcpAppBound(args);
    if (r && r.error) throw new Error(r.error);
    return r || {};
  };
  ipcMain.handle('enterprise:mcp-list', call(() => api.enterpriseMcpServers()));
  ipcMain.handle('enterprise:mcp-add', call((input = {}) => signIn({ add: {
    name: String(input.name || ''), serverUrl: String(input.serverUrl || ''),
    description: String(input.description || ''), signIn: input.signIn === 'each' ? 'each' : 'shared',
  } })));
  ipcMain.handle('enterprise:mcp-sign-in', call(id((serverId) => signIn({ id: serverId }))));
  ipcMain.handle('enterprise:mcp-update', call(id((serverId, patch = {}) => api.enterpriseUpdateMcpServer(serverId, {
    ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
    ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
    ...(Array.isArray(patch.enabledTools) ? { enabledTools: patch.enabledTools.map(String) } : {}),
  }))));
  ipcMain.handle('enterprise:mcp-refresh', call(id((serverId) => api.enterpriseRefreshMcpTools(serverId))));
  ipcMain.handle('enterprise:mcp-remove', call(id((serverId) => api.enterpriseRemoveMcpServer(serverId))));
  ipcMain.handle('enterprise:mcp-disconnect', call(id((serverId) => api.enterpriseDisconnectMcpServer(serverId))));

  // Microsoft 365 (ADR 0043, addendum 2026-11-08): the company's OWN Microsoft
  // app, registered by its IT. Everyone reads whether it is there; its admins
  // save its three values (the server checks them with Microsoft first) and
  // remove it. A pasted secret passes through here once, on its way to the
  // server, and is never logged or kept.
  ipcMain.handle('enterprise:microsoft', call(() => api.enterpriseMicrosoft()));
  ipcMain.handle('enterprise:microsoft-save', call((input = {}) => api.enterpriseMicrosoftSave({
    clientId: String(input.clientId || '').trim(),
    tenantId: String(input.tenantId || '').trim(),
    secret: String(input.secret || '').trim(),
  })));
  ipcMain.handle('enterprise:microsoft-remove', call(() => api.enterpriseMicrosoftRemove()));

  // Admin › Activity (ADR 0037 addendum 2026-11-06, phase 3), its admins only
  // (the server refuses anyone else, and always answers for the admin's own
  // organization): details of requests, never what anyone asked. Each read
  // passes only the filters the page offers.
  ipcMain.handle('enterprise:activity', call((input = {}) => api.enterpriseActivity(activityRange(input))));
  ipcMain.handle('enterprise:activity-people', call((input = {}) => api.enterpriseActivityPeople(activityRange(input))));
  ipcMain.handle('enterprise:activity-requests', call((input = {}) => api.enterpriseActivityRequests({ ...activityFilters(input), before: cursor(input.before) })));
  ipcMain.handle('enterprise:activity-changes', call((input = {}) => api.enterpriseActivityChanges({ ...activityRange(input), before: cursor(input.before) })));
  // Export CSV: the server's file, saved where the admin chooses. Asked for
  // first, so a refusal is said on the page without a dialog in between.
  ipcMain.handle('enterprise:activity-export', async (e, input = {}) => {
    if (!brand.isEnterprise()) return { ok: false, error: "You're not part of an organization." };
    const kind = input.kind === 'people' ? 'people' : 'requests';
    let file;
    try { file = await api.enterpriseActivityExport({ kind, ...activityFilters(input) }); }
    catch (err) { return { ok: false, error: msg(err, 'Couldn’t export the activity. Try again.'), code: err && err.body && err.body.code }; }
    return saveCsv(e, file, `activity-${kind}.csv`);
  });
}

const RANGES = ['today', '7d', 'month', '90d'];
const FEATURES = ['command', 'chat', 'quickdot', 'dictation', 'dictation_cleanup', 'meeting'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
function activityRange(input = {}) {
  return { range: RANGES.includes(input.range) ? input.range : 'month', tz: str(input.tz, 64) };
}
function activityFilters(input = {}) {
  return {
    ...activityRange(input),
    status: ['error', 'problems'].includes(input.status) ? input.status : undefined,
    feature: FEATURES.includes(input.feature) ? input.feature : undefined,
    model: str(input.model, 120),
    userId: UUID.test(String(input.userId || '')) ? String(input.userId) : undefined,
    q: str(input.q, 80),
  };
}
const cursor = (v) => (typeof v === 'string' && /^[\dT:.Z-]+\|[0-9a-f-]{36}$/i.test(v) ? v : undefined);

/** The CSV's name, as the server gave it: letters, digits, dot, dash and underscore only. */
function csvName(disposition, fallback) {
  const m = /filename="?([^";]+)"?/i.exec(String(disposition || ''));
  const name = (m ? m[1] : '').replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return /\.csv$/i.test(name) ? name : fallback;
}

async function saveCsv(e, file, fallback) {
  const { dialog, BrowserWindow, app } = require('electron');
  const fs = require('fs');
  const path = require('path');
  let dir;
  try { dir = app.getPath('downloads'); } catch { dir = app.getPath('home'); }
  const opts = {
    title: 'Export activity',
    defaultPath: path.join(dir, csvName(file && file.disposition, fallback)),
    filters: [{ name: 'CSV (spreadsheet)', extensions: ['csv'] }],
  };
  const win = BrowserWindow.fromWebContents(e.sender);
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  const dest = /\.csv$/i.test(r.filePath) ? r.filePath : `${r.filePath}.csv`;
  try {
    await fs.promises.writeFile(dest, String((file && file.text) || ''), 'utf8');
  } catch (err) {
    console.warn('[enterprise] activity export not saved:', err.message);
    return { ok: false, error: 'Couldn’t save the file there. Try another folder.' };
  }
  return { ok: true, name: path.basename(dest) };
}

module.exports = { register, csvName, activityFilters };
