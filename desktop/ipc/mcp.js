'use strict';

/**
 * ipc/mcp.js — user-added MCP servers (ADR 0011). Mirrors ipc/integrations.js;
 * kept separate because a server is a dynamic user-supplied row (uuid), not a
 * fixed provider key, and its connect flow (POST /api/mcp/servers, then the
 * app-bound OAuth loopback) is its own thing — see connectMcpServerAppBound
 * in ipc/auth.js.
 */

const { ipcMain } = require('electron');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function register({ listMcpServers, removeMcpServer, refreshMcpServerTools, executeMcpToolCall, connectMcpServerAppBound }) {
  ipcMain.handle('mcp:list-servers', async () => {
    try {
      return await listMcpServers();
    } catch (err) {
      console.error('[MCP] Failed to fetch server list:', err.message);
      return [];
    }
  });

  // Add + connect a server: creates the row and starts the OAuth flow (opens
  // the system browser); resolves once the browser is opened (or immediately
  // if the server needed no interactive auth). Completion is delivered async
  // via 'mcp-servers-updated' / 'mcp-connect-error' (see ipc/auth.js).
  ipcMain.handle('mcp:add-server', async (_, { name, serverUrl }) => {
    if (!name || typeof name !== 'string' || !name.trim()) return { error: 'Name is required' };
    if (!serverUrl || typeof serverUrl !== 'string') return { error: 'Server URL is required' };
    try {
      if (typeof connectMcpServerAppBound !== 'function') return { error: 'MCP connect is unavailable' };
      return await connectMcpServerAppBound(name.trim(), serverUrl.trim());
    } catch (err) {
      console.error('[MCP] Failed to add server:', err.message);
      return { error: err.message };
    }
  });

  ipcMain.handle('mcp:remove-server', async (_, { id }) => {
    if (!id || !UUID_RE.test(id)) return { error: 'Invalid server id' };
    try {
      await removeMcpServer(id);
      return { ok: true };
    } catch (err) {
      console.error('[MCP] Failed to remove server:', err.message);
      return { error: err.message };
    }
  });

  ipcMain.handle('mcp:refresh-tools', async (_, { id }) => {
    if (!id || !UUID_RE.test(id)) return { error: 'Invalid server id' };
    try {
      return await refreshMcpServerTools(id);
    } catch (err) {
      console.error('[MCP] Failed to refresh tools:', err.message);
      return { error: err.message };
    }
  });

  // Confirm-first execution — only ever called from the confirm card's Send
  // action (see src/overlay/ipc-handlers.js / src/strip/ipc-handlers.js).
  ipcMain.handle('mcp:execute-tool-call', async (_, { serverId, toolName, args }) => {
    if (!serverId || !UUID_RE.test(serverId)) return { ok: false, error: 'Invalid server id' };
    if (!toolName || typeof toolName !== 'string') return { ok: false, error: 'Invalid tool name' };
    try {
      return await executeMcpToolCall(serverId, toolName, args && typeof args === 'object' ? args : {});
    } catch (err) {
      console.error(`[MCP] Tool call ${serverId}/${toolName} failed:`, err.message);
      return { ok: false, error: err.message };
    }
  });
}

module.exports = { register };
