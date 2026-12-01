'use strict';

const { ipcMain } = require('electron');

function register({ getIntegrations, getIntegrationAuthUrl, disconnectIntegration, executeIntegrationAction, connectIntegrationAppBound }) {
  // List all connected integrations
  ipcMain.handle('integrations:list', async () => {
    try {
      return await getIntegrations();
    } catch (err) {
      console.error('[Integrations] Failed to fetch list:', err.message);
      return [];
    }
  });

  // Connect a provider via the SECURE app-bound OAuth flow: the provider's code
  // returns to THIS app (loopback / quickmind://oauth-callback) and is finalized
  // through the authenticated POST /api/integrations/complete — never the shared
  // web callback. Mirrors desktop sign-in (see ipc/auth.js). Resolves once the
  // browser is opened; the connect completes asynchronously and the renderer is
  // notified via the 'integrations-updated' / 'integration-connect-error' events.
  ipcMain.handle('integrations:connect', async (_, { provider }) => {
    if (!provider || !/^[a-zA-Z0-9_-]+$/.test(provider)) return { error: 'Invalid provider' };
    try {
      if (typeof connectIntegrationAppBound === 'function') {
        return await connectIntegrationAppBound(provider);
      }
      // No fallback to the shared web callback: the server no longer finishes
      // connections there (it let one account capture another's Google
      // tokens). Only the app-bound flow, which needs the auth module, is safe.
      return { error: 'Connecting is unavailable right now. Restart QuickMind and try again.' };
    } catch (err) {
      console.error(`[Integrations] Failed to connect ${provider}:`, err.message);
      return { error: err.message };
    }
  });

  // Disconnect a provider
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

  // Execute a write action (e.g. send email, create calendar event)
  ipcMain.handle('integrations:execute-action', async (_, { provider, action, payload }) => {
    // Validate provider and action are safe path segments (alphanumeric + hyphen/underscore only)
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
