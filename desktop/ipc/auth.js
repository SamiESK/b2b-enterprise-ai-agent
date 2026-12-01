'use strict';

const { ipcMain, app, globalShortcut, safeStorage, dialog, nativeImage } = require('electron');
const { shell } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const state = require('../lib/appState');
const authRemember = require('../lib/authRemember');

// Detect macOS Full Disk Access by trying to read a TCC-protected file. Used for
// reading iMessage (~/Library/Messages/chat.db); macOS exposes no status API, so
// a successful read of any protected path means the permission is granted.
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

// ── Encrypted token storage using OS keychain (Electron safeStorage) ─────────
// safeStorage uses macOS Keychain, Windows DPAPI, or Linux Secret Service.
// Falls back to plaintext if safeStorage is unavailable (e.g. headless CI).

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
    // Obfuscate with base64 (not encryption, but prevents casual plaintext reads)
    store.set(key, Buffer.from(value).toString('base64'));
  }
}

function secureGet(store, key) {
  const val = store.get(key, null);
  if (!val) return null;
  // Try OS-level decryption first (safeStorage)
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(val, 'base64'));
    }
  } catch { /* not safeStorage-encrypted — try base64 fallback */ }
  // Fallback: decode base64 (from obfuscated storage or migration from old plaintext)
  try {
    const decoded = Buffer.from(val, 'base64').toString('utf-8');
    // Sanity check: if decoded looks like a JWT or token, return it
    if (decoded && !decoded.includes('\ufffd')) return decoded;
  } catch {}
  // Last resort: return raw value (migration from old plaintext)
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

  // Server-side helpers. auth.js is client-safe (it hits Supabase Auth REST with
  // the PUBLIC anon key over https) and IS bundled into the app. otp.js is
  // server-only — it needs the secret Resend key + Redis — so it is NOT packaged.
  // Guard each require so a missing module degrades just that feature instead of
  // throwing out of register() and crashing the whole app at startup.
  const _serverRequire = (mod) => {
    try { return require(path.join(serverPath, mod)); }
    catch (e) {
      console.warn(`[AUTH] server module '${mod}' unavailable (${e.code || e.message}) — related features disabled`);
      return {};
    }
  };
  // Email verification uses Supabase-native OTP: Supabase emails the 6-digit
  // code on signup and verifyOtp/resendOtp confirm it. auth.js is bundled into
  // the app (PUBLIC anon key over https), so this works in the packaged app —
  // unlike the old custom otp.js, which needed the secret Resend key and was
  // never packaged.
  const { signupWithEmail, loginWithEmail, exchangeCode, decodeIdToken, updateUserProfile, verifyOtp, resendOtp, requestPasswordReset,
    getAuthUser, enrollTotp, challengeFactor, verifyFactor, unenrollFactor } = _serverRequire('auth');
  // The same gate the API applies (server/mfa.js) — one rule, read here so the
  // client can ask "does this session still owe a second step?" BEFORE it
  // persists the session and hits a wall of 401s.
  const { sessionAal, hasVerifiedFactor, mfaRequired } = _serverRequire('mfa');
  const { getMfaStatus, mintRecoveryCodes, deleteRecoveryCodes, recoverMfa, setOnMfaRequired, getAuthToken, getRefreshToken, refreshSession, freshAccessToken, request: apiRequest } = require(path.join(serverPath, 'apiClient'));
  const { upsertUser, runMigrations, loadUserSettings, saveUserSettings, fetchConversations, saveConversation, setAuthToken, setRefreshToken, flushQueue, uploadAvatar, fetchAvatar, getOnboardingStatus, markOnboardingComplete, saveAboutYou, changePlan, createBillingPortal, createTopupCheckout, getBillingDetails } = require(path.join(serverPath, 'apiClient'));

  // ── Loopback OAuth receiver (RFC 8252 native-app flow) ─────────────────────
  // Custom-protocol handoffs (quickmind://) are at the browser's mercy: Chrome
  // left the tab spinning on direct redirects and silently swallows JS-initiated
  // protocol launches from a landing page. Instead, sign-in opens a short-lived
  // listener on 127.0.0.1 and Supabase redirects THERE — a plain HTTP hop every
  // browser performs flawlessly. The app receives the code directly and serves
  // the "signed in ✓" page itself. Port is FIXED because Supabase whitelists
  // exact redirect URLs. quickmind://callback stays as the fallback when the
  // port is unavailable.
  const LOOPBACK_PORT = 43110;

  // The landing page's "Open QuickMind" button. It is deliberately NOT
  // `quickmind://callback`: that URL is the sign-in handoff and is already spent
  // by the time anyone can click anything, so re-firing it would re-enter the
  // callback path with no params. This one only means "come to the front".
  // MUST match server/authPages.js OPEN_APP_URL — a test compares them, since
  // nothing at runtime would notice the two drifting apart.
  const OPEN_APP_URL = 'quickmind://open';

  /** Bring whichever window is the app right now to the front. */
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
  // Served on the integration OAuth loopback path (/oauth-callback). Distinct copy
  // so the user sees "Connected" rather than the sign-in "Signed in" message.
  // The page a browser lands on after connecting an app. A company's app names
  // the company, never QuickMind (ADR 0037): its people connect things too now
  // that Settings › Connect shows there (2026-11-05).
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
  // A company's "Continue with Microsoft" (ADR 0043) lands here: signed in, in
  // the company's name.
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

  /**
   * Close the loopback even if the landing page is never requested.
   *
   * The callback now redirects, so the close moved from "we answered the
   * callback" to "we served the page" — and a browser that never follows the
   * hop would otherwise hold port 43110 for the rest of the session. Since the
   * port is FIXED (Supabase whitelists exact redirect URLs), a held port means
   * the NEXT sign-in silently falls back to the protocol flow.
   *
   * Ten seconds is a local redirect that has already been issued, not a network
   * request; if it has not arrived by then it is not coming.
   */
  /**
   * The hosted landing pages, when there is a real origin to use.
   *
   * `https` ONLY, and parsed rather than pattern-matched: a dev build points
   * API_BASE_URL at `http://localhost:5050`, and bouncing sign-in to a local
   * dev server that may not be running would trade a cosmetic address bar for a
   * broken one. Anything that is not a plain https origin falls back to the
   * page this process serves itself, which cannot fail.
   */
  function _hostedLanding(which) {
    // QuickMind's hosted page says QuickMind: a company's app stays on its own.
    if (_companyName()) return null;
    const raw = (process.env.API_BASE_URL || '').trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:') return null;
      return `${u.origin}/auth/${which}`;
    } catch { return null; }
  }

  /** 302 to the hosted page if there is one, else to the local copy. */
  function _redirectToLanding(res, which) {
    const hosted = _hostedLanding(which);
    res.writeHead(302, { Location: hosted || `/${which}`, 'Cache-Control': 'no-store' });
    res.end();
    // A hosted redirect means the browser never comes back here, so nothing
    // would ever close the listener on that path — reap it either way. The
    // local path still needs the server alive for exactly one more request,
    // which is what the timer (rather than an immediate close) preserves.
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

  /** Start the loopback receiver. Resolves the listening server, or null when
   *  the port is taken (→ caller falls back to the protocol flow). */
  function _startLoopback() {
    return new Promise((resolve) => {
      _closeLoopback();
      const http = require('http');
      const handler = (req, res) => {
        let u;
        try { u = new URL(req.url, `http://127.0.0.1:${LOOPBACK_PORT}`); } catch { res.writeHead(400).end(); return; }
        // Route by path so sign-in and integration callbacks never cross-wire:
        //   /callback        → sign-in (Supabase OAuth code)
        //   /oauth-callback   → integration connect (provider OAuth code + state)
        // ── THE CODE DOES NOT BELONG IN THE ADDRESS BAR ──────────────────────
        // The callback lands as `…/callback?code=<uuid>`, and serving the page
        // from that request leaves the code sitting in the URL bar, in history,
        // and in anything reading over the user's shoulder. It is single-use and
        // already spent by the time the page renders, so this is not an
        // exploitable leak — it is a secret shown to the user for no reason,
        // which is its own kind of wrong.
        //
        // So the params are consumed here and the browser is sent on to a clean
        // page that carries nothing — the HOSTED one when there is a real API
        // origin to send it to, so the bar reads the product's own domain
        // instead of the app's plumbing, and the local copy otherwise.
        //
        // Consume BEFORE redirecting: if the browser never follows (extension,
        // a closed tab, no network), the sign-in still completed. The page is
        // the receipt, not the mechanism — which is exactly what makes it safe
        // to put it somewhere that can be unreachable.
        if (u.pathname === '/callback') {
          handleProtocolCallback(`quickmind://callback${u.search || ''}`);
          _redirectToLanding(res, 'signed-in');
          return;
        }
        if (u.pathname === '/oauth-callback') {
          // A company's "Continue with Microsoft" comes back on this path too
          // (ADR 0043): read before the handler takes its slot, so its page
          // says signed in, not connected.
          const entSignIn = !!(state._pendingEntSignIn && u.searchParams.get('state') === state._pendingEntSignIn.state);
          handleIntegrationCallback(`quickmind://oauth-callback${u.search || ''}`);
          if (entSignIn) { _redirectToLanding(res, 'signed-in'); return; }
          _redirectToLanding(res, 'connected');
          return;
        }
        // The landing pages. Closing here rather than on the callback is what
        // keeps the server alive for the one hop in between.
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
        // Microsoft sends a company's people back to http://localhost:… (the
        // address their IT registered: Microsoft takes plain http only for
        // localhost), and a browser may try localhost's IPv6 address first.
        // The same handler on ::1 too, best effort: a computer without an IPv6
        // loopback still has 127.0.0.1.
        try {
          const v6 = http.createServer(handler);
          v6.on('error', (e) => { console.log('[AUTH] loopback on ::1 unavailable:', e.code || e.message); });
          v6.listen(LOOPBACK_PORT, '::1');
          server._qmV6 = v6;
        } catch { /* 127.0.0.1 answers */ }
        resolve(server);
      });
    });
  }

  function buildSocialAuthUrl(provider, codeChallenge, redirectTo) {
    const authUrl = process.env.AUTH_URL;
    // Without this, a missing auth URL produces the string
    // "undefined/auth/v1/authorize?..." and shell.openExternal hands Windows
    // something it reads as a PATH — 1.0.967 opened File Explorer when a user
    // clicked "Sign in with Google". Fail with a sentence that names the cause
    // instead of doing something inexplicable.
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
    // Strict validation: only accept the exact callback path used for auth
    if (!url.startsWith("quickmind://callback")) return;
    let parsed;
    try { parsed = new URL(url); } catch { console.error("[AUTH] Malformed callback URL"); return; }
    // Reject unexpected hosts/paths (only allow quickmind://callback with no host)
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

  // ── App-bound integration OAuth (mirrors sign-in) ──────────────────────────
  // Desktop integrations used to rely on the shared server web callback, which
  // finalized the token exchange without proving the caller owned the OAuth
  // state (token-hijack risk). We now reuse the SAME loopback + custom-protocol
  // machinery as sign-in: the provider redirects the code back to THIS app at an
  // app-bound redirect_uri, and we finalize via the authenticated
  // POST /api/integrations/complete/:provider (server verifies state ownership).

  // Minimal authenticated JSON request against the API, mirroring apiClient's
  // The app-bound calls (integration and MCP OAuth, account deletion) go
  // through apiClient's request wrapper: the session is renewed ahead of expiry
  // and on a 401 by the app's ONE renewal. This used to be a private copy with
  // its own refresh, a second renewal that could race apiClient's with the
  // same refresh token. noQueue: these need the answer, not a later replay.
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

  // MCP servers (ADR 0011) — a second, independent "pending app-bound connect"
  // slot alongside _pendingIntegration. A server row isn't a fixed provider
  // key, so it can't share that slot's shape (provider name vs. a DB row id);
  // the SAME loopback receiver and the SAME callback URL still route both,
  // handleIntegrationCallback below just checks whichever slot is occupied.
  function _clearPendingMcpServer() {
    if (state._pendingMcpTimeout) { clearTimeout(state._pendingMcpTimeout); state._pendingMcpTimeout = null; }
    state._pendingMcpServer = null;
  }

  // `company`: an organization's data source (ADR 0040) — its own events,
  // so the Organization tab and Settings › Connect refresh, not a person's list.
  function _signalMcpResult(ok, serverId, errMsg, company = false) {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      const [okEv, errEv] = company ? ['org-mcp-updated', 'org-mcp-error'] : ['mcp-servers-updated', 'mcp-connect-error'];
      if (ok) state.mainWindow.webContents.send(okEv, { serverId });
      else state.mainWindow.webContents.send(errEv, { serverId, error: errMsg });
    }
  }

  // Callback receiver for the integration flow. Reached via the loopback
  // /oauth-callback path OR the quickmind://oauth-callback custom protocol
  // (open-url / second-instance). Strict URL validation mirrors
  // handleProtocolCallback; state is matched to the pending connect before
  // finalizing so a stray/forged callback can't complete someone else's flow.
  async function handleIntegrationCallback(url) {
    console.log('[INTEGRATIONS] OAuth callback received:', url);
    if (!url.startsWith('quickmind://oauth-callback')) return;
    let parsed;
    try { parsed = new URL(url); } catch { console.error('[INTEGRATIONS] Malformed callback URL'); return; }
    // Only accept the exact oauth-callback host; reject anything unexpected.
    if (parsed.hostname && parsed.hostname !== 'oauth-callback') {
      console.error('[INTEGRATIONS] Rejected callback with unexpected host:', parsed.hostname);
      return;
    }
    const code = parsed.searchParams.get('code');
    const oauthState = parsed.searchParams.get('state');
    const error = parsed.searchParams.get('error');
    const errorDesc = parsed.searchParams.get('error_description');

    // A company's "Continue with Microsoft" (ADR 0043) shares this path: its
    // own slot, taken only by the state its start was given.
    const pendingEnt = state._pendingEntSignIn;
    if (pendingEnt && oauthState && oauthState === pendingEnt.state) {
      pendingEnt.finish({ code, error, errorDesc });
      return;
    }

    const pending = state._pendingIntegration;
    const pendingMcp = state._pendingMcpServer;

    // MCP branch: only taken when there's no fixed-provider pending() AND an
    // MCP connect is waiting AND the state matches it — otherwise fall through
    // to the existing fixed-provider handling unchanged.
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
        // An organization's server finishes at its own route (ADR 0040).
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
      // Microsoft 365's refusals in words that say what to do (an admin's
      // approval, a work account); every other provider's text as it came.
      const provider = pending && pending.provider;
      _signalIntegrationResult(false, provider, require('../lib/microsoftConnect').connectErrorWords(provider, error, errorDesc));
      return;
    }
    if (!pending) {
      console.error('[INTEGRATIONS] callback arrived but no pending connect flow');
      return;
    }
    // State match: the code's state MUST equal the state issued for THIS connect.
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

  // Kick off an app-bound integration connect. Returns quickly once the browser
  // is opened; completion is delivered asynchronously to the renderer via the
  // 'integrations-updated' / 'integration-connect-error' events (the connected-
  // apps view also polls, so it flips on its own even if the event is missed).
  async function connectIntegrationAppBound(provider) {
    // Reuse the sign-in loopback receiver (now routing /oauth-callback too);
    // fall back to the custom protocol when the fixed port is unavailable —
    // exactly like auth:social.
    const server = await _startLoopback();
    state._authLoopback = server;
    // Microsoft 365 comes back to the one address the company's IT registered
    // on its own app (server/companyMicrosoftApp.js REDIRECT_URI), and a
    // company's app takes no quickmind:// links: without the loopback there
    // is no way back, so say so instead of opening a page that cannot return.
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

    // Record the pending connect BEFORE opening the browser so the callback can
    // match state → this flow. 5-minute timeout mirrors auth:social.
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

  // MCP servers (ADR 0011) — same app-bound loopback shape as
  // connectIntegrationAppBound above, but POSTs /api/mcp/servers first (which
  // both creates the row AND starts OAuth discovery/registration against the
  // user-supplied server_url) instead of reading a fixed provider config.
  // `alreadyAuthorized` (no interactive auth needed) resolves immediately with
  // no browser step at all.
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
      // Server didn't require interactive authorization — already usable.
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

  /**
   * An organization's data source (ADR 0040): an admin adding one
   * (`add`: { name, serverUrl, description, signIn }), or a sign-in to one that
   * exists (`id`: a person connecting their own account, or an admin renewing
   * the shared one). Loopback only: a company's app has no quickmind://, and
   * servers like Compass accept nothing but a localhost redirect. The server
   * keeps the PKCE verifier and every token; the browser brings the code back
   * here and it goes straight to the API with this person's session.
   */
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

      // Link this install's anonymous device id to the user's server id so
      // PostHog shows one per-user journey (desktop + server events merged).
      // Content-free: the id is the pseudonymous DB UUID, never email/name.
      if (userId) {
        try {
          const analytics = require('../lib/analytics');
          analytics.alias(userId);
          analytics.track('sign_in');
        } catch {}
      }

      // Replay any write operations that failed while the user was offline
      flushQueue().catch(() => {});

      // Tell renderer to wipe its localStorage before we load new user data
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("clear-user-data");
      }

      // Load avatar from cloud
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

      // Load this user's settings from cloud and apply them
      const cloudSettings = await loadUserSettings(userId);
      applyUserSettings(cloudSettings);
      // Pushing is EARNED by pulling. From here on this session knows what the
      // cloud holds (including "nothing" for a brand-new account), so a push
      // can no longer destroy settings it never saw. Before this line, every
      // push site must stand down — see state.settingsHydrated.
      state.settingsHydrated = true;
      console.log(`[SYNC] Loaded settings from cloud for`, email);
      // A company's app: what its admins decided for everyone, read now that
      // there is a session (lib/companyPolicy.js); asked again every 10 minutes.
      try {
        const _policy = require('../lib/companyPolicy');
        _policy.refresh({ force: true, reason: 'signed in' });
        _policy.startPolling();
      } catch (e) { console.warn('[company-policy] after sign-in:', e.message); }

      // Pull this user's conversations from the cloud and merge with any
      // local-only entries not yet synced (cloud wins on ID conflicts).
      const cloud = await fetchConversations(userId);
      const local = store.get("chatHistory", []);
      // One merge rule for both sync sites (lib/historyMerge.js) — this one used
      // to skip the de-duplication main.js did, and both keyed it on the title.
      const merged = require('../lib/historyMerge').mergeCloudHistory(cloud, local);
      store.set("chatHistory", merged);
      console.log(`[SYNC] Loaded ${cloud.length} cloud + ${local.length} local → ${merged.length} conversations for`, email);

      // Notify overlay to refresh its history list and settings
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("chat-history-updated");
        state.mainWindow.webContents.send("settings-updated");
        // Push per-user data (stats, favs, active conv) from cloud so overlay can hydrate localStorage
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

  // "Ask QuickMind" from ANOTHER app's right-click menu: the macOS Service
  // (lib/askService.js) runs `open "quickmind://ask?text=…"` with the
  // selection. Same delivery as the in-app menu's Ask row — a pending
  // strip-user-message with `run`, which the strip sends as a typed question.
  const askService = require('../lib/askService');
  function handleAskUrl(url) {
    const ask = askService.parseAskUrl(url);
    if (!ask) return false;
    if (state.isOnboarding && state.isOnboarding()) { _focusApp(); return true; }
    // A question about a selection starts a new chat (lib/stripChat.js).
    try { state.startNewStripChat?.('Ask QuickMind service'); } catch { /* not registered yet */ }
    state._pendingStripUserMessage = { transcript: ask.text, run: true };
    try { windowManager.expandStrip(store, { mode: 'command' }); } catch (e) { console.warn('[ask] expandStrip failed:', e.message); }
    return true;
  }

  // macOS: Auth0 / integration providers redirect via open-url event. Route by
  // path so integration callbacks don't run through the sign-in handler.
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

  // Windows + macOS dev: second-instance carries the protocol URL in argv
  app.on("second-instance", (_, argv) => {
    // Integration connect callback (distinct path from sign-in's ://callback).
    const intUrl = argv.find((a) => a.startsWith("quickmind://oauth-callback"));
    if (intUrl) {
      handleIntegrationCallback(intUrl);
      return;
    }
    const askUrl = argv.find((a) => a.startsWith(askService.ASK_URL_PREFIX));
    if (askUrl) { handleAskUrl(askUrl); return; }
    // "Open QuickMind" on the landing page. Windows already fell through to the
    // re-activation branch below, but only by accident of not matching anything
    // — naming it means the button cannot be broken by a future branch added
    // above it, and it documents that this URL is a real part of the contract.
    if (argv.some((a) => a.startsWith(OPEN_APP_URL))) { _focusApp(); return; }
    const url = argv.find((a) => a.startsWith("quickmind://callback"));
    if (url) {
      // Auth callback (e.g. Google). Do NOT flash the onboarding/login window to
      // the front here — the auth flow will bring the DASHBOARD forward in-place
      // once tokens resolve. Focusing the login window first made social sign-in
      // look like the app relaunching (login pops up, then swaps to the app).
      handleProtocolCallback(url);
      return;
    }
    // Normal re-activation (not an auth callback) → bring the app to front.
    _focusApp();
  });

  // ── Auth0 IPC handlers ───────────────────────────────────────────────────────
  ipcMain.handle("auth:get-user", () => {
    return store.get("authUser", null);
  });

  // Per-account onboarding status (server-authoritative). The onboarding renderer
  // calls this right after auth to decide tour-vs-skip. Falls back to the local
  // per-machine flag if the server is unreachable, so a network blip never forces
  // a returning user back through the tour.
  // Billing — get a Stripe URL from the server and open it in the user's browser
  // (hosted Checkout / Customer Portal). Returns { ok } so the renderer can toast.
  // A plan's Checkout is one of billing:change's ways now, not a channel of its own.
  ipcMain.handle("billing:topup", async (_, pack) => {
    try {
      const url = await createTopupCheckout(pack);
      if (!url) return { ok: false, error: 'No checkout URL returned.' };
      await shell.openExternal(url);
      return { ok: true };
    } catch (e) { console.error('[BILLING] topup error:', e.message); return { ok: false, error: e.message }; }
  });
  // flow 'card': straight to the card form (a declined renewal's Update card).
  ipcMain.handle("billing:portal", async (_, flow) => {
    try {
      const url = await createBillingPortal(flow === 'card' ? 'card' : null);
      if (!url) return { ok: false, error: 'No portal URL returned.' };
      if (!/^https:\/\//i.test(url)) return { ok: false, error: 'Billing sent back an unexpected link.' };
      await shell.openExternal(url);
      return { ok: true };
    } catch (e) { console.error('[BILLING] portal error:', e.message); return { ok: false, error: e.message }; }
  });
  // The Billing page's facts from Stripe (card, price, next charge, receipt
  // email). Never an error to the page: it keeps what it already shows.
  ipcMain.handle("billing:details", async () => {
    try { return (await getBillingDetails()) || { ok: false }; }
    catch (e) { console.warn('[BILLING] details unavailable:', e && e.message); return { ok: false }; }
  });
  // A plan card: the server picks the way (server/planChange.js). A Stripe page
  // opens in the browser; a change already made, or one waiting for the user's
  // agreement (code confirm_now), goes back to the renderer as it is.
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
      // Track a local "tour not finished" marker so a mid-tour quit is caught at
      // the NEXT launch (see main.js startup): not-onboarded ⇒ in progress.
      store.set("onboardingInProgress", !onboarded);
      return { ok: true, onboarded, aboutDone: !!(r && r.aboutDone) };
    } catch (e) {
      console.warn('[ONBOARDING] status check failed, using local flag:', e.message);
      const onboarded = !!store.get("onboardingComplete");
      // Offline is not "finished": a machine that has never completed the tour
      // keeps the marker, so a quit now still resumes the tour next launch.
      if (!onboarded) store.set("onboardingInProgress", true);
      return { ok: false, onboarded };
    }
  });

  // ── About you (onboarding questions) ────────────────────────────────────────
  // The choices come from server/aboutYou.js itself (staged into the app), so
  // the screens can only offer what the server accepts. No network needed to
  // draw them; saving goes to POST /api/auth/onboarding/about.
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
        // Refused anyway (revoked elsewhere, a clock running fast): renew once
        // through the app's one renewal and retry before giving up. This used
        // to renew on its own and keep the rotated refresh token from apiClient,
        // whose next renewal then offered a spent one.
        if (getAuthToken() === token) await refreshSession();
        token = getAuthToken();
        if (!token) throw e1;
        await updateUserProfile(token, { data: { name } });
      }
      // Update local store
      const user = store.get('authUser', {});
      user.name = name;
      store.set('authUser', user);
      // Notify overlay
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

      // Read and resize to 128x128 thumbnail
      const img = nativeImage.createFromPath(result.filePaths[0]);
      const resized = img.resize({ width: 128, height: 128, quality: 'best' });
      const jpegBuf = resized.toJPEG(80);
      const dataUrl = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;

      // Upload to database via API. request() swallows network failures into the
      // offline queue and returns {}, so VERIFY the server actually confirmed the
      // save (ok:true) — otherwise the photo only lives locally and won't sync.
      let cloudSaved = false;
      try {
        const up = await uploadAvatar(dataUrl);
        cloudSaved = !!(up && up.ok);
        console.log(`[avatar] upload ${cloudSaved ? 'CONFIRMED by server' : 'NOT confirmed (queued/offline?) — resp=' + JSON.stringify(up).slice(0, 120)} (${Math.round(dataUrl.length / 1024)}KB)`);
      } catch (e) {
        console.error('[avatar] upload error:', e.message);
      }

      // Update local store
      const user = store.get('authUser', {});
      user.avatar_url = dataUrl;
      store.set('authUser', user);

      // Notify overlay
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
      // A current token: the one stored at sign-in has run out an hour later.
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
      // Real deletion is SERVER-SIDE (DELETE /api/auth/account): it cascade-deletes
      // all user data, purges Redis, and removes the Supabase auth identity via the
      // service-role key — which must never live in a client. Call it (with the
      // 401→refresh retry), THEN tear the local session down to onboarding exactly
      // like logout, so the app can't linger signed-in as a now-deleted account.
      // (Previously this was a stub that returned success without deleting anything.)
      const result = await _integrationApiCall('DELETE', '/api/auth/account');
      await _teardownToOnboarding();
      return { ok: true, ...(result && typeof result === 'object' ? result : {}) };
    } catch (e) {
      throw new Error(e.message || 'Failed to delete account');
    }
  });

  // Tear the local session down to the onboarding window. Shared by logout AND
  // account deletion so both leave the app in a clean signed-out state (clears
  // tokens + cached per-user identity, closes strip/pill, swaps main→onboarding).
  async function _teardownToOnboarding() {
    // Tear down any in-progress meeting recording first — the windows that feed
    // it audio are about to be destroyed, so stop the recorder cleanly.
    try { await require('../lib/companyFeatures').meetingsIpc().abortRecording(); } catch (e) { console.error('[auth] abort recording on logout failed:', e.message); }

    // Let the note editors save what they hold BEFORE the token goes: a save
    // that reached main after setAuthToken(null) went out without a bearer and
    // was dropped as a 401. Capped, so a dead network cannot hold sign-out.
    try { await require('../lib/notesFlush').flushNotesInWindows([state.mainWindow, state.miniStripWindow], { timeoutMs: 1500 }); } catch {}

    setAuthToken(null);
    setRefreshToken(null);
    store.delete("authToken");
    store.delete("authIdToken");
    store.delete("authRefreshToken");
    store.delete("authUser");
    authRemember.clear(store);   // the next sign-in makes its own choice
    // The Dock menu offers signing in, not a meeting nobody can record.
    try { require('../lib/trayController').updateDockMenu(); } catch { /* no Dock menu yet */ }
    resetUserSettings();

    // Clear cached per-user identity + content so it can't bleed into the NEXT
    // account that signs in on this machine. This is the "new user was shown the
    // previous user's name" bug: `userName` survived logout, pre-filled the next
    // signup/onboarding, and got baked into that user's real profile. All of
    // these are cloud-backed and re-sync on the next login.
    store.delete("userName");   // ← the name-leak fix
    store.delete("useCases");
    store.delete("dictionary");
    store.delete("snippets");

    // Close the pill/strip window — user must be logged in to use it. True
    // teardown (not just a collapse) — see windowManager.js destroyPillWindow;
    // its own 'closed' handler nulls state.miniStripWindow.
    windowManager.destroyPillWindow();

    // Reset in-memory conversation state
    state.clearConversationState();

    // Unregister global shortcuts so the hotkey doesn't work while logged out
    globalShortcut.unregisterAll();

    // Create onboarding FIRST (before destroying main) to avoid window-all-closed killing the app
    windowManager.createOnboardingWindow(store);

    // Same seamless handoff as sign-in, in reverse: keep the main window up until
    // the onboarding window is actually visible, then destroy it — so there's no
    // blank gap where neither window is on screen (which read as a relaunch).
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
      setTimeout(_closeMain, 3000);   // failsafe if 'show' never fires
    } else {
      _closeMain();
    }
  }

  ipcMain.handle("auth:logout", async () => {
    await _teardownToOnboarding();
    return { success: true };
  });

  // Pending signup info — stored temporarily until OTP is verified
  let _pendingSignup = null;

  ipcMain.handle("auth:signup", async (_, { name, email, password }) => {
    try {
      const signupData = await signupWithEmail(name, email, password);
      console.log('[AUTH] Signup response session:', signupData?.session, 'access_token:', !!signupData?.access_token);

      // If Supabase returned a session immediately, email confirmation is disabled — log in directly
      if (signupData?.access_token) {
        const tokens = signupData;
        const user = decodeIdToken(tokens.access_token || "");
        authRemember.setRemember(true, store);   // a new account is kept (no "Remember me" there)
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

      // No session returned — Supabase requires email confirmation and has
      // already emailed the 6-digit code. Hold the name for post-verify display.
      _pendingSignup = { name, email };
      return { success: true, needsVerification: true, email };
    } catch (e) {
      const msg = (e.message || '').toLowerCase();
      if (msg.includes('already registered') || msg.includes('already exists') || msg.includes('user already')) {
        // Account exists but may be unconfirmed — re-send the Supabase code so
        // they can verify and finish onboarding.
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

  // ── Forgot password: step 1 — email the 6-digit recovery code ────────────────
  // Always report success (Supabase itself doesn't reveal whether the email
  // exists, and neither should we) so the UI shows the same "if an account exists,
  // we sent you a code" message regardless.
  ipcMain.handle("auth:forgot-password", async (_, { email }) => {
    try { await requestPasswordReset(String(email || '').trim()); } catch (e) { console.warn('[AUTH] forgot-password:', e.message); }
    return { success: true };
  });

  // ── Forgot password: step 2 — verify the code, set the new password, sign in ──
  // Recovery OTP → a valid session; PUT the new password with it; then store the
  // session so the user is logged straight in (same handoff as verify-otp).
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
      // Verify the Supabase-emailed 6-digit code → returns a full session.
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

  // ── Session persistence, ONE copy ───────────────────────────────────────
  // Password and Google sign-in each had their own paste of this; the
  // second-step flows would have made four. `email` is passed when the token
  // may not carry one (password grant); otherwise it is read from the claims.
  // `remember` is a NEW sign-in's "Remember me"; a session saved again (two-
  // step turned on, a code accepted mid-session) passes none and keeps its own.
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
  // GoTrue answers a correct password with an aal1 session even when the
  // account has a verified factor; the API will refuse that session. So the
  // gate is applied HERE, before anything is persisted: an enrolled account
  // parks the aal1 tokens in memory, starts a challenge, and the renderer
  // shows the code screen. Only a verified code (or a recovery code) turns
  // the parked tokens into a signed-in session.
  let _mfaPending = null; // { tokens, email, factorId, challengeId }

  function _verifiedTotpFactor(user) {
    const f = (user && Array.isArray(user.factors) ? user.factors : []).find((x) => x && x.status === 'verified' && (x.factor_type === 'totp' || !x.factor_type));
    return f ? f.id : null;
  }

  // `remember`: the sign-in screen's "Remember me" (false = this run only,
  // lib/authRemember.js). Anything else, Google and Apple from the sign-up
  // screen included, keeps the session.
  async function _completeSignIn(tokens, email, remember) {
    const keep = remember !== false;
    let user = null;
    try { user = await getAuthUser(tokens.access_token); }
    catch (e) {
      // Cannot read the account → cannot prove it owes no second step. Fail
      // closed: do not sign in on a guess.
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

  // ── A company's people (ADR 0037): sign in with an emailed code ──────────
  // A company's app has no passwords and no Google/Apple buttons (Microsoft is
  // the one other way in, auth:ent-microsoft below, ADR 0043): the server
  // emails a code in the company's name to an invited address (or one on the
  // company's domain, when its admin allows it), and a right code comes back
  // as an ordinary session. Errors are the server's own sentences, which
  // never name QuickMind.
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
      // Make sure the pill/strip exists after sign-in. It is created at startup
      // only when ALREADY logged in, and at onboarding completion — a company
      // member signing in on a fresh install hits neither, so the pill never
      // appeared until it was toggled off and on. Idempotent and onboarding-aware
      // (a no-op if it exists or onboarding is still running, which creates it
      // on completion), so calling it here is safe.
      setTimeout(() => { try { windowManager.createPillWindow(store); } catch { /* created at onboarding completion instead */ } }, 500);
      return { success: true, user: u, role: r.role, firstTime: !!r.firstTime };
    } catch (e) {
      return { success: false, error: _entErr(e, "That code didn't work. Try again."), code: e && e.body && e.body.code };
    }
  });

  // "Continue with Microsoft" (ADR 0043, addendum 2026-11-08): offered when
  // the server says it can (the company's public brand), and run through the
  // loopback's /oauth-callback (lib/entMicrosoftSignIn.js). The session is
  // kept as the code's is.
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
      // The address the company's IT registered on its own Microsoft app.
      redirectUri: `http://localhost:${LOOPBACK_PORT}/oauth-callback`,
      startLoopback: async () => { const server = await _startLoopback(); state._authLoopback = server; return server; },
      closeLoopback: _closeLoopback,
      openExternal: (url) => shell.openExternal(url),
      persist: (r) => {
        const u = _persistSession({ access_token: r.access_token, refresh_token: r.refresh_token }, (r.user && r.user.email) || "", true);
        store.set("companyRole", r.role === "admin" ? "admin" : "member");
        // Ensure the pill exists after sign-in (see the emailed-code path above).
        setTimeout(() => { try { windowManager.createPillWindow(store); } catch { /* onboarding completion creates it */ } }, 500);
        return u;
      },
    });
  });

  ipcMain.handle("auth:mfa-pending", () => (_mfaPending ? { pending: true, email: _mfaPending.email } : { pending: false }));

  // The six digits from the authenticator. A challenge is minted per attempt;
  // GoTrue expires them quickly and rate-limits attempts on its side too.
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

  // Lost the phone. The parked aal1 token is exactly what /api/mfa/recover
  // wants; on success the account has no factor left, so those same tokens
  // are now a complete session.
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

  // ── Profile → Security ─────────────────────────────────────────────────
  //
  // A CURRENT access token, not the one stored at sign-in. These handlers talk
  // to GoTrue directly, bypassing apiClient's refresh-on-401; the first build
  // read `authToken` from the store — written at sign-in, never updated — and
  // an hour into any session every one of them failed with "token is
  // expired". Start from apiClient's live copy, and if that is within a
  // minute of expiring (or already has), refresh it here and persist all
  // three keys, exactly as a sign-in would.
  //
  // ONE RENEWAL FOR THE WHOLE APP. This used to refresh on its own (as did the
  // integration calls and the profile rename): a second renewal that could
  // spend the refresh token apiClient was about to use. apiClient holds the
  // live session — restored from the store at launch, renewed in place, and
  // persisted (all three keys) by main.js's setOnTokenRefreshed — so ask it.
  async function _freshAccessToken() {
    if (!getAuthToken() && !getRefreshToken()) {
      // Never expected after launch (main.js restores both first); if it
      // happens, the stored session is the same one, so load it.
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
      // What shape GoTrue's qr_code takes in the version we run — logged once
      // per enrolment so the next person does not have to guess (the renderer
      // draws its own from `uri` and uses this only as a fallback).
      console.log(`[MFA] enrol: qr_code=${String(f.totp?.qr_code || '').slice(0, 40).replace(/\s+/g, ' ')}… uri=${f.totp?.uri ? 'yes' : 'no'}`);
      return { ok: true, factorId: f.id, qr: f.totp?.qr_code || '', secret: f.totp?.secret || '', uri: f.totp?.uri || '' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // First code from the app → the factor is verified, the session is aal2,
  // and the recovery codes are minted while that session is fresh.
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

  // Abandoned mid-way: drop the unverified factor so it does not count
  // against the enrolment cap or confuse the next attempt.
  ipcMain.handle("auth:mfa-enroll-cancel", async (_, { factorId } = {}) => {
    try { if (factorId) await unenrollFactor(await _freshAccessToken(), factorId); } catch {}
    return { ok: true };
  });

  // Turning it off needs a current code: proves possession, and gives GoTrue
  // the aal2 session it requires to unenrol a verified factor.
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

  // An EXISTING session that owes a second step — two-step was turned on from
  // another device, or this session predates it. Parks the stored tokens the
  // same way a fresh sign-in would, so the onboarding window's code screen
  // finishes it. Returns whether that happened.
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

  // Mid-session: the API just said mfa_required. Park and open the code screen once.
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
      // Same gate as the password path: a Google account with two-step on
      // parks here and finishes on the code screen.
      state._pkceResolve = async (tokens) => {
        try { resolve(await _completeSignIn(tokens, null, remember)); }
        catch (e) { resolve({ success: false, error: e.message }); }
      };
      state._pkceReject = (e) => resolve({ success: false, error: e.message });

      // Loopback receiver first (reliable, no browser protocol prompts); the
      // custom protocol remains as fallback when the port is taken. The
      // loopback URL must be in Supabase's redirect whitelist.
      _startLoopback().then((server) => {
        state._authLoopback = server;
        const redirectTo = server
          ? `http://127.0.0.1:${LOOPBACK_PORT}/callback`
          : ((process.env.API_BASE_URL || '').replace(/\/+$/, '') ? `${(process.env.API_BASE_URL || '').replace(/\/+$/, '')}/auth/desktop-callback` : 'quickmind://callback');
        console.log(`[AUTH] social sign-in via ${server ? 'loopback' : 'protocol'} redirect`);
        shell.openExternal(buildSocialAuthUrl(provider, challenge, redirectTo));
      });

      // 5-minute timeout
      setTimeout(() => {
        _closeLoopback();
        if (state._pkceReject) state._pkceReject(new Error("Authentication timed out"));
      }, 300000);
    });
  });

  ipcMain.handle("complete-onboarding", async (_, data) => {
    console.log('[ONBOARDING] Completing onboarding with data:', data);
    // Screen & audio was switched on during setup, and macOS only lets a NEW
    // process use it (lib/screenGrant.js): the last screen asked to reopen
    // QuickMind instead of opening its windows. Everything below is saved
    // first, then the app restarts straight into the main window.
    const reopen = !!(data && data.reopen) && process.platform === 'darwin';

    // Save all onboarding data. onboardingComplete stays as a local per-machine
    // cache; the AUTHORITATIVE record is per-account on the server (marked below),
    // so a returning user skips the tour on any machine.
    store.set("onboardingComplete", true);
    store.set("onboardingInProgress", false);   // tour finished — clear the resume marker
    store.set("permissionsStepPending", false); // safety: never resume a finished flow
    // The pill keeps the mic ready only once setup is done (lib/readyMic.js).
    try { state.sendToWindow(state.miniStripWindow, 'mic-ready-changed'); } catch { /* its regular look catches up */ }
    const _marked = (async () => { try { await markOnboardingComplete(); } catch {} })();

    // Browsers are asked the first time QuickMind reads a page in one
    // (macCapture's _ensureChromeJSFromAE, and macOS's own Automation prompt on
    // the first tab read), never as a burst of prompts the moment setup ends.
    // The flag stays: it stops main.js's one-time setup for accounts that
    // onboarded before setup asked anything about browsers.
    if (process.platform === "darwin") store.set("browserDomAccessSetup", true);

    // Start the focus tracker + mac context watchers NOW — boot skips them until
    // onboarding completes, because their first AppleScript calls (System Events
    // enumeration / focused-app poll) fire the one-time macOS Automation consent
    // and must never ambush the signup screen. (Reopening: the next boot does.)
    if (!reopen) setTimeout(() => {
      try { require("../lib/focusTracker").startAppTracking(); } catch (e) { console.warn('[appTracker] start failed:', e.message); }
      try { startMacContextWatchers?.(); } catch (e) { console.warn('[macWatchers] start failed:', e.message); }
      try { require("../lib/appState").startInputHook?.(); } catch (e) { console.warn('[uiohook] start failed:', e.message); }
    }, 2000);
    if (data.name) store.set("userName", data.name);
    if (data.useCases) store.set("useCases", data.useCases);
    if (data.serverUrl) store.set("serverUrl", data.serverUrl);

    // Persist the hotkeys CHOSEN on the onboarding Hotkeys screen — and only
    // those.
    //
    // THIS USED TO WRITE WHATEVER ONBOARDING SUBMITTED, UNCONDITIONALLY, and
    // that is how a user's hotkeys got wiped over and over. The Hotkeys screen
    // is PREFILLED with the built-in defaults, so a user who leaves it alone —
    // which is most of them, and all of them on a re-onboard — submits
    // "CommandOrControl+Space" / "Ctrl+Alt+Space" / "" verbatim. Writing those
    // did three things in order, each worse than the last: overwrote the values
    // already restored from the cloud, stamped a fresh _settingsModifiedAt so
    // the next sync decided LOCAL WAS NEWER and refused to restore them again,
    // and then pushed the defaults up as the new cloud copy. One click through a
    // screen the user did not touch destroyed the setting on every machine.
    //
    // A value equal to the default is indistinguishable from "not chosen", so it
    // is treated as not chosen. The cost is that someone who deliberately wants
    // the default while the cloud holds a custom binding must set it in
    // Settings; the alternative is what we had.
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
    // stripHotkey has no default binding, so "" IS the default — an empty field
    // is the untouched state, not a deliberate clearing.
    if (_chosen(data.stripHotkey, (_defaults.stripSettings || {}).stripHotkey || '')) {
      const ss = store.get("stripSettings", {});
      store.set("stripSettings", { ...ss, stripHotkey: data.stripHotkey });
      _hotkeysChanged = true;
    }
    // Only claim to be newer than the cloud when something actually changed here.
    // Bumping this unconditionally is what made the skip-check reject the user's
    // own saved settings on every subsequent launch.
    if (_hotkeysChanged) store.set("_settingsModifiedAt", Date.now());
    if (!_hotkeysChanged) console.log('[ONBOARDING] hotkeys untouched (all defaults) — keeping existing/cloud values');

    // Push the onboarding-chosen settings (hotkeys, strip hotkey, …) to the cloud
    // so they survive logout and follow the user to another machine. Settings
    // changes sync via save-settings, but onboarding writes straight to the store
    // and never synced — so an onboarding-only hotkey was lost on logout / on a
    // second machine. dbUserId is set by postAuthSync before onboarding completes.
    let _synced = null;
    try {
      const uid = store.get("dbUserId");
      // GATED ON HYDRATION — this push is the reinstall wipe when it is not.
      // postAuthSync is fire-and-forget, so on a fresh install the tour runs
      // concurrently with the cloud pull; completing it here pushed
      // collectUserSettings(store) — defaults, the pull not landed yet — and
      // the server merge overwrote every key: hotkeys, writing rules, all of
      // it, for every device. If the pull has not landed, skip: for an
      // already-onboarded account the cloud values are the truth and will
      // apply the moment it lands; for a genuinely new account the pull is an
      // empty blob, hydration marks immediately, and this push proceeds.
      if (uid && !state.settingsHydrated) {
        console.warn('[ONBOARDING] settings cloud-sync SKIPPED — not hydrated from cloud yet (the push that used to run here is the reinstall wipe)');
      } else if (uid && typeof saveUserSettings === 'function' && typeof collectUserSettings === 'function') {
        const payload = collectUserSettings(store);
        payload._settingsModifiedAt = store.get('_settingsModifiedAt');
        _synced = saveUserSettings(uid, payload).catch(e => console.warn('[ONBOARDING] settings cloud-sync failed:', e.message));
      }
    } catch (e) { console.warn('[ONBOARDING] settings cloud-sync error:', e.message); }

    if (reopen) {
      // The server's "onboarded" mark and the settings push are in flight. A
      // restart that cut them off would show this account the tour again on
      // another machine, so wait for both, but never long.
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

    // Remember where the onboarding window sits, so on a first sign-in the
    // overlay opens centred on the SAME spot (below): the swap then reads as
    // the window growing in place, not a different one opening elsewhere.
    const _obBounds = (state.onboardingWindow && !state.onboardingWindow.isDestroyed())
      ? state.onboardingWindow.getBounds() : null;
    // Read before createOverlayWindow, which can save bounds of its own.
    const _hadSavedBounds = !!(store.get('windowBounds') || {}).width;

    // Create main overlay FIRST (before destroying onboarding) to avoid window-all-closed killing the app
    console.log('[ONBOARDING] Creating overlay window...');
    windowManager.createOverlayWindow(store);

    const _overlay = state.mainWindow;
    // The (still-hidden) overlay at its own size before it shows: no growing
    // from the sign-in window's size afterwards.
    try { windowManager.placeMainWindowAfterSignIn(store, _obBounds, _hadSavedBounds); } catch (e) { console.warn('[ONBOARDING] place window:', e.message); }

    // Hand off smoothly: keep the onboarding window on screen UNTIL the overlay is
    // actually visible, then remove it. Destroying it immediately (while the
    // overlay is still show:false, loading its renderer) left a blank gap that
    // read as the app closing and relaunching. With matched bounds + a swap only
    // once the overlay is shown, it reads as a single continuous window.
    const _closeOnboarding = () => {
      if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
        console.log('[ONBOARDING] Overlay ready — closing onboarding window.');
        state.onboardingWindow.destroy();
        state.onboardingWindow = null;
      }
    };
    if (_overlay && !_overlay.isDestroyed() && !_overlay.isVisible()) {
      _overlay.once('show', () => {
        // Bring the dashboard to front (important for social sign-in, where the app
        // was backgrounded behind the browser), THEN remove onboarding underneath.
        try { _overlay.focus(); } catch {}
        _closeOnboarding();
      });
      // Failsafe: if 'show' never fires (renderer hiccup), don't strand onboarding.
      setTimeout(_closeOnboarding, 3000);
    } else {
      _closeOnboarding();
    }
    windowManager.createTray(store);
    shortcuts.registerShortcut(store, deps.clipboardAndCapture);
    // After the real hotkeys: when Fn is one of them, its watch carries on.
    try { state.endOnboardingHotkeys && state.endOnboardingHotkeys(); } catch { /* Fn stays as it was */ }
    // Onboarding is done (window destroyed above) — bring QuickDot's global
    // hotkeys online now that the guard in _registerQuickDotShortcuts will pass.
    try { state.registerQuickDotShortcuts && state.registerQuickDotShortcuts(); } catch {}

    // Create the pill/strip window now that user is authenticated — it boots
    // collapsed and honors floatingBtnEnabled internally (hidden if the user
    // had it turned off). If stripAlwaysShow is also on, expand it shortly
    // after, same as the two-step timing this always had.
    setTimeout(() => windowManager.createPillWindow(store), 500);
    if (store.get("stripAlwaysShow", false)) {
      // noMorph: first reveal after login has no pill gesture to morph out of.
      setTimeout(() => windowManager.expandStrip(store, { screenContext: "", mode: "command", noMorph: true }), 900);
    }

    console.log('[ONBOARDING] Setup complete! Welcome to QuickMind!');

    return { success: true };
  });

  ipcMain.handle("check-permissions", async () => {
    if (process.platform === 'win32') {
      // Windows has no TCC — the ONE gate that silently breaks the app is the
      // mic privacy switch pair (master + "desktop apps"); either off and
      // getUserMedia records silence with no error. Read from ConsentStore.
      let mic = 'granted';
      try { const c = require('../lib/winMic').getMicConsent(); if (c === 'denied') mic = 'denied'; } catch {}
      return { platform: 'win32', mic, accessibility: true, screen: 'granted', fullDisk: true };
    }
    if (process.platform !== 'darwin') return { platform: process.platform, mic: 'granted', accessibility: true, screen: 'granted', fullDisk: true };
    const { systemPreferences } = require('electron');
    // Automation (Apple Events) is per-TARGET; the map is keyed by the targets
    // QuickMind automates (systemEvents, chrome, safari…) with values
    // granted|denied|not-determined|not-running|unknown. No-prompt check.
    let automation = {};
    try { automation = await require('../lib/automationPermission').statusMap(); } catch {}
    // Chrome's "Allow JavaScript from Apple Events" — the switch behind full
    // DOM page reading. 'granted' | 'off' | 'unknown' | 'not-running' (probe
    // cached 30s). 'unknown' means the probe could not reach Chrome to ask (no
    // front window, a chrome:// tab, Automation not granted) — it is NOT 'off',
    // and conflating the two is what made this claim the toggle was disabled on
    // machines where it had been on for weeks.
    let chromeJsAe = 'not-running';
    try { chromeJsAe = await require('../lib/macCapture').chromeJsAeStatus(); } catch {}
    // Safari's own "Allow JavaScript from Apple Events" — without it a Meet
    // call in Safari never shows who is speaking. Same four answers, same rule:
    // 'unknown' is not 'off'. Never launches Safari, never prompts.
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
      // macOS has no query API for the system-audio-capture or Speech consents,
      // so "primed" is our own flag: set once the Meeting Audio onboarding card
      // has run its prompts on this machine. Without this, an already-onboarded
      // account skips the permissions screen entirely and the meeting consents
      // are never requested — the first Local meeting then records silence.
      meetingAudio: !!store.get('meetingAudioPrimed', false),
    };
  });

  // Automation repair path (per target key from automationPermission.TARGETS):
  //   not-determined → fire the real one-time macOS consent (benign event)
  //   denied         → macOS never re-prompts; open the Automation pane so the
  //                    user can flip the existing QuickMind → <app> toggle
  //   not-running    → nothing to prompt (browser closed); open the pane too
  // Resolves with the fresh status so the UI can update in place.
  ipcMain.handle("request-automation-permission", async (_e, targetKey) => {
    if (process.platform !== 'darwin') return 'granted';
    try {
      const auto = require('../lib/automationPermission');
      const st = auto.check(auto.TARGETS[targetKey]?.bundleId || '');
      if (st === 'granted') return 'granted';
      if (st === 'not-determined' || ((targetKey === 'systemEvents' || auto.TARGETS[targetKey]?.launchToAsk) && st === 'not-running')) {
        // System Events is a faceless daemon — the benign event launches it
        // invisibly, so prompting is safe even when "not running". The
        // Assistant's apps (launchToAsk) are started on purpose: the user
        // pressed Allow for exactly that app.
        return await auto.requestPrompt(targetKey);
      }
      require('../lib/settingsPane').openPrivacyPane('Privacy_Automation');
      return st;
    } catch { return 'unknown'; }
  });

  // Chrome "Allow JavaScript from Apple Events" helper (Settings → Permissions
  // "Fix" button): re-shows the enable dialog regardless of the once-per-boot /
  // opt-out gating — an explicit click is explicit consent to see it again.
  ipcMain.handle("chrome-jsae-help", async () => {
    try { await require('../lib/macCapture').promptEnableJsFromAE('Google Chrome', true); return true; }
    catch { return false; }
  });

  // Safari's switch (Settings → Permissions "Set Up"): no dialog first — the
  // click on Set Up is the consent. Resolves once the pointing card is up; the
  // watching continues in the background (lib/safariSetup.js).
  ipcMain.handle("safari-jsae-help", async () => {
    try { return await require('../lib/safariSetup').startSafariSetup({ source: 'settings' }); }
    catch { return { ok: false, outcome: 'error' }; }
  });

  // Generic privacy-settings opener for the settings Permissions page — the OS
  // request APIs only work while a consent is not-determined; once DENIED, the
  // only path back is the right settings pane. macOS: Privacy & Security panes.
  // Windows: ms-settings URIs (mic privacy switches live there).
  const _PRIVACY_PANES = new Set(['Privacy_Microphone', 'Privacy_ScreenCapture', 'Privacy_Accessibility', 'Privacy_Automation', 'Privacy_AllFiles', 'Privacy_SpeechRecognition']);
  // Panes where the user must hand-add/toggle the app (no OS prompt exists) —
  // these get the drag-to-grant coach bar. Popup-style panes (mic, Automation,
  // Speech) don't: the app is already listed there, the toggle is the fix.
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
    // Opens System Settings and marks the app for the user to enable
    console.log('[perm] accessibility: prompting');
    systemPreferences.isTrustedAccessibilityClient(true);
    console.log('[perm] accessibility: opening Settings pane');
    require('../lib/settingsPane').openPrivacyPane('Privacy_Accessibility');
    // Manual-add pane → float the drag-to-grant coach bar over it.
    console.log('[perm] accessibility: scheduling coach');
    try { require('../lib/permissionCoach').showPermissionCoach('accessibility'); } catch {}
    console.log('[perm] accessibility: handler done');
    return false;
  });

  // Speech Recognition — TCC gate for Apple's on-device meeting engine
  // (SpeechAnalyzer). Requested via the bundled helper's --request-auth mode so
  // the consent appears during onboarding instead of a silent denial killing the
  // first meeting. No-op where the helper isn't bundled (pre-macOS-26, Windows).
  ipcMain.handle("request-speech-permission", async () => {
    if (process.platform !== 'darwin') return true;
    try {
      const { requestSpeechAuth } = require('../lib/localMeetingStream');
      return await requestSpeechAuth().finally(() => {
        // Primed = the prompts have been surfaced on this machine (granted or
        // not) — neither onboarding nor first-Record asks again.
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

  // Full Disk Access — needed to read iMessage (~/Library/Messages/chat.db).
  // macOS has no prompt API for it, so we just open the right Settings pane.
  ipcMain.handle("request-full-disk-access", async () => {
    if (process.platform !== 'darwin') return true;
    if (_hasFullDiskAccess()) return true;
    const { shell } = require('electron');
    // Anchor is Privacy_AllFiles — 'Privacy_AllFilesAccess' is NOT a real
    // anchor and macOS silently opens the Privacy & Security ROOT instead,
    // stranding the user (and the coach bar) with no list to drag into.
    console.log('[perm] fullDisk: opening Settings pane');
    require('../lib/settingsPane').openPrivacyPane('Privacy_AllFiles');
    console.log('[perm] fullDisk: scheduling coach');
    try { require('../lib/permissionCoach').showPermissionCoach('fullDisk'); } catch {}
    console.log('[perm] fullDisk: handler done');
    return false;
  });

  // Screen & audio as a NEW process sees it (lib/screenGrant.js). This process
  // cannot see its own grant until it restarts, so setup polls this to move on
  // the moment the toggle flips; null means it cannot tell.
  ipcMain.handle("permissions:screen-fresh", async () => {
    const g = require('../lib/screenGrant');
    if (g.screenGrantedHere()) return true;
    return g.screenGrantedFresh();
  });
  // On, but not yet for this process: the end of setup reopens QuickMind once.
  ipcMain.handle("permissions:screen-reopen-needed", async () => {
    try { return await require('../lib/screenGrant').reopenNeeded(); } catch { return false; }
  });
  // A permission setup asked for has just turned on (onboarding's steps, the
  // Finish setup list): take the drag helper down, close System Settings if
  // QuickMind opened it (lib/settingsPane.js says when that is safe), and bring
  // back the window that asked, so the user carries on in QuickMind instead of
  // hunting for it behind Settings (2026-10-23).
  ipcMain.handle("permissions:done", (e) => {
    if (process.platform !== 'darwin') return false;
    try { require('../lib/permissionCoach').hidePermissionCoach(); } catch { /* the bar is a helper */ }
    // Accessibility on from the Finish setup list: the hotkeys that are one key
    // on its own (Fn, Right ⌘, the defaults) are watched through it, so watch
    // now rather than after a restart. Never during setup, which starts it at
    // its end (complete-onboarding).
    if (!(state.isOnboarding && state.isOnboarding())) {
      try {
        if (require('electron').systemPreferences.isTrustedAccessibilityClient(false)) {
          state.startInputHook?.();
          shortcuts.registerShortcut(store, deps.clipboardAndCapture);   // the Fn tap starts with it
        }
      } catch (err) { console.warn('[permissions] hotkeys after Accessibility:', err && err.message); }
    }
    let closed = false;
    try { closed = require('../lib/settingsPane').closeSettingsIfOurs(); } catch { /* left open, still fine */ }
    try {
      const w = require('electron').BrowserWindow.fromWebContents(e.sender);
      if (w && !w.isDestroyed()) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); }
      app.focus({ steal: true });
    } catch { /* the user can click back */ }
    return closed;
  });

  ipcMain.handle("relaunch-app", () => {
    // Dev-safe relaunch — a bare app.relaunch() in an unpackaged run respawns
    // the Electron welcome window instead of QuickMind (see lib/relaunch.js).
    require('../lib/relaunch').relaunchApp();
  });

  // The onboarding permissions page marks itself "in progress" while shown and
  // clears the marker when the user clicks Continue. Accessibility / Screen
  // Recording grants force an app restart (macOS "Quit & Reopen"), and without
  // this marker the relaunch saw core permissions satisfied and dropped the
  // user straight into the app, abandoning the remaining permission cards.
  ipcMain.handle("set-permissions-pending", (_, pending) => { store.set('permissionsStepPending', !!pending); return true; });
  ipcMain.handle("get-permissions-pending", () => !!store.get('permissionsStepPending', false));

  // Expose the app-bound integration connect so ipc/integrations.js can drive it
  // through the loopback + custom-protocol machinery that lives in this module.
  return { connectIntegrationAppBound, connectMcpServerAppBound, connectCompanyMcpAppBound, checkExistingSessionMfa };
}

module.exports = { register, secureGet };
