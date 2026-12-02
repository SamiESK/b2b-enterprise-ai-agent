'use strict';

const { ipcMain, app, globalShortcut, safeStorage, dialog, nativeImage } = require('electron');
const { shell } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const state = require('../lib/appState');
const authRemember = require('../lib/authRemember');

function _hasFullDiskAccess() {
  if (process.platform !== 'darwin') return true;
  const os = require('os');
  const probes = [
    path.join(os.homedir(), 'Library', 'Messages', 'chat.db'),
    path.join(os.homedir(), 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db'),
    path.join(os.homedir(), 'Library', 'Safari', 'Bookmarks.plist'),
  ];
  for (const p of probes) {
    try { if (fs.existsSync(p)) { fs.closeSync(fs.openSync(p, 'r')); return true; } } catch {}
  }
  return false;
}


let _safeStorageWarned = false;

function secureSet(store, key, value) {
  if (!value) { store.delete(key); return; }
  if (safeStorage.isEncryptionAvailable()) {
    store.set(key, safeStorage.encryptString(value).toString('base64'));
  } else {
    if (!_safeStorageWarned) {
      console.warn('[AUTH] WARNING: safeStorage unavailable — tokens stored without OS encryption. '
        + 'This is insecure on shared machines.');
      _safeStorageWarned = true;
    }
    store.set(key, Buffer.from(value).toString('base64'));
  }
}

function secureGet(store, key) {
  const val = store.get(key, null);
  if (!val) return null;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(val, 'base64'));
    }
  } catch { }
  // Fallback: decode base64 (from obfuscated storage or migration from old plaintext)
  try {
    const decoded = Buffer.from(val, 'base64').toString('utf-8');
    if (decoded && !decoded.includes('\ufffd')) return decoded;
  } catch {}
  return val;
}

function register(deps) {
  const {
    store,
    windowManager,
    shortcuts,
    resetUserSettings,
    applyUserSettings,
    collectUserSettings,
    settingsModule,
    serverPath,
    startMacContextWatchers,
  } = deps;

  const _serverRequire = (mod) => {
    try { return require(path.join(serverPath, mod)); }
    catch (e) {
      console.warn(`[AUTH] server module '${mod}' unavailable (${e.code || e.message}) — related features disabled`);
      return {};
    }
  };
  const { signupWithEmail, loginWithEmail, exchangeCode, decodeIdToken, updateUserProfile, verifyOtp, resendOtp, requestPasswordReset,
    getAuthUser, enrollTotp, challengeFactor, verifyFactor, unenrollFactor } = _serverRequire('auth');
  const { sessionAal, hasVerifiedFactor, mfaRequired } = _serverRequire('mfa');
  const { getMfaStatus, mintRecoveryCodes, deleteRecoveryCodes, recoverMfa, setOnMfaRequired, getAuthToken, getRefreshToken, refreshSession, freshAccessToken, request: apiRequest } = require(path.join(serverPath, 'apiClient'));
  const { upsertUser, runMigrations, loadUserSettings, saveUserSettings, fetchConversations, saveConversation, setAuthToken, setRefreshToken, flushQueue, uploadAvatar, fetchAvatar, getOnboardingStatus, markOnboardingComplete, saveAboutYou, changePlan, createBillingPortal, createTopupCheckout, getBillingDetails } = require(path.join(serverPath, 'apiClient'));

  const LOOPBACK_PORT = 43110;

  const OPEN_APP_URL = 'quickmind://open';

  function _focusApp() {
    const win = state.mainWindow || state.onboardingWindow;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  }
  const SUCCESS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>QuickMind — Signed in</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0d0d0d;color:rgba(255,255,255,0.92);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}.c{text-align:center;max-width:420px;padding:40px}h1{font-size:22px;margin:0 0 10px}p{color:rgba(255,255,255,0.6);margin:0}</style>
</head><body><div class="c"><h1>You're signed in &#10003;</h1><p>QuickMind is ready — you can close this tab.</p></div></body></html>`;
  const _esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function _companyName() {
    try { const b = require('../lib/brand'); return b.isEnterprise() ? ((b.get() || {}).name || null) : null; } catch { return null; }
  }
  function integrationSuccessHtml(appName = 'QuickMind') {
    const n = _esc(appName);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${n} — Connected</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0d0d0d;color:rgba(255,255,255,0.92);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}.c{text-align:center;max-width:420px;padding:40px}h1{font-size:22px;margin:0 0 10px}p{color:rgba(255,255,255,0.6);margin:0}</style>
</head><body><div class="c"><h1>Connected &#10003;</h1><p>You can close this tab and return to ${n}.</p></div></body></html>`;
  }
  const INTEGRATION_SUCCESS_HTML = integrationSuccessHtml();
  function signedInHtml(appName) {
    const n = _esc(appName);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${n} — Signed in</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0d0d0d;color:rgba(255,255,255,0.92);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}.c{text-align:center;max-width:420px;padding:40px}h1{font-size:22px;margin:0 0 10px}p{color:rgba(255,255,255,0.6);margin:0}</style>
</head><body><div class="c"><h1>You're signed in &#10003;</h1><p>You can close this tab and return to ${n}.</p></div></body></html>`;
  }

  function _closeLoopback() {
    if (state._authLoopbackReap) { clearTimeout(state._authLoopbackReap); state._authLoopbackReap = null; }
    if (state._authLoopback) {
      try { if (state._authLoopback._qmV6) state._authLoopback._qmV6.close(); } catch {}
      try { state._authLoopback.close(); } catch {}
      state._authLoopback = null;
    }
  }

  function _hostedLanding(which) {
    if (_companyName()) return null;
    const raw = (process.env.API_BASE_URL || '').trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:') return null;
      return `${u.origin}/auth/${which}`;
    } catch { return null; }
  }

  function _redirectToLanding(res, which) {
    const hosted = _hostedLanding(which);
    res.writeHead(302, { Location: hosted || `/${which}`, 'Cache-Control': 'no-store' });
    res.end();
    _armLoopbackReap();
  }

  function _armLoopbackReap() {
    if (state._authLoopbackReap) clearTimeout(state._authLoopbackReap);
    state._authLoopbackReap = setTimeout(() => {
      state._authLoopbackReap = null;
      _closeLoopback();
    }, 10_000);
    if (state._authLoopbackReap.unref) state._authLoopbackReap.unref();
  }

  function _startLoopback() {
    return new Promise((resolve) => {
      _closeLoopback();
      const http = require('http');
      const handler = (req, res) => {
        let u;
        try { u = new URL(req.url, `http://127.0.0.1:${LOOPBACK_PORT}`); } catch { res.writeHead(400).end(); return; }
        if (u.pathname === '/callback') {
          handleProtocolCallback(`quickmind://callback${u.search || ''}`);
          _redirectToLanding(res, 'signed-in');
          return;
        }
        if (u.pathname === '/oauth-callback') {
          const entSignIn = !!(state._pendingEntSignIn && u.searchParams.get('state') === state._pendingEntSignIn.state);
          handleIntegrationCallback(`quickmind://oauth-callback${u.search || ''}`);
          if (entSignIn) { _redirectToLanding(res, 'signed-in'); return; }
          _redirectToLanding(res, 'connected');
          return;
        }
        if (u.pathname === '/signed-in' || u.pathname === '/connected') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          const company = _companyName();
          res.end(u.pathname === '/signed-in'
            ? (company ? signedInHtml(company) : SUCCESS_HTML)
            : (company ? integrationSuccessHtml(company) : INTEGRATION_SUCCESS_HTML));
          _closeLoopback();
          return;
        }
        res.writeHead(404).end('Not found');
      };
      const server = http.createServer(handler);
      server.on('error', (e) => { console.warn('[AUTH] loopback unavailable:', e.code || e.message); resolve(null); });
      server.listen(LOOPBACK_PORT, '127.0.0.1', () => {
        try {
          const v6 = http.createServer(handler);
          v6.on('error', (e) => { console.log('[AUTH] loopback on ::1 unavailable:', e.code || e.message); });
          v6.listen(LOOPBACK_PORT, '::1');
          server._qmV6 = v6;
        } catch { }
        resolve(server);
      });
    });
  }

  function buildSocialAuthUrl(provider, codeChallenge, redirectTo) {
    const authUrl = process.env.AUTH_URL;
    if (!authUrl || !/^https?:\/\//i.test(authUrl)) {
      throw new Error(
        'This build is missing its authentication server URL (AUTH_URL), so ' +
        'sign-in cannot start. It was built without a complete client env — ' +
        'please update to a newer version.'
      );
    }
    const params = new URLSearchParams({
      provider,
      redirect_to: redirectTo || 'quickmind://callback',
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return `${authUrl}/auth/v1/authorize?${params.toString()}`;
  }

  async function handleProtocolCallback(url) {
    console.log("[AUTH] Protocol callback received:", url);
    if (!url.startsWith("quickmind://callback")) return;
    let parsed;
    try { parsed = new URL(url); } catch { console.error("[AUTH] Malformed callback URL"); return; }
    if (parsed.hostname && parsed.hostname !== 'callback') {
      console.error("[AUTH] Rejected callback with unexpected host:", parsed.hostname);
      return;
    }
    const code = parsed.searchParams.get("code");
    const error = parsed.searchParams.get("error");
    const errorDesc = parsed.searchParams.get("error_description");

    console.log("[AUTH] code:", code ? "present" : "missing", "| error:", error || "none");
    console.log("[AUTH] _pkceVerifier set:", !!state._pkceVerifier, "| _pkceResolve set:", !!state._pkceResolve);

    if (error) {
      console.error("[AUTH] Auth0 returned error:", error, errorDesc);
      if (state._pkceReject) state._pkceReject(new Error(errorDesc || error));
      state._pkceResolve = state._pkceReject = state._pkceVerifier = null;
      return;
    }
    if (!state._pkceVerifier || !state._pkceResolve) {
      console.error("[AUTH] PKCE state missing — callback arrived but no pending auth flow");
      return;
    }
    if (code) {
      try {
        console.log("[AUTH] Exchanging code for tokens...");
        const tokens = await exchangeCode(code, state._pkceVerifier);
        console.log("[AUTH] Token exchange succeeded, id_token present:", !!tokens.id_token);
        state._pkceResolve(tokens);
      } catch (e) {
        console.error("[AUTH] Token exchange failed:", e.message);
        if (state._pkceReject) state._pkceReject(e);
      } finally {
        state._pkceResolve = state._pkceReject = state._pkceVerifier = null;
      }
    }
  }


  async function _integrationApiCall(method, pathname, body) {
    if (!getAuthToken()) throw new Error('Not authenticated');
    return apiRequest(method, pathname, body, { noQueue: true, timeoutMs: 15000 });
  }

  function _clearPendingIntegration() {
    if (state._pendingIntegrationTimeout) { clearTimeout(state._pendingIntegrationTimeout); state._pendingIntegrationTimeout = null; }
    state._pendingIntegration = null;
  }

  function _signalIntegrationResult(ok, provider, errMsg) {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      if (ok) state.mainWindow.webContents.send('integrations-updated', { provider });
      else state.mainWindow.webContents.send('integration-connect-error', { provider, error: errMsg });
    }
  }

  function _clearPendingMcpServer() {
    if (state._pendingMcpTimeout) { clearTimeout(state._pendingMcpTimeout); state._pendingMcpTimeout = null; }
    state._pendingMcpServer = null;
  }

  function _signalMcpResult(ok, serverId, errMsg, company = false) {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      const [okEv, errEv] = company ? ['org-mcp-updated', 'org-mcp-error'] : ['mcp-servers-updated', 'mcp-connect-error'];
      if (ok) state.mainWindow.webContents.send(okEv, { serverId });
      else state.mainWindow.webContents.send(errEv, { serverId, error: errMsg });
    }
  }

  async function handleIntegrationCallback(url) {
    console.log('[INTEGRATIONS] OAuth callback received:', url);
    if (!url.startsWith('quickmind://oauth-callback')) return;
    let parsed;
    try { parsed = new URL(url); } catch { console.error('[INTEGRATIONS] Malformed callback URL'); return; }
    if (parsed.hostname && parsed.hostname !== 'oauth-callback') {
      console.error('[INTEGRATIONS] Rejected callback with unexpected host:', parsed.hostname);
      return;
    }
    const code = parsed.searchParams.get('code');
    const oauthState = parsed.searchParams.get('state');
    const error = parsed.searchParams.get('error');
    const errorDesc = parsed.searchParams.get('error_description');

    const pendingEnt = state._pendingEntSignIn;
    if (pendingEnt && oauthState && oauthState === pendingEnt.state) {
      pendingEnt.finish({ code, error, errorDesc });
      return;
    }

    const pending = state._pendingIntegration;
    const pendingMcp = state._pendingMcpServer;

    if (!pending && pendingMcp && oauthState === pendingMcp.state) {
      const company = pendingMcp.kind === 'company';
      if (error) {
        console.error('[MCP] provider returned error:', error, errorDesc);
        _clearPendingMcpServer();
        _closeLoopback();
        _signalMcpResult(false, pendingMcp.serverId, errorDesc || error, company);
        return;
      }
      if (!code) {
        _clearPendingMcpServer();
        _closeLoopback();
        _signalMcpResult(false, pendingMcp.serverId, 'No authorization code returned.', company);
        return;
      }
      try {
        const completePath = pendingMcp.completePath || `/api/mcp/servers/${encodeURIComponent(pendingMcp.serverId)}/complete`;
        const res = await _integrationApiCall('POST', completePath, { state: oauthState, code });
        if (res && res.ok === false) throw new Error(res.error || 'Failed to complete connection.');
        console.log(`[MCP] connected${company ? ' (organization)' : ''}:`, pendingMcp.serverId);
        _clearPendingMcpServer();
        _closeLoopback();
        _signalMcpResult(true, pendingMcp.serverId, null, company);
      } catch (e) {
        console.error('[MCP] complete failed:', e.message);
        const sid = pendingMcp.serverId;
        _clearPendingMcpServer();
        _closeLoopback();
        _signalMcpResult(false, sid, (e.body && e.body.error) || e.message || 'Failed to complete connection.', company);
      }
      return;
    }

    if (error) {
      console.error('[INTEGRATIONS] provider returned error:', error, errorDesc);
      _clearPendingIntegration();
      _closeLoopback();
      const provider = pending && pending.provider;
      _signalIntegrationResult(false, provider, require('../lib/microsoftConnect').connectErrorWords(provider, error, errorDesc));
      return;
    }
    if (!pending) {
      console.error('[INTEGRATIONS] callback arrived but no pending connect flow');
      return;
    }
    if (!oauthState || oauthState !== pending.state) {
      console.error('[INTEGRATIONS] state mismatch — rejecting callback');
      _clearPendingIntegration();
      _closeLoopback();
      _signalIntegrationResult(false, pending.provider, 'Security check failed (state mismatch). Please try connecting again.');
      return;
    }
    if (!code) {
      _clearPendingIntegration();
      _closeLoopback();
      _signalIntegrationResult(false, pending.provider, 'No authorization code returned.');
      return;
    }
    try {
      const res = await _integrationApiCall('POST', `/api/integrations/complete/${encodeURIComponent(pending.provider)}`, { state: oauthState, code });
      if (res && res.ok === false) throw new Error(res.error || 'Failed to complete connection.');
      console.log('[INTEGRATIONS] connected:', pending.provider);
      _clearPendingIntegration();
      _closeLoopback();
      _signalIntegrationResult(true, pending.provider);
    } catch (e) {
      console.error('[INTEGRATIONS] complete failed:', e.message);
      const prov = pending.provider;
      _clearPendingIntegration();
      _closeLoopback();
      _signalIntegrationResult(false, prov, e.message || 'Failed to complete connection.');
    }
  }

  async function connectIntegrationAppBound(provider) {
    const server = await _startLoopback();
    state._authLoopback = server;
    const ms = provider === 'microsoft';
    if (ms && !server) return { error: 'Another app is using the port this needs (43110). Quit it and try again.' };
    const redirectUri = ms
      ? `http://localhost:${LOOPBACK_PORT}/oauth-callback`
      : (server ? `http://127.0.0.1:${LOOPBACK_PORT}/oauth-callback` : 'quickmind://oauth-callback');
    console.log(`[INTEGRATIONS] connect ${provider} via ${server ? 'loopback' : 'protocol'} redirect`);

    let authUrl, oauthState;
    try {
      const data = await _integrationApiCall('GET', `/api/integrations/auth-url/${encodeURIComponent(provider)}?redirect_uri=${encodeURIComponent(redirectUri)}`);
      authUrl = data && data.url;
      oauthState = data && data.state;
    } catch (e) {
      _closeLoopback();
      return { error: e.message || 'Failed to get authorization URL.' };
    }
    if (!authUrl || !/^https:\/\//i.test(authUrl) || !oauthState
        || (ms && !require('../lib/microsoftConnect').isSignInUrl(authUrl))) {
      _closeLoopback();
      return { error: `Failed to start ${provider} connection.` };
    }

    _clearPendingIntegration();
    state._pendingIntegration = { provider, state: oauthState };
    state._pendingIntegrationTimeout = setTimeout(() => {
      if (state._pendingIntegration && state._pendingIntegration.state === oauthState) {
        console.warn('[INTEGRATIONS] connect timed out for', provider);
        _clearPendingIntegration();
        _closeLoopback();
      }
    }, 300000);

    await shell.openExternal(authUrl);
    return { ok: true };
  }

  async function connectMcpServerAppBound(name, serverUrl) {
    const server = await _startLoopback();
    state._authLoopback = server;
    const redirectUri = server
      ? `http://127.0.0.1:${LOOPBACK_PORT}/oauth-callback`
      : 'quickmind://oauth-callback';
    console.log(`[MCP] connect "${name}" via ${server ? 'loopback' : 'protocol'} redirect`);

    let serverId, authorizeUrl, oauthState;
    try {
      const data = await _integrationApiCall('POST', '/api/mcp/servers', { name, server_url: serverUrl, redirect_uri: redirectUri });
      if (data && data.error) throw new Error(data.error);
      serverId = data && data.id;
      authorizeUrl = data && data.authorizeUrl;
      oauthState = data && data.state;
    } catch (e) {
      _closeLoopback();
      return { error: e.message || 'Failed to add MCP server.' };
    }
    if (!serverId) {
      _closeLoopback();
      return { error: 'Failed to add MCP server.' };
    }
    if (!authorizeUrl) {
      _closeLoopback();
      return { ok: true, id: serverId, alreadyAuthorized: true };
    }
    if (!/^https:\/\//i.test(authorizeUrl) || !oauthState) {
      _closeLoopback();
      return { error: 'That MCP server did not return a valid authorization URL.' };
    }

    _clearPendingMcpServer();
    state._pendingMcpServer = { serverId, state: oauthState };
    state._pendingMcpTimeout = setTimeout(() => {
      if (state._pendingMcpServer && state._pendingMcpServer.state === oauthState) {
        console.warn('[MCP] connect timed out for', serverId);
        _clearPendingMcpServer();
        _closeLoopback();
      }
    }, 300000);

    await shell.openExternal(authorizeUrl);
    return { ok: true, id: serverId };
  }

  async function connectCompanyMcpAppBound({ id = null, add = null } = {}) {
    const server = await _startLoopback();
    state._authLoopback = server;
    if (!server) return { error: 'Couldn’t open the sign-in. Close any other sign-in in progress and try again.' };
    const redirectUri = `http://127.0.0.1:${LOOPBACK_PORT}/oauth-callback`;
    let serverId = id, authorizeUrl, oauthState;
    try {
      const data = add
        ? await _integrationApiCall('POST', '/api/enterprise/mcp-servers', { ...add, redirectUri })
        : await _integrationApiCall('POST', `/api/enterprise/mcp-servers/${encodeURIComponent(String(id || ''))}/sign-in`, { redirectUri });
      if (data && data.error) throw new Error(data.error);
      serverId = (data && data.id) || serverId;
      authorizeUrl = data && data.authorizeUrl;
      oauthState = data && data.state;
    } catch (e) {
      _closeLoopback();
      return { error: (e && e.body && e.body.error) || (e && e.message) || 'Couldn’t start signing in.' };
    }
    if (!serverId) { _closeLoopback(); return { error: 'Couldn’t start signing in.' }; }
    if (!authorizeUrl) { _closeLoopback(); return { ok: true, id: serverId, alreadyAuthorized: true }; }
    if (!/^https:\/\//i.test(authorizeUrl) || !oauthState) {
      _closeLoopback();
      return { error: 'That server did not return a valid sign-in address.' };
    }
    _clearPendingMcpServer();
    state._pendingMcpServer = {
      serverId, state: oauthState, kind: 'company',
      completePath: `/api/enterprise/mcp-servers/${encodeURIComponent(serverId)}/complete`,
    };
    state._pendingMcpTimeout = setTimeout(() => {
      if (state._pendingMcpServer && state._pendingMcpServer.state === oauthState) {
        console.warn('[MCP] organization sign-in timed out for', serverId);
        _clearPendingMcpServer();
        _closeLoopback();
      }
    }, 300000);
    await shell.openExternal(authorizeUrl);
    return { ok: true, id: serverId };
  }

  async function postAuthSync(sub, email, name) {
    try {
      await runMigrations();
      const userId = await upsertUser(sub, email, name);
      if (userId) store.set("dbUserId", userId);
      else store.delete("dbUserId");

      if (userId) {
        try {
          const analytics = require('../lib/analytics');
          analytics.alias(userId);
          analytics.track('sign_in');
        } catch {}
      }

      flushQueue().catch(() => {});

      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("clear-user-data");
      }

      try {
        const avatarData = await fetchAvatar();
        console.log(`[SYNC] fetchAvatar → ${avatarData?.avatar_url ? Math.round(avatarData.avatar_url.length / 1024) + 'KB' : 'none in DB'}`);
        if (avatarData?.avatar_url) {
          const user = store.get('authUser', {});
          user.avatar_url = avatarData.avatar_url;
          store.set('authUser', user);
          if (state.mainWindow && !state.mainWindow.isDestroyed()) {
            state.mainWindow.webContents.send('auth-user-changed', user);
          }
        }
      } catch (e) { console.warn('[SYNC] Failed to load avatar:', e.message); }

      const cloudSettings = await loadUserSettings(userId);
      applyUserSettings(cloudSettings);
      state.settingsHydrated = true;
      console.log(`[SYNC] Loaded settings from cloud for`, email);
      try {
        const _policy = require('../lib/companyPolicy');
        _policy.refresh({ force: true, reason: 'signed in' });
        _policy.startPolling();
      } catch (e) { console.warn('[company-policy] after sign-in:', e.message); }

      const cloud = await fetchConversations(userId);
      const local = store.get("chatHistory", []);
      const merged = require('../lib/historyMerge').mergeCloudHistory(cloud, local);
      store.set("chatHistory", merged);
      console.log(`[SYNC] Loaded ${cloud.length} cloud + ${local.length} local → ${merged.length} conversations for`, email);

      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("chat-history-updated");
        state.mainWindow.webContents.send("settings-updated");
        state.mainWindow.webContents.send("user-data-loaded", {
          _stats:       cloudSettings._stats       || null,
          _favs:        cloudSettings._favs        || null,
          _activeConvId: cloudSettings._activeConvId || null,
        });
      }
    } catch (e) {
      console.error('[SYNC] Post-auth sync error:', e.message);
    }
  }

  const askService = require('../lib/askService');
  function handleAskUrl(url) {
    const ask = askService.parseAskUrl(url);
    if (!ask) return false;
    if (state.isOnboarding && state.isOnboarding()) { _focusApp(); return true; }
    try { state.startNewStripChat?.('Ask QuickMind service'); } catch { }
    state._pendingStripUserMessage = { transcript: ask.text, run: true };
    try { windowManager.expandStrip(store, { mode: 'command' }); } catch (e) { console.warn('[ask] expandStrip failed:', e.message); }
    return true;
  }

  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (typeof url === 'string' && url.startsWith("quickmind://oauth-callback")) {
      handleIntegrationCallback(url);
    } else if (typeof url === 'string' && url.startsWith(OPEN_APP_URL)) {
      _focusApp();
    } else if (typeof url === 'string' && url.startsWith(askService.ASK_URL_PREFIX)) {
      handleAskUrl(url);
    } else {
      handleProtocolCallback(url);
    }
  });

  app.on("second-instance", (_, argv) => {
    const intUrl = argv.find((a) => a.startsWith("quickmind://oauth-callback"));
    if (intUrl) {
      handleIntegrationCallback(intUrl);
      return;
    }
    const askUrl = argv.find((a) => a.startsWith(askService.ASK_URL_PREFIX));
    if (askUrl) { handleAskUrl(askUrl); return; }
    if (argv.some((a) => a.startsWith(OPEN_APP_URL))) { _focusApp(); return; }
    const url = argv.find((a) => a.startsWith("quickmind://callback"));
    if (url) {
      handleProtocolCallback(url);
      return;
    }
    _focusApp();
  });

  ipcMain.handle("auth:get-user", () => {
    return store.get("authUser", null);
  });

  ipcMain.handle("billing:topup", async (_, pack) => {
    try {
      const url = await createTopupCheckout(pack);
      if (!url) return { ok: false, error: 'No checkout URL returned.' };
      await shell.openExternal(url);
      return { ok: true };
    } catch (e) { console.error('[BILLING] topup error:', e.message); return { ok: false, error: e.message }; }
  });
  ipcMain.handle("billing:portal", async (_, flow) => {
    try {
      const url = await createBillingPortal(flow === 'card' ? 'card' : null);
      if (!url) return { ok: false, error: 'No portal URL returned.' };
      if (!/^https:\/\//i.test(url)) return { ok: false, error: 'Billing sent back an unexpected link.' };
      await shell.openExternal(url);
      return { ok: true };
    } catch (e) { console.error('[BILLING] portal error:', e.message); return { ok: false, error: e.message }; }
  });
  ipcMain.handle("billing:details", async () => {
    try { return (await getBillingDetails()) || { ok: false }; }
    catch (e) { console.warn('[BILLING] details unavailable:', e && e.message); return { ok: false }; }
  });
  ipcMain.handle("billing:change", async (_, { plan, now } = {}) => {
    try {
      const r = (await changePlan(plan, { now: now === true })) || {};
      if (r.url) {
        if (!/^https:\/\//i.test(r.url)) return { ok: false, error: 'Billing sent back an unexpected link.' };
        await shell.openExternal(r.url);
      }
      return { ok: true, way: r.way || null, opened: !!r.url, plan: r.plan || null, endsAt: r.endsAt || null };
    } catch (e) {
      const body = (e && e.body) || {};
      if (body.code !== 'confirm_now') console.error('[BILLING] change error:', e && e.message);
      return { ok: false, error: body.error || (e && e.message) || 'Could not change your plan.', code: body.code || null, plan: body.plan || null };
    }
  });

  ipcMain.handle("onboarding:get-status", async () => {
    try {
      const r = await getOnboardingStatus();
      const onboarded = !!(r && r.onboarded);
      store.set("onboardingInProgress", !onboarded);
      return { ok: true, onboarded, aboutDone: !!(r && r.aboutDone) };
    } catch (e) {
      console.warn('[ONBOARDING] status check failed, using local flag:', e.message);
      const onboarded = !!store.get("onboardingComplete");
      if (!onboarded) store.set("onboardingInProgress", true);
      return { ok: false, onboarded };
    }
  });

  const _about = _serverRequire('aboutYou');
  ipcMain.handle("onboarding:about-choices", () => {
    try { return _about.aboutChoices ? _about.aboutChoices() : null; } catch { return null; }
  });
  ipcMain.handle("onboarding:save-about", async (_, answers) => {
    try { await saveAboutYou(answers || {}); return { ok: true }; }
    catch (e) { console.warn('[ONBOARDING] saving About you failed:', e.message); return { ok: false }; }
  });

  ipcMain.handle("auth:update-profile", async (_, { name }) => {
    try {
      let token = await _freshAccessToken();
      if (!token) throw new Error('Not authenticated');
      try {
        await updateUserProfile(token, { data: { name } });
      } catch (e1) {
        if (getAuthToken() === token) await refreshSession();
        token = getAuthToken();
        if (!token) throw e1;
        await updateUserProfile(token, { data: { name } });
      }
      const user = store.get('authUser', {});
      user.name = name;
      store.set('authUser', user);
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send('auth-user-changed', user);
      }
      return user;
    } catch (e) {
      throw new Error(e.message || 'Failed to update profile');
    }
  });

  ipcMain.handle("auth:pick-avatar", async () => {
    try {
      const result = await dialog.showOpenDialog(state.mainWindow, {
        title: 'Choose profile photo',
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
        properties: ['openFile'],
      });
      if (result.canceled || !result.filePaths.length) return null;

      const img = nativeImage.createFromPath(result.filePaths[0]);
      const resized = img.resize({ width: 128, height: 128, quality: 'best' });
      const jpegBuf = resized.toJPEG(80);
      const dataUrl = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;

      let cloudSaved = false;
      try {
        const up = await uploadAvatar(dataUrl);
        cloudSaved = !!(up && up.ok);
        console.log(`[avatar] upload ${cloudSaved ? 'CONFIRMED by server' : 'NOT confirmed (queued/offline?) — resp=' + JSON.stringify(up).slice(0, 120)} (${Math.round(dataUrl.length / 1024)}KB)`);
      } catch (e) {
        console.error('[avatar] upload error:', e.message);
      }

      const user = store.get('authUser', {});
      user.avatar_url = dataUrl;
      store.set('authUser', user);

      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send('auth-user-changed', user);
      }
      return { ...user, _cloudSaved: cloudSaved };
    } catch (e) {
      throw new Error(e.message || 'Failed to update avatar');
    }
  });

  ipcMain.handle("auth:change-password", async (_, { password }) => {
    try {
      const token = await _freshAccessToken();
      if (!token) throw new Error('Not authenticated');
      await updateUserProfile(token, { password });
      return { ok: true };
    } catch (e) {
      throw new Error(e.message || 'Failed to change password');
    }
  });

  ipcMain.handle("auth:delete-account", async () => {
    try {
      const token = secureGet(store, 'authToken');
      if (!token) throw new Error('Not authenticated');
      const result = await _integrationApiCall('DELETE', '/api/auth/account');
      await _teardownToOnboarding();
      return { ok: true, ...(result && typeof result === 'object' ? result : {}) };
    } catch (e) {
      throw new Error(e.message || 'Failed to delete account');
    }
  });

  async function _teardownToOnboarding() {
    try { await require('../lib/companyFeatures').meetingsIpc().abortRecording(); } catch (e) { console.error('[auth] abort recording on logout failed:', e.message); }

    try { await require('../lib/notesFlush').flushNotesInWindows([state.mainWindow, state.miniStripWindow], { timeoutMs: 1500 }); } catch {}

    setAuthToken(null);
    setRefreshToken(null);
    store.delete("authToken");
    store.delete("authIdToken");
    store.delete("authRefreshToken");
    store.delete("authUser");
    authRemember.clear(store);
    try { require('../lib/trayController').updateDockMenu(); } catch { }
    resetUserSettings();

    store.delete("userName");
    store.delete("useCases");
    store.delete("dictionary");
    store.delete("snippets");

    windowManager.destroyPillWindow();

    state.clearConversationState();

    globalShortcut.unregisterAll();

    windowManager.createOnboardingWindow(store);

    const _onb = state.onboardingWindow;
    const _closeMain = () => {
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("clear-user-data");
        state.mainWindow.destroy();
        state.mainWindow = null;
      }
    };
    if (_onb && !_onb.isDestroyed() && !_onb.isVisible()) {
      _onb.once('show', _closeMain);
      setTimeout(_closeMain, 3000);
    } else {
      _closeMain();
    }
  }

  ipcMain.handle("auth:logout", async () => {
    await _teardownToOnboarding();
    return { success: true };
  });

  let _pendingSignup = null;

  ipcMain.handle("auth:signup", async (_, { name, email, password }) => {
    try {
      const signupData = await signupWithEmail(name, email, password);
      console.log('[AUTH] Signup response session:', signupData?.session, 'access_token:', !!signupData?.access_token);

      if (signupData?.access_token) {
        const tokens = signupData;
        const user = decodeIdToken(tokens.access_token || "");
        authRemember.setRemember(true, store);
        secureSet(store, "authToken", tokens.access_token);
        secureSet(store, "authIdToken", tokens.access_token);
        store.set("authUser", { email, name: user.user_metadata?.full_name || name, sub: user.sub, avatar_url: user.user_metadata?.avatar_url || null });
        setAuthToken(tokens.access_token);
        if (tokens.refresh_token) {
          secureSet(store, "authRefreshToken", tokens.refresh_token);
          setRefreshToken(tokens.refresh_token);
        }
        resetUserSettings();
        postAuthSync(user.sub, email, user.user_metadata?.full_name || name);
        return { success: true, needsVerification: false, user: { email, name: user.user_metadata?.full_name || name } };
      }

      _pendingSignup = { name, email };
      return { success: true, needsVerification: true, email };
    } catch (e) {
      const msg = (e.message || '').toLowerCase();
      if (msg.includes('already registered') || msg.includes('already exists') || msg.includes('user already')) {
        try {
          _pendingSignup = { name: _pendingSignup?.name || name, email };
          await resendOtp(email);
          return { success: true, needsVerification: true, email };
        } catch (resendErr) {
          return { success: false, error: resendErr.message };
        }
      }
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle("auth:resend-otp", async (_, { email }) => {
    try {
      await resendOtp(email);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle("auth:forgot-password", async (_, { email }) => {
    try { await requestPasswordReset(String(email || '').trim()); } catch (e) { console.warn('[AUTH] forgot-password:', e.message); }
    return { success: true };
  });

  ipcMain.handle("auth:reset-password", async (_, { email, code, password }) => {
    try {
      const _email = String(email || '').trim();
      const tokens = await verifyOtp(_email, String(code || '').trim(), 'recovery');
      if (!tokens?.access_token) throw new Error('Invalid or expired code.');
      await updateUserProfile(tokens.access_token, { password });
      const user = decodeIdToken(tokens.access_token || "");
      const name = user.user_metadata?.full_name || _email;
      authRemember.setRemember(true, store);
      secureSet(store, "authToken", tokens.access_token);
      secureSet(store, "authIdToken", tokens.access_token);
      store.set("authUser", { email: _email, name, sub: user.sub, avatar_url: user.user_metadata?.avatar_url || null });
      setAuthToken(tokens.access_token);
      if (tokens.refresh_token) {
        secureSet(store, "authRefreshToken", tokens.refresh_token);
        setRefreshToken(tokens.refresh_token);
      }
      resetUserSettings();
      postAuthSync(user.sub, _email, name);
      return { success: true, user: { email: _email, name } };
    } catch (e) {
      return { success: false, error: e.message || 'Could not reset password.' };
    }
  });

  ipcMain.handle("auth:verify-otp", async (_, { email, token }) => {
    try {
      const tokens = await verifyOtp(email, token);
      if (!tokens?.access_token) throw new Error('Invalid or expired code.');
      const user = decodeIdToken(tokens.access_token || "");
      const name = _pendingSignup?.name || user.user_metadata?.full_name || email;
      _pendingSignup = null;
      authRemember.setRemember(true, store);
      secureSet(store, "authToken", tokens.access_token);
      secureSet(store, "authIdToken", tokens.access_token);
      store.set("authUser", { email, name, sub: user.sub, avatar_url: user.user_metadata?.avatar_url || null });
      setAuthToken(tokens.access_token);
      if (tokens.refresh_token) {
        secureSet(store, "authRefreshToken", tokens.refresh_token);
        setRefreshToken(tokens.refresh_token);
      }
      resetUserSettings();
      postAuthSync(user.sub, email, name);
      return { success: true, user: { email, name } };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  function _persistSession(tokens, email, remember) {
    const user = decodeIdToken(tokens.access_token || "");
    const mail = email || user.email;
    const name = user.user_metadata?.full_name || mail;
    if (typeof remember === 'boolean') authRemember.setRemember(remember, store);
    secureSet(store, "authToken", tokens.access_token);
    secureSet(store, "authIdToken", tokens.access_token);
    store.set("authUser", { email: mail, name, sub: user.sub, avatar_url: user.user_metadata?.avatar_url || null });
    setAuthToken(tokens.access_token);
    if (tokens.refresh_token) {
      secureSet(store, "authRefreshToken", tokens.refresh_token);
      setRefreshToken(tokens.refresh_token);
    }
    resetUserSettings();
    postAuthSync(user.sub, mail, name);
    return { email: mail, name };
  }

  // ── Two-step verification (ADR 0010) ────────────────────────────────────
  let _mfaPending = null;

  function _verifiedTotpFactor(user) {
    const f = (user && Array.isArray(user.factors) ? user.factors : []).find((x) => x && x.status === 'verified' && (x.factor_type === 'totp' || !x.factor_type));
    return f ? f.id : null;
  }

  async function _completeSignIn(tokens, email, remember) {
    const keep = remember !== false;
    let user = null;
    try { user = await getAuthUser(tokens.access_token); }
    catch (e) {
      throw new Error(`Could not verify the account: ${e.message}`);
    }
    const enrolled = hasVerifiedFactor(user);
    if (mfaRequired({ aal: sessionAal(tokens.access_token), enrolled })) {
      const factorId = _verifiedTotpFactor(user);
      _mfaPending = { tokens, email: email || user.email, factorId, challengeId: null, remember: keep };
      return { success: false, mfaRequired: true, email: _mfaPending.email };
    }
    const u = _persistSession(tokens, email || user.email, keep);
    return { success: true, user: u };
  }

  const _entErr = (e, fallback) => ((e && e.body && e.body.error) || (e && e.message && !/^API error/.test(e.message) ? e.message : null) || fallback);
  ipcMain.handle("auth:ent-start", async (_e, { email } = {}) => {
    const b = require("../lib/brand").get();
    if (!b.enterprise || !b.companyId) return { success: false, error: "This app isn't set up for an organization yet." };
    try {
      await require(path.join(serverPath, "apiClient")).enterpriseSignInStart(b.companyId, String(email || "").trim());
      return { success: true };
    } catch (e) {
      return { success: false, error: _entErr(e, "We couldn't send the code. Try again in a minute."), code: e && e.body && e.body.code };
    }
  });
  ipcMain.handle("auth:ent-verify", async (_e, { email, code } = {}) => {
    const b = require("../lib/brand").get();
    if (!b.enterprise || !b.companyId) return { success: false, error: "This app isn't set up for an organization yet." };
    try {
      const r = await require(path.join(serverPath, "apiClient")).enterpriseSignInVerify(b.companyId, String(email || "").trim(), String(code || "").trim());
      if (!r || !r.access_token) return { success: false, error: "That code didn't work. Ask for a new one." };
      const u = _persistSession({ access_token: r.access_token, refresh_token: r.refresh_token }, (r.user && r.user.email) || email, true);
      store.set("companyRole", r.role === "admin" ? "admin" : "member");
      setTimeout(() => { try { windowManager.createPillWindow(store); } catch { } }, 500);
      return { success: true, user: u, role: r.role, firstTime: !!r.firstTime };
    } catch (e) {
      return { success: false, error: _entErr(e, "That code didn't work. Try again."), code: e && e.body && e.body.code };
    }
  });

  ipcMain.handle("auth:ent-options", async () => {
    const b = require("../lib/brand").get();
    if (!b.enterprise || !b.companyId) return { microsoft: false };
    try {
      const r = await require(path.join(serverPath, "apiClient")).enterpriseBrand(b.companyId);
      return { microsoft: !!(r && r.microsoftSignIn === true) };
    } catch { return { microsoft: false }; }
  });
  ipcMain.handle("auth:ent-microsoft", async (_e, { email } = {}) => {
    const b = require("../lib/brand").get();
    if (!b.enterprise || !b.companyId) return { success: false, error: "This app isn't set up for an organization yet." };
    return require("../lib/entMicrosoftSignIn").signInWithMicrosoft({
      api: require(path.join(serverPath, "apiClient")),
      companyId: b.companyId,
      email: String(email || "").trim(),
      state,
      redirectUri: `http://localhost:${LOOPBACK_PORT}/oauth-callback`,
      startLoopback: async () => { const server = await _startLoopback(); state._authLoopback = server; return server; },
      closeLoopback: _closeLoopback,
      openExternal: (url) => shell.openExternal(url),
      persist: (r) => {
        const u = _persistSession({ access_token: r.access_token, refresh_token: r.refresh_token }, (r.user && r.user.email) || "", true);
        store.set("companyRole", r.role === "admin" ? "admin" : "member");
        setTimeout(() => { try { windowManager.createPillWindow(store); } catch { } }, 500);
        return u;
      },
    });
  });

  ipcMain.handle("auth:mfa-pending", () => (_mfaPending ? { pending: true, email: _mfaPending.email } : { pending: false }));

  ipcMain.handle("auth:mfa-verify", async (_, { code } = {}) => {
    const p = _mfaPending;
    if (!p) return { success: false, error: 'No sign-in is waiting for a code.' };
    if (!p.factorId) return { success: false, error: 'This account has no authenticator app enrolled.' };
    try {
      const ch = await challengeFactor(p.tokens.access_token, p.factorId);
      const session = await verifyFactor(p.tokens.access_token, p.factorId, ch.id, code);
      _mfaPending = null;
      const u = _persistSession(session, p.email, p.remember);
      return { success: true, user: u };
    } catch (e) {
      return { success: false, error: e.message || 'That code is not right.' };
    }
  });

  ipcMain.handle("auth:mfa-recover", async (_, { code } = {}) => {
    const p = _mfaPending;
    if (!p) return { success: false, error: 'No sign-in is waiting for a code.' };
    try {
      setAuthToken(p.tokens.access_token);
      await recoverMfa(code);
      _mfaPending = null;
      const u = _persistSession(p.tokens, p.email, p.remember);
      return { success: true, user: u };
    } catch (e) {
      setAuthToken(null);
      return { success: false, error: e.message || 'That recovery code is not valid.' };
    }
  });

  async function _freshAccessToken() {
    if (!getAuthToken() && !getRefreshToken()) {
      const stored = secureGet(store, "authToken");
      const storedRt = secureGet(store, "authRefreshToken");
      if (stored) setAuthToken(stored);
      if (storedRt) setRefreshToken(storedRt);
    }
    return freshAccessToken(60000);
  }

  ipcMain.handle("auth:mfa-status", async () => {
    try {
      const user = await getAuthUser(await _freshAccessToken());
      const factors = (user.factors || []).filter((f) => f.status === 'verified').map((f) => ({ id: f.id, name: f.friendly_name || 'Authenticator app' }));
      let recovery = { total: 0, remaining: 0 };
      try { const s = await getMfaStatus(); if (s && s.recovery) recovery = s.recovery; } catch {}
      return { ok: true, enabled: factors.length > 0, factors, recovery };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("auth:mfa-enroll", async () => {
    try {
      const f = await enrollTotp(await _freshAccessToken());
      console.log(`[MFA] enrol: qr_code=${String(f.totp?.qr_code || '').slice(0, 40).replace(/\s+/g, ' ')}… uri=${f.totp?.uri ? 'yes' : 'no'}`);
      return { ok: true, factorId: f.id, qr: f.totp?.qr_code || '', secret: f.totp?.secret || '', uri: f.totp?.uri || '' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("auth:mfa-enroll-verify", async (_, { factorId, code } = {}) => {
    try {
      const token = await _freshAccessToken();
      const ch = await challengeFactor(token, factorId);
      const session = await verifyFactor(token, factorId, ch.id, code);
      _persistSession(session, store.get("authUser")?.email);
      let codes = [];
      try { codes = await mintRecoveryCodes(); }
      catch (e) { console.warn('[MFA] recovery codes not minted:', e.message); }
      return { ok: true, codes };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("auth:mfa-enroll-cancel", async (_, { factorId } = {}) => {
    try { if (factorId) await unenrollFactor(await _freshAccessToken(), factorId); } catch {}
    return { ok: true };
  });

  ipcMain.handle("auth:mfa-disable", async (_, { code } = {}) => {
    try {
      const token = await _freshAccessToken();
      const user = await getAuthUser(token);
      const factors = (user.factors || []).filter((f) => f.status === 'verified');
      if (!factors.length) return { ok: true };
      const ch = await challengeFactor(token, factors[0].id);
      const session = await verifyFactor(token, factors[0].id, ch.id, code);
      _persistSession(session, store.get("authUser")?.email);
      for (const f of factors) await unenrollFactor(session.access_token, f.id);
      try { await deleteRecoveryCodes(); } catch (e) { console.warn('[MFA] recovery codes not deleted:', e.message); }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("auth:mfa-regenerate-codes", async () => {
    try { return { ok: true, codes: await mintRecoveryCodes() }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  async function checkExistingSessionMfa() {
    let access = null;
    try { access = await _freshAccessToken(); } catch (e) { console.warn('[MFA] token refresh failed:', e.message); return false; }
    if (!access) return false;
    try {
      const user = await getAuthUser(access);
      if (!mfaRequired({ aal: sessionAal(access), enrolled: hasVerifiedFactor(user) })) return false;
      _mfaPending = { tokens: { access_token: access, refresh_token: secureGet(store, "authRefreshToken") }, email: store.get("authUser")?.email || user.email, factorId: _verifiedTotpFactor(user), challengeId: null };
      return true;
    } catch (e) {
      console.warn('[MFA] existing-session check failed:', e.message);
      return false;
    }
  }

  let _mfaPromptOpen = false;
  setOnMfaRequired(() => {
    if (_mfaPromptOpen) return;
    _mfaPromptOpen = true;
    checkExistingSessionMfa().then((needed) => {
      if (!needed) { _mfaPromptOpen = false; return; }
      try {
        if (!state.onboardingWindow || state.onboardingWindow.isDestroyed()) windowManager.createOnboardingWindow(store);
        state.onboardingWindow?.once('closed', () => { _mfaPromptOpen = false; });
      } catch (e) { console.warn('[MFA] could not open the code screen:', e.message); _mfaPromptOpen = false; }
    });
  });

  ipcMain.handle("auth:login", async (_, { email, password, remember }) => {
    try {
      const tokens = await loginWithEmail(email, password);
      return await _completeSignIn(tokens, email, remember);
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle("auth:social", async (_, provider, remember) => {
    return new Promise((resolve, reject) => {
      const verifier = crypto.randomBytes(32).toString("base64url");
      const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
      state._pkceVerifier = verifier;
      state._pkceResolve = async (tokens) => {
        try { resolve(await _completeSignIn(tokens, null, remember)); }
        catch (e) { resolve({ success: false, error: e.message }); }
      };
      state._pkceReject = (e) => resolve({ success: false, error: e.message });

      _startLoopback().then((server) => {
        state._authLoopback = server;
        const redirectTo = server
          ? `http://127.0.0.1:${LOOPBACK_PORT}/callback`
          : ((process.env.API_BASE_URL || '').replace(/\/+$/, '') ? `${(process.env.API_BASE_URL || '').replace(/\/+$/, '')}/auth/desktop-callback` : 'quickmind://callback');
        console.log(`[AUTH] social sign-in via ${server ? 'loopback' : 'protocol'} redirect`);
        shell.openExternal(buildSocialAuthUrl(provider, challenge, redirectTo));
      });

      setTimeout(() => {
        _closeLoopback();
        if (state._pkceReject) state._pkceReject(new Error("Authentication timed out"));
      }, 300000);
    });
  });

  ipcMain.handle("complete-onboarding", async (_, data) => {
    console.log('[ONBOARDING] Completing onboarding with data:', data);
    const reopen = !!(data && data.reopen) && process.platform === 'darwin';

    store.set("onboardingComplete", true);
    store.set("onboardingInProgress", false);
    store.set("permissionsStepPending", false);
    try { state.sendToWindow(state.miniStripWindow, 'mic-ready-changed'); } catch { }
    const _marked = (async () => { try { await markOnboardingComplete(); } catch {} })();

    if (process.platform === "darwin") store.set("browserDomAccessSetup", true);

    if (!reopen) setTimeout(() => {
      try { require("../lib/focusTracker").startAppTracking(); } catch (e) { console.warn('[appTracker] start failed:', e.message); }
      try { startMacContextWatchers?.(); } catch (e) { console.warn('[macWatchers] start failed:', e.message); }
      try { require("../lib/appState").startInputHook?.(); } catch (e) { console.warn('[uiohook] start failed:', e.message); }
    }, 2000);
    if (data.name) store.set("userName", data.name);
    if (data.useCases) store.set("useCases", data.useCases);
    if (data.serverUrl) store.set("serverUrl", data.serverUrl);

    const _defaults = (settingsModule && settingsModule.USER_SETTINGS_DEFAULTS) || {};
    const _chosen = (incoming, dflt) =>
      incoming !== undefined && incoming !== null && String(incoming) !== String(dflt ?? '');

    let _hotkeysChanged = false;
    if (_chosen(data.shortcut, _defaults.shortcut)) {
      store.set("shortcut", shortcuts.normalizeShortcutTypo(data.shortcut));
      _hotkeysChanged = true;
    }
    if (_chosen(data.dictationShortcut, _defaults.dictationShortcut)) {
      store.set("dictationShortcut", shortcuts.normalizeShortcutTypo(data.dictationShortcut));
      _hotkeysChanged = true;
    }
    if (_chosen(data.stripHotkey, (_defaults.stripSettings || {}).stripHotkey || '')) {
      const ss = store.get("stripSettings", {});
      store.set("stripSettings", { ...ss, stripHotkey: data.stripHotkey });
      _hotkeysChanged = true;
    }
    if (_hotkeysChanged) store.set("_settingsModifiedAt", Date.now());
    if (!_hotkeysChanged) console.log('[ONBOARDING] hotkeys untouched (all defaults) — keeping existing/cloud values');

    // Push the onboarding-chosen settings (hotkeys, strip hotkey, …) to the cloud
    let _synced = null;
    try {
      const uid = store.get("dbUserId");
      if (uid && !state.settingsHydrated) {
        console.warn('[ONBOARDING] settings cloud-sync SKIPPED — not hydrated from cloud yet (the push that used to run here is the reinstall wipe)');
      } else if (uid && typeof saveUserSettings === 'function' && typeof collectUserSettings === 'function') {
        const payload = collectUserSettings(store);
        payload._settingsModifiedAt = store.get('_settingsModifiedAt');
        _synced = saveUserSettings(uid, payload).catch(e => console.warn('[ONBOARDING] settings cloud-sync failed:', e.message));
      }
    } catch (e) { console.warn('[ONBOARDING] settings cloud-sync error:', e.message); }

    if (reopen) {
      await Promise.race([Promise.allSettled([_marked, _synced]), new Promise((r) => setTimeout(r, 2500))]);
      console.log('[ONBOARDING] Setup complete — reopening once so Screen & System Audio Recording applies');
      setTimeout(() => require('../lib/relaunch').relaunchApp(), 50);
      return { success: true, reopening: true };
    }

    console.log('[ONBOARDING] Onboarding data saved successfully');
    console.log('[ONBOARDING] Settings:', {
      onboardingComplete: store.get("onboardingComplete"),
      userName: store.get("userName"),
      useCases: store.get("useCases")
    });

    const _obBounds = (state.onboardingWindow && !state.onboardingWindow.isDestroyed())
      ? state.onboardingWindow.getBounds() : null;
    const _hadSavedBounds = !!(store.get('windowBounds') || {}).width;

    console.log('[ONBOARDING] Creating overlay window...');
    windowManager.createOverlayWindow(store);

    const _overlay = state.mainWindow;
    try { windowManager.placeMainWindowAfterSignIn(store, _obBounds, _hadSavedBounds); } catch (e) { console.warn('[ONBOARDING] place window:', e.message); }

    const _closeOnboarding = () => {
      if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
        console.log('[ONBOARDING] Overlay ready — closing onboarding window.');
        state.onboardingWindow.destroy();
        state.onboardingWindow = null;
      }
    };
    if (_overlay && !_overlay.isDestroyed() && !_overlay.isVisible()) {
      _overlay.once('show', () => {
        try { _overlay.focus(); } catch {}
        _closeOnboarding();
      });
      setTimeout(_closeOnboarding, 3000);
    } else {
      _closeOnboarding();
    }
    windowManager.createTray(store);
    shortcuts.registerShortcut(store, deps.clipboardAndCapture);
    try { state.endOnboardingHotkeys && state.endOnboardingHotkeys(); } catch { }
    try { state.registerQuickDotShortcuts && state.registerQuickDotShortcuts(); } catch {}

    setTimeout(() => windowManager.createPillWindow(store), 500);
    if (store.get("stripAlwaysShow", false)) {
      setTimeout(() => windowManager.expandStrip(store, { screenContext: "", mode: "command", noMorph: true }), 900);
    }

    console.log('[ONBOARDING] Setup complete! Welcome to QuickMind!');

    return { success: true };
  });

  ipcMain.handle("check-permissions", async () => {
    if (process.platform === 'win32') {
      let mic = 'granted';
      try { const c = require('../lib/winMic').getMicConsent(); if (c === 'denied') mic = 'denied'; } catch {}
      return { platform: 'win32', mic, accessibility: true, screen: 'granted', fullDisk: true };
    }
    if (process.platform !== 'darwin') return { platform: process.platform, mic: 'granted', accessibility: true, screen: 'granted', fullDisk: true };
    const { systemPreferences } = require('electron');
    let automation = {};
    try { automation = await require('../lib/automationPermission').statusMap(); } catch {}
    let chromeJsAe = 'not-running';
    try { chromeJsAe = await require('../lib/macCapture').chromeJsAeStatus(); } catch {}
    let safariJsAe = 'not-running';
    try { safariJsAe = await require('../lib/safariSetup').safariJsAeStatus(); } catch {}
    return {
      platform: process.platform,
      mic: systemPreferences.getMediaAccessStatus('microphone'),
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
      screen: systemPreferences.getMediaAccessStatus('screen'),
      fullDisk: _hasFullDiskAccess(),
      automation,
      chromeJsAe,
      safariJsAe,
      meetingAudio: !!store.get('meetingAudioPrimed', false),
    };
  });

  ipcMain.handle("request-automation-permission", async (_e, targetKey) => {
    if (process.platform !== 'darwin') return 'granted';
    try {
      const auto = require('../lib/automationPermission');
      const st = auto.check(auto.TARGETS[targetKey]?.bundleId || '');
      if (st === 'granted') return 'granted';
      if (st === 'not-determined' || ((targetKey === 'systemEvents' || auto.TARGETS[targetKey]?.launchToAsk) && st === 'not-running')) {
        return await auto.requestPrompt(targetKey);
      }
      require('../lib/settingsPane').openPrivacyPane('Privacy_Automation');
      return st;
    } catch { return 'unknown'; }
  });

  ipcMain.handle("chrome-jsae-help", async () => {
    try { await require('../lib/macCapture').promptEnableJsFromAE('Google Chrome', true); return true; }
    catch { return false; }
  });

  ipcMain.handle("safari-jsae-help", async () => {
    try { return await require('../lib/safariSetup').startSafariSetup({ source: 'settings' }); }
    catch { return { ok: false, outcome: 'error' }; }
  });

  const _PRIVACY_PANES = new Set(['Privacy_Microphone', 'Privacy_ScreenCapture', 'Privacy_Accessibility', 'Privacy_Automation', 'Privacy_AllFiles', 'Privacy_SpeechRecognition']);
  const _COACH_PANES = { Privacy_Accessibility: 'accessibility', Privacy_ScreenCapture: 'screen', Privacy_AllFiles: 'fullDisk' };
  const _WIN_PANES = { Win_Microphone: 'ms-settings:privacy-microphone' };
  ipcMain.handle("open-privacy-pane", async (_e, pane) => {
    const p = String(pane);
    if (process.platform === 'darwin' && _PRIVACY_PANES.has(p)) {
      require('../lib/settingsPane').openPrivacyPane(p);
      if (_COACH_PANES[p]) { try { require('../lib/permissionCoach').showPermissionCoach(_COACH_PANES[p]); } catch {} }
      return true;
    }
    if (process.platform === 'win32' && _WIN_PANES[p]) {
      require('electron').shell.openExternal(_WIN_PANES[p]);
      return true;
    }
    return false;
  });

  ipcMain.handle("request-mic-permission", async () => {
    if (process.platform !== 'darwin') return 'granted';
    const { systemPreferences } = require('electron');
    return await systemPreferences.askForMediaAccess('microphone');
  });

  ipcMain.handle("request-accessibility-permission", async () => {
    if (process.platform !== 'darwin') return true;
    const { systemPreferences, shell } = require('electron');
    if (systemPreferences.isTrustedAccessibilityClient(false)) return true;
    console.log('[perm] accessibility: prompting');
    systemPreferences.isTrustedAccessibilityClient(true);
    console.log('[perm] accessibility: opening Settings pane');
    require('../lib/settingsPane').openPrivacyPane('Privacy_Accessibility');
    console.log('[perm] accessibility: scheduling coach');
    try { require('../lib/permissionCoach').showPermissionCoach('accessibility'); } catch {}
    console.log('[perm] accessibility: handler done');
    return false;
  });

  ipcMain.handle("request-speech-permission", async () => {
    if (process.platform !== 'darwin') return true;
    try {
      const { requestSpeechAuth } = require('../lib/localMeetingStream');
      return await requestSpeechAuth().finally(() => {
        try { store.set('meetingAudioPrimed', true); } catch {}
      });
    } catch (e) { console.warn('[perm] speech permission request failed:', e.message); return false; }
  });

  ipcMain.handle("request-screen-recording-permission", async () => {
    if (process.platform !== 'darwin') return 'granted';
    const { systemPreferences, shell } = require('electron');
    const status = systemPreferences.getMediaAccessStatus('screen');
    if (status === 'granted') return 'granted';
    console.log('[perm] screen: opening Settings pane');
    require('../lib/settingsPane').openPrivacyPane('Privacy_ScreenCapture');
    console.log('[perm] screen: scheduling coach');
    try { require('../lib/permissionCoach').showPermissionCoach('screen'); } catch {}
    console.log('[perm] screen: handler done');
    return status;
  });

  ipcMain.handle("request-full-disk-access", async () => {
    if (process.platform !== 'darwin') return true;
    if (_hasFullDiskAccess()) return true;
    const { shell } = require('electron');
    console.log('[perm] fullDisk: opening Settings pane');
    require('../lib/settingsPane').openPrivacyPane('Privacy_AllFiles');
    console.log('[perm] fullDisk: scheduling coach');
    try { require('../lib/permissionCoach').showPermissionCoach('fullDisk'); } catch {}
    console.log('[perm] fullDisk: handler done');
    return false;
  });

  ipcMain.handle("permissions:screen-fresh", async () => {
    const g = require('../lib/screenGrant');
    if (g.screenGrantedHere()) return true;
    return g.screenGrantedFresh();
  });
  ipcMain.handle("permissions:screen-reopen-needed", async () => {
    try { return await require('../lib/screenGrant').reopenNeeded(); } catch { return false; }
  });
  ipcMain.handle("permissions:done", (e) => {
    if (process.platform !== 'darwin') return false;
    try { require('../lib/permissionCoach').hidePermissionCoach(); } catch { }
    if (!(state.isOnboarding && state.isOnboarding())) {
      try {
        if (require('electron').systemPreferences.isTrustedAccessibilityClient(false)) {
          state.startInputHook?.();
          shortcuts.registerShortcut(store, deps.clipboardAndCapture);
        }
      } catch (err) { console.warn('[permissions] hotkeys after Accessibility:', err && err.message); }
    }
    let closed = false;
    try { closed = require('../lib/settingsPane').closeSettingsIfOurs(); } catch { }
    try {
      const w = require('electron').BrowserWindow.fromWebContents(e.sender);
      if (w && !w.isDestroyed()) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); }
      app.focus({ steal: true });
    } catch { }
    return closed;
  });

  ipcMain.handle("relaunch-app", () => {
    require('../lib/relaunch').relaunchApp();
  });

  ipcMain.handle("set-permissions-pending", (_, pending) => { store.set('permissionsStepPending', !!pending); return true; });
  ipcMain.handle("get-permissions-pending", () => !!store.get('permissionsStepPending', false));

  return { connectIntegrationAppBound, connectMcpServerAppBound, connectCompanyMcpAppBound, checkExistingSessionMfa };
}

module.exports = { register, secureGet };
