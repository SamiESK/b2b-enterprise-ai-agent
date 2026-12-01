'use strict';
/**
 * ipc/aiKeys.js — Settings → AI Model, "Your own AI key" (ADR 0022).
 *
 * Thin bridge to /api/ai-keys. The pasted key passes through here once, on its
 * way to the server, and is never logged or kept: every answer carries only its
 * last four characters. Errors come back as { ok:false, code, error } with the
 * server's own sentence, so the renderer can show it as is.
 *
 * Provider pages (where to create a key, where to add credit) open from a fixed
 * list. Nothing the renderer sends becomes a URL.
 */

const { ipcMain, shell } = require('electron');

const PROVIDER_PAGES = Object.freeze({
  openrouter: { keys: 'https://openrouter.ai/settings/keys', billing: 'https://openrouter.ai/settings/credits' },
  anthropic: { keys: 'https://console.anthropic.com/settings/keys', billing: 'https://console.anthropic.com/settings/billing' },
  openai: { keys: 'https://platform.openai.com/api-keys', billing: 'https://platform.openai.com/settings/organization/billing' },
});

function _fail(err) {
  const body = (err && err.body) || {};
  return {
    ok: false,
    status: (err && err.statusCode) || null,
    code: body.code || (err && err.code) || null,
    error: body.error || "Couldn't reach QuickMind. Check your connection and try again.",
  };
}

async function _call(fn) {
  try { return { ok: true, data: await fn() }; } catch (err) { return _fail(err); }
}

function register({ api }) {
  ipcMain.handle('aikeys:get', () => _call(() => api.getAiKeys()));
  // workspaceId: Anthropic only, for a key made outside any workspace.
  ipcMain.handle('aikeys:save', (_, { provider, apiKey, workspaceId } = {}) => _call(() => api.saveAiKey(
    String(provider || ''), String(apiKey || ''), workspaceId ? String(workspaceId) : undefined)));
  ipcMain.handle('aikeys:check', (_, provider) => _call(() => api.checkAiKey(String(provider || ''))));
  ipcMain.handle('aikeys:active', (_, { provider, acknowledgeTraining } = {}) => _call(() => api.setActiveAiKey(provider == null ? null : String(provider), acknowledgeTraining === true)));
  ipcMain.handle('aikeys:remove', (_, provider) => _call(() => api.removeAiKey(String(provider || ''))));
  ipcMain.handle('aikeys:open', async (_, { provider, page } = {}) => {
    // Own keys only: `__proto__` / `constructor` would otherwise walk into
    // Object.prototype and hand openExternal a function.
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const pages = own(PROVIDER_PAGES, provider) ? PROVIDER_PAGES[provider] : null;
    const url = pages && own(pages, page) ? pages[page] : null;
    if (typeof url !== 'string') return { ok: false };
    await shell.openExternal(url);
    return { ok: true };
  });
}

module.exports = { register, PROVIDER_PAGES };
