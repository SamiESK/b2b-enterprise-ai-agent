'use strict';

const STATUS_TTL_MS = 60000;

function _fail(err) {
  const body = (err && err.body) || {};
  return {
    ok: false,
    status: (err && err.statusCode) || null,
    code: body.code || (err && err.code) || null,
    error: body.error || "Couldn't reach the server. Check your connection and try again.",
    ...(body.latest != null ? { latest: body.latest } : {}),
  };
}

function register({ ipcMain, api, state, activateMainWindow }) {
  let _status = { at: 0, on: false };

  async function canvasOn({ fresh = false } = {}) {
    if (!fresh && Date.now() - _status.at < STATUS_TTL_MS) return _status.on;
    let on = false;
    try {
      const r = await api.canvasCall('GET', '/api/canvas/status');
      on = !!(r && r.on === true);
    } catch { on = false; }
    _status = { at: Date.now(), on };
    return on;
  }

  ipcMain.handle('canvas:on', (_, opts) => canvasOn({ fresh: !!(opts && opts.fresh) }));

  ipcMain.handle('canvas:call', async (_, { method, path, body } = {}) => {
    try {
      const data = await api.canvasCall(String(method || 'GET'), String(path || ''), body);
      return { ok: true, data };
    } catch (err) {
      if (err && err.statusCode === 403 && err.body && err.body.code === 'feature_off') _status = { at: Date.now(), on: false };
      return _fail(err);
    }
  });

  ipcMain.on('canvas:open-from-strip', (_, { spec } = {}) => {
    const conversationId = state.currentChatSessionId || state.lastActiveConversationId || null;
    const open = activateMainWindow ? activateMainWindow() : true;
    if (open && state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.sendToWindow(state.mainWindow, 'canvas:open', { conversationId, spec: spec && typeof spec === 'object' ? spec : null });
    }
  });
}

module.exports = { register, STATUS_TTL_MS };
