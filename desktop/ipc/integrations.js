'use strict';

const { ipcMain } = require('electron');

function register({ getIntegrations, getIntegrationAuthUrl, disconnectIntegration, executeIntegrationAction, connectIntegrationAppBound }) {
  ipcMain.handle('integrations:list', async () => {
    try {
      return await getIntegrations();
    } catch (err) {
      console.error('[Integrations] Failed to fetch list:', err.message);
      return [];
    }
  });

  ipcMain.handle('integrations:connect', async (_, { provider }) => {
    if (!provider || !/^[a-zA-Z0-9_-]+$/.test(provider)) return { error: 'Invalid provider' };
    try {
      if (typeof connectIntegrationAppBound === 'function') {
        return await connectIntegrationAppBound(provider);
      }
      return { error: 'Connecting is unavailable right now. Restart QuickMind and try again.' };
    } catch (err) {
      console.error(`[Integrations] Failed to connect ${provider}:`, err.message);
      return { error: err.message };
    }
  });

  ipcMain.handle('integrations:disconnect', async (_, { provider }) => {
    if (!provider || !/^[a-zA-Z0-9_-]+$/.test(provider)) return { error: 'Invalid provider' };
    try {
      await disconnectIntegration(provider);
      return { ok: true };
    } catch (err) {
      console.error(`[Integrations] Failed to disconnect ${provider}:`, err.message);
      return { error: err.message };
    }
  });

  ipcMain.handle('integrations:execute-action', async (_, { provider, action, payload }) => {
    if (!provider || !action || !/^[a-zA-Z0-9_-]+$/.test(provider) || !/^[a-zA-Z0-9_-]+$/.test(action)) {
      return { ok: false, error: 'Invalid provider or action' };
    }
    try {
      return await executeIntegrationAction(provider, action, payload);
    } catch (err) {
      console.error(`[Integrations] Action ${provider}/${action} failed:`, err.message);
      return { ok: false, error: err.message };
    }
  });
}

module.exports = { register };
