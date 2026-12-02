'use strict';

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
  ipcMain.handle('aikeys:save', (_, { provider, apiKey, workspaceId } = {}) => _call(() => api.saveAiKey(
    String(provider || ''), String(apiKey || ''), workspaceId ? String(workspaceId) : undefined)));
  ipcMain.handle('aikeys:check', (_, provider) => _call(() => api.checkAiKey(String(provider || ''))));
  ipcMain.handle('aikeys:active', (_, { provider, acknowledgeTraining } = {}) => _call(() => api.setActiveAiKey(provider == null ? null : String(provider), acknowledgeTraining === true)));
  ipcMain.handle('aikeys:remove', (_, provider) => _call(() => api.removeAiKey(String(provider || ''))));
  ipcMain.handle('aikeys:open', async (_, { provider, page } = {}) => {
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const pages = own(PROVIDER_PAGES, provider) ? PROVIDER_PAGES[provider] : null;
    const url = pages && own(pages, page) ? pages[page] : null;
    if (typeof url !== 'string') return { ok: false };
    await shell.openExternal(url);
    return { ok: true };
  });
}

module.exports = { register, PROVIDER_PAGES };
