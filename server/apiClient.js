'use strict';

/**
 * apiClient.js — HTTP client used by desktop/main.js instead of direct DB access.
 * Exports the same function signatures as conversationSync.js so main.js changes
 * are minimal. All requests are authenticated via an Auth0 id_token stored in
 * module-level state (set via setAuthToken).
 *
 * Features:
 *  - 10-second timeout on all requests (Improvement 1)
 *  - Auto-refresh on 401 using stored refresh_token (Improvement 3c)
 *  - Offline write queue for POST/PUT/DELETE network failures (Improvement 4)
 *  - SSE streaming for AI commands (Improvement 5c)
 */

const http  = require('http');
const https = require('https');
const url   = require('url');

const API_BASE_URL = (process.env.API_BASE_URL || 'http://localhost:5050').replace(/\/$/, '');
console.log(`[apiClient] API_BASE_URL = ${API_BASE_URL}`);

// ── On-prem self-signed certificate pinning (ADR 0047) ──────────────────────
//
// A fully on-prem server (GOFSCO) presents a self-signed certificate, baked into
// the build as SERVER_CERT_PEM. ADDING it to Node's trust store does not work in
// Electron: its TLS verifier ignores both https.globalAgent's CA and a
// tls.createSecureContext patch (measured on 1.0.36 and 1.0.37 — serverTrust
// logged the cert as trusted and every request still failed "unable to verify
// the first certificate"). So this does not touch the CA store at all. It pins
// the cert MANUALLY: for the on-prem host only, accept the TLS handshake
// (rejectUnauthorized: false), then require the server's leaf certificate to be
// EXACTLY the one baked in (SHA-256), and tear the request down on any mismatch.
// That is real pinning — a different cert (a man in the middle) is rejected —
// and nothing Electron does to the CA store can interfere. Public hosts are
// untouched (the branch only runs for the pinned host). Unset on QuickMind's own
// apps, so this is inert there.
const _serverPin = (() => {
  let pem = process.env.SERVER_CERT_PEM || '';
  if (pem && !pem.includes('BEGIN CERTIFICATE')) {
    try { pem = Buffer.from(pem, 'base64').toString('utf8'); } catch { return null; }
  }
  if (!pem || !pem.includes('BEGIN CERTIFICATE')) return null;
  let host = '';
  try { host = new url.URL(API_BASE_URL).hostname; } catch { return null; }
  const der = pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  let fp = '';
  try { fp = require('crypto').createHash('sha256').update(Buffer.from(der, 'base64')).digest('hex'); } catch { return null; }
  if (!host || !fp) return null;
  console.log(`[apiClient] pinning the on-prem server certificate ${fp.slice(0, 12)}… for ${host}`);
  return { host, fp };
})();

/**
 * https/http.request, with manual certificate pinning for the on-prem host.
 * A drop-in for `lib.request(options, cb)`: for the pinned host it disables the
 * CA check (which Electron would fail anyway) and instead verifies the server's
 * certificate fingerprint against the baked one, destroying the request on a
 * mismatch. Every other host behaves exactly as `lib.request`.
 */
function _pinnedRequest(lib, options, cb) {
  const pin = _serverPin && lib === https && options && options.hostname === _serverPin.host;
  // agent:false — a fresh connection per request to the on-prem server, never a
  // pooled keep-alive one. When the VPN drops, a pooled TCP connection is not
  // closed, it just goes silent: every request reusing it hung to its own
  // timeout ("API request timed out", "AI stream timed out") because a reused
  // socket never "connects", so the connect check could not see it (measured in
  // a GOFSCO tester's log, 2026-11-29). A fresh connect off the network fails
  // at once and says "Can't reach your organization's server". On a LAN the
  // extra handshake costs nothing that matters.
  if (pin) options = { ...options, rejectUnauthorized: false, agent: false };
  const req = lib.request(options, cb);
  if (pin) {
    req.on('socket', (socket) => {
      socket.on('secureConnect', () => {
        let got = '';
        try {
          const cert = socket.getPeerCertificate && socket.getPeerCertificate();
          got = cert && cert.fingerprint256 ? String(cert.fingerprint256).replace(/:/g, '').toLowerCase() : '';
        } catch { got = ''; }
        if (got !== _serverPin.fp) {
          req.destroy(new Error('The server certificate does not match the pinned on-prem certificate.'));
        }
      });
    });
  }
  return req;
}

// ── "Can't reach the server" instead of "timed out" ─────────────────────────
//
// When the server is unreachable (an on-prem user off the VPN, no network, DNS
// failure, connection refused) the connect hangs and the request's own timeout
// fires with a message about timing out — which is not what happened. Classify
// the connection-phase failures and say so plainly, and for an on-prem build
// (a pinned server) point at the network/VPN. Also fail FAST, so the person is
// not left staring at a spinner for the full request timeout.
const _CONNECT_FAIL = new Set([
  'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'ENOTFOUND',
  'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'EHOSTDOWN',
]);
function _netError(e) {
  if (e && (_CONNECT_FAIL.has(e.code) || e.code === 'SERVER_UNREACHABLE')) {
    const m = new Error(_serverPin
      ? "Can't reach your organization's server. Check that you're connected to its network or VPN."
      : "Can't reach the server. Check your network connection.");
    m.code = 'server_unreachable';
    return m;
  }
  return e;
}
/** Fail a request within `ms` if it cannot even connect (unreachable server). */
function _failFastIfUnreachable(req, ms = 8000) {
  req.on('socket', (socket) => {
    // A reused keep-alive socket is already connected (connecting === false).
    if (socket.connecting === false) return;
    const t = setTimeout(() => {
      if (socket.connecting) {
        req.destroy(Object.assign(new Error('server unreachable'), { code: 'SERVER_UNREACHABLE' }));
      }
    }, ms);
    const clear = () => clearTimeout(t);
    socket.once('connect', clear);
    socket.once('secureConnect', clear);
    socket.once('close', clear);
    socket.once('error', clear);
  });
}

// ── Module-level state ────────────────────────────────────────────────────────

// Auth0 id_token used as Bearer on every request.
let _authToken = null;

// Auth0 refresh_token used to silently obtain a new id_token on 401.
let _refreshToken = null;

// Optional callback invoked whenever a token refresh succeeds, so the caller
// (main.js) can persist the new id_token to the electron-store.
let _onTokenRefreshed = null;

// In-memory write queue for POST/PUT/DELETE that fail with a network error.
// Items are replayed when connectivity is restored (flushQueue).
const _writeQueue = [];

// ── Auth token management ─────────────────────────────────────────────────────

/**
 * Store the Auth0 id_token for use in subsequent API requests.
 * Pass null to clear (e.g. on logout).
 * @param {string|null} idToken
 */
function setAuthToken(idToken) {
  _authToken = idToken || null;
}

// A company's own app (ADR 0037) says which company it is on every request, so
// the server can refuse anyone who is not that company's member (companyGate).
let _companyId = null;
// What this app is, on every request (x-qm-app, x-qm-update): its version and
// platform, and how its update stands. A company's admins see it in their
// activity console (ADR 0037 addendum 2026-11-06, phase 3); the server reads
// nothing else from it. main.js sets the first two, ipc/updater.js the last.
let _clientApp = null;
let _clientUpdate = null;
function setClientInfo({ version, platform, update } = {}) {
  if (version !== undefined) {
    const v = /^\d+(?:\.\d+){1,3}$/.test(String(version || '')) ? String(version) : null;
    const p = /^[a-z0-9]{1,16}$/.test(String(platform || '')) ? String(platform) : '';
    _clientApp = v ? `${v}${p ? ` ${p}` : ''}` : null;
  }
  if (update !== undefined) {
    _clientUpdate = /^(none|checking|downloading|downloaded|failed)(?::\d+(?:\.\d+){1,3})?$/.test(String(update || '')) ? String(update) : null;
  }
}
function _clientHeaders(headers) {
  if (_clientApp) headers['x-qm-app'] = _clientApp;
  if (_clientUpdate) headers['x-qm-update'] = _clientUpdate;
  return headers;
}
/** Set by the desktop's brand.js in a company's app; null in QuickMind's. */
function setCompanyId(id) {
  _companyId = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id.toLowerCase() : null;
}

/**
 * Store the Auth0 refresh_token used to silently refresh an expired session.
 * Pass null to clear (e.g. on logout).
 * @param {string|null} token
 */
function setRefreshToken(token) {
  _refreshToken = token || null;
}

/**
 * Register a callback invoked after every successful token refresh.
 * Use this in main.js to persist the new id_token to the electron-store
 * so the next app launch starts with a valid token.
 * @param {function(string): void} cb
 */
function setOnTokenRefreshed(cb) {
  _onTokenRefreshed = typeof cb === 'function' ? cb : null;
}

/** The access token this client is currently sending — the freshest copy the
 *  process has, since `request` refreshes it in place. Anything that talks to
 *  the auth server directly (the two-step verification handlers) must start
 *  from this, not from what was stored at sign-in. */
function getAuthToken() {
  return _authToken;
}
function getRefreshToken() {
  return _refreshToken;
}

// ── Custom error class for expired sessions ───────────────────────────────────

class AuthExpiredError extends Error {
  constructor(message) {
    super(message || 'Authentication expired. Please log in again.');
    this.name = 'AuthExpiredError';
  }
}

// ── Low-level HTTP helper ─────────────────────────────────────────────────────

/**
 * Returns true when the error is a network/transport failure (not an HTTP 4xx/5xx).
 * Only network errors qualify for the offline write queue.
 * @param {Error} err
 */
function isNetworkError(err) {
  // HTTP errors from our own reject() path always carry the response's
  // statusCode. Matching on the message prefix ('API error ') was wrong: when
  // the server returns a JSON error body, _rawRequest replaces the message
  // with body.error (e.g. "Internal server error"), so 5xx responses were
  // misclassified as network failures and queued for replay.
  return !err.statusCode;
}

/**
 * Perform a single raw HTTP(S) request. Returns a Promise resolving to the
 * parsed JSON body. Rejects with an Error on HTTP ≥ 400 or network failure.
 *
 * @param {string}  method    HTTP verb (GET, POST, PUT, DELETE)
 * @param {string}  pathname  Path starting with /
 * @param {*}       [body]    Request body — will be JSON.stringify'd
 * @param {boolean} [skipAuth] When true, omits the Authorization header
 * @returns {Promise<object>}
 */
function _rawRequest(method, pathname, body, skipAuth, timeoutMs, asText = false) {
  const timeout = timeoutMs || 10000;
  return new Promise((resolve, reject) => {
    const parsed  = url.parse(API_BASE_URL);
    const isHttps = parsed.protocol === 'https:';
    const lib     = isHttps ? https : http;

    const defaultPort = isHttps ? 443 : 80;
    const port        = parsed.port ? Number(parsed.port) : defaultPort;

    const headers = {
      'Content-Type': 'application/json',
    };
    if (_authToken && !skipAuth) {
      headers['Authorization'] = `Bearer ${_authToken}`;
    }
    if (_companyId) headers['x-company-id'] = _companyId;
    _clientHeaders(headers);

    // No body for undefined OR null. JSON.stringify(null) is the text "null",
    // which the server's strict JSON parser rejects with a 400 — every
    // `request(method, path, null, …)` call failed that way ("Unexpected token
    // 'n', "null" is not valid JSON"): Disconnect in Settings → Connect, and
    // the local Claude connector's reads.
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = JSON.stringify(body);
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const options = {
      hostname: parsed.hostname,
      port,
      path:     (parsed.pathname || '').replace(/\/$/, '') + pathname,
      method,
      headers,
    };

    const req = _pinnedRequest(lib, options, (res) => {
      // Decoded as UTF-8 across chunks: a character split between two chunks
      // (a name like "Zoë" in a long answer) arrives whole.
      res.setEncoding('utf8');
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          let msg = `API error ${res.statusCode}`;
          try {
            const body = JSON.parse(raw);
            msg = body.error || body.message || msg;
          } catch { /* ignore parse errors */ }
          const err = new Error(msg);
          err.statusCode = res.statusCode;
          // The parsed body rides along: a 409 on a note carries the current
          // version, and the caller needs it to reconcile.
          try { err.body = JSON.parse(raw); } catch { err.body = null; }
          return reject(err);
        }
        // A file the server sends (a CSV): its text and how it is named.
        if (asText) {
          return resolve({ text: raw, contentType: String(res.headers['content-type'] || ''), disposition: String(res.headers['content-disposition'] || '') });
        }
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
    });

    req.on('error', (e) => reject(_netError(e)));
    _failFastIfUnreachable(req, Math.min(8000, timeout));

    req.setTimeout(timeout, () => {
      req.destroy(new Error('API request timed out'));
    });
    req.on('timeout', () => {
      req.destroy(new Error('API request timed out'));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

// ── Keeping the session alive ─────────────────────────────────────────────────
//
// An access token lives an hour (GOTRUE_JWT_EXP). Someone using the app must
// never meet that hour: no "Invalid or expired token", no signing out and back
// in. Three rules:
//
//  · RENEW AHEAD. Before a request goes out, the token's own `exp` is read, and
//    one with less than RENEW_AHEAD_MS left is renewed first. A Mac that slept
//    through the hour wakes holding a dead token; this is what saves the first
//    question asked after the lid opens.
//  · ONE RENEWAL AT A TIME, FOR THE WHOLE APP. GoTrue rotates the refresh token
//    on every use, and a spent one presented again outside its reuse window
//    revokes the whole session. Two renewals racing with the same token is how
//    a session dies, so every caller — request(), the command stream, the
//    Profile handlers in desktop/ipc/auth.js — shares the one in flight
//    (refreshSession).
//  · A 401 THAT STILL ARRIVES (a fast clock, a token revoked elsewhere) renews
//    and retries once, in request() and in the command stream alike. The
//    stream used to show the 401 as the answer — "Invalid or expired token" in
//    the strip, an hour into any session.
//
// Only the auth server REFUSING the refresh token ends the session. Offline, a
// timeout or a 5xx says nothing about it, and the next request renews again.
const RENEW_AHEAD_MS = 2 * 60 * 1000;
// After a refusal, the same refresh token is not offered again for this long:
// one refused session must not cost two renewals on every request. Bounded,
// because an older API answered 401 for an auth server it merely could not
// reach, and that must not strand a session that is in fact fine.
const REFUSED_RETRY_MS = 60 * 1000;
const SESSION_ENDED_MSG = 'Your QuickMind session has ended. Sign in again to keep going.';

let _renewal = null;   // the renewal in flight, shared by every caller
let _refused = null;   // { token, at }: the refresh token the auth server last refused

/** When a JWT stops being accepted (ms since the epoch), from its own `exp`;
 *  0 when it cannot be read. A scheduling hint only — the signature is the
 *  server's to check. */
function _tokenExpiresAt(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return 0;
    const exp = Number(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')).exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch { return 0; }
}

/**
 * Exchange the refresh token for a new pair. Never call directly: go through
 * refreshSession(), which makes concurrent callers share one exchange.
 * Throws AuthExpiredError only when the auth server refused the refresh token;
 * any other failure is rethrown as it is.
 */
async function _doRefresh() {
  const rt = _refreshToken;
  if (!rt) throw new AuthExpiredError(SESSION_ENDED_MSG);
  if (_refused && _refused.token === rt && Date.now() - _refused.at < REFUSED_RETRY_MS) {
    throw new AuthExpiredError(SESSION_ENDED_MSG);
  }
  let data;
  try {
    data = await _rawRequest('POST', '/api/auth/refresh', { refresh_token: rt }, true /* skipAuth */);
  } catch (err) {
    // 400/401: the auth server ANSWERED — this refresh token is spent, revoked
    // or unknown, and only signing in starts a new session.
    if (err.statusCode === 400 || err.statusCode === 401) {
      _refused = { token: rt, at: Date.now() };
      console.warn(`[apiClient] session renewal refused (${err.statusCode}): ${err.message}`);
      throw new AuthExpiredError(SESSION_ENDED_MSG);
    }
    console.warn(`[apiClient] session renewal failed, session kept: ${err.message}`);
    throw err;
  }
  const access = data.id_token || data.access_token;
  if (!access) throw new Error('Session renewal returned no token');
  // Signed out (or in as someone else) while this was in flight: that wins.
  if (_refreshToken !== rt) return data;
  setAuthToken(access);
  // GoTrue rotates the refresh token; the one we just used is spent.
  if (data.refresh_token) setRefreshToken(data.refresh_token);
  // Notify caller (main.js) so BOTH are persisted to the store
  if (_onTokenRefreshed) _onTokenRefreshed(access, data.refresh_token || null);
  console.log('[apiClient] session renewed');
  return data;
}

/** Renew the session — the app's ONE renewal: a caller arriving while one is
 *  in flight waits for that one instead of spending the refresh token again. */
function refreshSession() {
  if (!_renewal) _renewal = _doRefresh().finally(() => { _renewal = null; });
  return _renewal;
}

/** Before sending: renew a token that is about to run out (or has). A failure
 *  is not fatal here — the request still goes, and its 401 decides. */
async function _renewIfExpiring() {
  if (!_authToken || !_refreshToken) return;
  const exp = _tokenExpiresAt(_authToken);
  if (!exp || exp - Date.now() > RENEW_AHEAD_MS) return;
  try { await refreshSession(); } catch { /* the request's own 401 retry speaks */ }
}

/** After a 401 for a request sent with `sentWith`: renew — unless another
 *  caller already did while this one was in flight, and the token in hand is
 *  new (then only the retry is needed). */
async function _renewAfter401(sentWith) {
  if (_authToken && _authToken !== sentWith) return;
  await refreshSession();
}

/**
 * A token good for at least `minValidityMs` more, renewed through the shared
 * renewal when the one in hand is closer to its end than that. For code that
 * talks to the auth server directly (Profile → Security, desktop/ipc/auth.js)
 * and so never passes through request()'s retry.
 */
async function freshAccessToken(minValidityMs = RENEW_AHEAD_MS) {
  const exp = _tokenExpiresAt(_authToken);
  if (_authToken && exp && exp - Date.now() > minValidityMs) return _authToken;
  if (!_refreshToken) return _authToken;
  await refreshSession();
  return _authToken;
}

/**
 * High-level request wrapper with:
 *  - the session renewed ahead of expiry, and on a 401 (single retry)
 *  - Offline write queue for POST/PUT/DELETE network errors
 *
 * @param {string}  method
 * @param {string}  pathname
 * @param {*}       [body]
 * @returns {Promise<object>}
 */
async function request(method, pathname, body, { timeoutMs, noQueue = false, asText = false } = {}) {
  const isWriteMethod = method === 'POST' || method === 'PUT' || method === 'DELETE';
  // AI endpoints are time-sensitive compute calls, not data writes. Replaying a
  // stale conversation-matcher/summary/transcription call minutes later is pure
  // wasted LLM cost — the caller already received {} and moved on. Let them fail.
  //
  // `noQueue`: the caller has its own retry and NEEDS the failure. Note saves
  // are the case: a queued POST resolves `{}` here, the editor never learns the
  // id, and every later autosave queues another POST — reconnecting replayed N
  // copies of one note. The saver (desktop/src/shared/note-saver.js) retries
  // with the current text and a known id instead.
  const isQueueable = isWriteMethod && !noQueue && !pathname.startsWith('/api/ai/');

  await _renewIfExpiring();
  for (let attempt = 0; ; attempt++) {
    const sentWith = _authToken;
    try {
      return await _rawRequest(method, pathname, body, false, timeoutMs, asText);
    } catch (err) {
      // ── 401 mfa_required: the session is valid but skipped the second step ──
      // (two-step verification was turned on from another device, or this
      // session predates it). A refresh would only mint another aal1 token, so
      // do not try one; tell main, which opens the second-step screen.
      if (err.statusCode === 401 && err.body && err.body.code === 'mfa_required') {
        err.code = 'mfa_required';
        try { if (_onMfaRequired) _onMfaRequired(); } catch { /* a UI hook never breaks the request */ }
        throw err;
      }
      // ── 401: renew the session and retry once ─────────────────────────────
      if (err.statusCode === 401 && attempt === 0 && _refreshToken) {
        await _renewAfter401(sentWith);
        continue;
      }

      // ── Network error on a write: queue for later replay ─────────────────
      if (isQueueable && isNetworkError(err)) {
        console.error(`[apiClient] Network error on ${method} ${pathname}: ${err.message} — queued for retry`);
        _writeQueue.push({ method, pathname, body, timestamp: Date.now() });
        // Resolve with empty object so the desktop doesn't crash
        return {};
      }

      throw err;
    }
  }
}

// ── Two-step verification (ADR 0010) ──────────────────────────────────────────
// GoTrue does the factor (server/auth.js); this is the API's own half —
// recovery codes, and the signal that a session owes a second step.

let _onMfaRequired = null;
/** Called (at most once per event, from `request`) when the API answers
 *  401 mfa_required for the current token. */
function setOnMfaRequired(cb) { _onMfaRequired = cb; }

async function getMfaStatus() {
  return request('GET', '/api/mfa/status');
}

/** Mint a fresh set of recovery codes (aal2 session required). Plaintext, once. */
async function mintRecoveryCodes() {
  const data = await request('POST', '/api/mfa/recovery-codes', {}, { noQueue: true });
  return Array.isArray(data.codes) ? data.codes : [];
}

async function deleteRecoveryCodes() {
  await request('DELETE', '/api/mfa/recovery-codes', undefined, { noQueue: true });
}

/** Lost the phone: one recovery code turns two-step verification off for the
 *  account. The current (aal1) bearer must belong to that account. */
async function recoverMfa(code) {
  return request('POST', '/api/mfa/recover', { code }, { noQueue: true });
}

// ── The user's own AI key (ADR 0022) ─────────────────────────────────────────
// Writes are never queued for replay: a key saved minutes later, after the user
// moved on, is a surprise; and the key would sit in the queue in memory. The
// key goes to the server once and is never sent back: responses carry only
// its last four characters.

async function getAiKeys() {
  return request('GET', '/api/ai-keys');
}

// workspaceId: Anthropic only, for a key made outside any workspace.
async function saveAiKey(provider, apiKey, workspaceId) {
  const body = workspaceId ? { apiKey, workspaceId } : { apiKey };
  return request('PUT', `/api/ai-keys/${encodeURIComponent(provider)}`, body, { noQueue: true, timeoutMs: 20000 });
}

async function checkAiKey(provider) {
  return request('POST', `/api/ai-keys/${encodeURIComponent(provider)}/check`, {}, { noQueue: true, timeoutMs: 20000 });
}

async function setActiveAiKey(provider, acknowledgeTraining = false) {
  return request('POST', '/api/ai-keys/active', { provider, acknowledgeTraining: acknowledgeTraining === true }, { noQueue: true });
}

async function removeAiKey(provider) {
  return request('DELETE', `/api/ai-keys/${encodeURIComponent(provider)}`, undefined, { noQueue: true });
}

// ── Offline write queue ───────────────────────────────────────────────────────

/**
 * Replay all queued write operations in order.
 * Successfully replayed entries are removed; failed ones remain in the queue.
 */
async function flushQueue() {
  if (_writeQueue.length === 0) return;

  // A write queued while offline is replayed after the network returns, often
  // more than an hour later: renew first, or every replay 401s and is dropped.
  await _renewIfExpiring();
  // Work on a snapshot — new failures during flush go to the end of the array
  const snapshot = _writeQueue.splice(0, _writeQueue.length);
  for (const item of snapshot) {
    const sentWith = _authToken;
    try {
      try {
        await _rawRequest(item.method, item.pathname, item.body);
      } catch (err) {
        if (err.statusCode !== 401 || !_refreshToken) throw err;
        await _renewAfter401(sentWith);
        await _rawRequest(item.method, item.pathname, item.body);
      }
    } catch (err) {
      // Network error: put it back at the front so ordering is preserved. Not
      // a refused session: kept, it would replay under whoever signs in next.
      if (isNetworkError(err) && !(err instanceof AuthExpiredError)) {
        _writeQueue.unshift(item);
      }
      // HTTP errors (4xx/5xx) are silently dropped — the server rejected them
    }
  }
}

/**
 * Returns the number of write operations currently queued for replay.
 * @returns {number}
 */
function getQueueLength() {
  return _writeQueue.length;
}

// ── SSE streaming for AI commands ─────────────────────────────────────────────

/**
 * POST to /api/ai/command and yield parsed SSE events as an async generator.
 *
 * @param {object} payload  { command, screenContext, conversationHistory }
 * @param {string} [endpoint]
 * @param {object} [opts]
 * @param {() => void} [opts.onAlive] called for each keep-alive the server
 *        writes while it works (routes/ai.js sends ':hb' every 15 s): a
 *        surface that watches for silence hears that the answer is still
 *        coming during the stretches with nothing to show (a long file's next
 *        part, a model thinking, a slow lookup). Not an event: nothing is
 *        yielded for it, so no reader of the stream sees it.
 * @yields {object} Parsed event objects from the SSE stream
 */
async function* streamAICommand(payload, endpoint = '/api/ai/command', { onAlive } = {}) {
  const parsed  = url.parse(API_BASE_URL);
  const isHttps = parsed.protocol === 'https:';
  const lib     = isHttps ? https : http;

  // Serialize image buffer to base64 so it survives JSON transport
  let sc = payload.screenContext;
  let serializedPayload = payload;
  if (sc && typeof sc === 'object' && Buffer.isBuffer(sc.imageBuffer)) {
    // Text-preferred (app-wide policy): if clean text rode along with the
    // screenshot (macOS frontmost-app AX / browser page), send the text and drop
    // the image; otherwise send the image. Keeps payloads small and avoids
    // text+image vision latency.
    const _txt = (typeof sc.text === 'string' && sc.text.trim()) ? sc.text.trim() : null;
    // Visual-grid apps (Google Calendar, Sheets, Figma boards…): text extraction
    // reliably captures the page CHROME (dates, sidebars, toolbars) but misses
    // the content laid out in the grid — event blocks, cells, canvas objects.
    // Text-preferred then confidently reports an empty calendar while the event
    // sits on screen. For those pages ship the screenshot TOO — the vision model
    // reads the grid; the text still helps with dates/titles. Detected from the
    // extraction's leading chunk (the app/tab header rides at the top).
    const _visualGrid = _txt && /\b(calendar|sheets|spreadsheet|airtable|figma|miro|monday\.com|gantt)\b/i.test(_txt.slice(0, 300));
    serializedPayload = _txt && !_visualGrid
      ? { ...payload, screenContext: _txt }
      : _txt
        ? {
            ...payload,
            screenContext: _txt,
            screenCapture: { data: sc.imageBuffer.toString('base64'), mimeType: sc.mimeType },
          }
        : {
            ...payload,
            screenCapture: { data: sc.imageBuffer.toString('base64'), mimeType: sc.mimeType },
            screenContext: undefined,
          };
  }

  // Every AI request carries the machine's timezone: the server runs in UTC,
  // and without this the model answers "what time is it" with UTC. Read fresh
  // per request so travel (OS timezone change) is picked up immediately.
  try {
    serializedPayload = {
      ...serializedPayload,
      clientTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      clientTzOffset: new Date().getTimezoneOffset(),
    };
  } catch { /* Intl unavailable — server falls back to no time context */ }

  const body = JSON.stringify(serializedPayload);

  const options = {
    hostname: parsed.hostname,
    port:     parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
    path:     (parsed.pathname || '').replace(/\/$/, '') + endpoint,
    method:   'POST',
  };

  // Bridge the callback-based http.request to an async generator using a
  // micro-queue + single-waiter pattern.
  const eventQueue = [];
  let done    = false;
  let error   = null;
  let resolve = null;
  let attempt = 0;        // whose callbacks may still speak (see open)
  let renewed = false;    // one renewal-and-retry per stream, as in request()

  function enqueue(item) {
    eventQueue.push(item);
    if (resolve) { const r = resolve; resolve = null; r(); }
  }

  // One HTTP attempt with the token in hand now. A retried stream opens a
  // second; the first one's late callbacks are ignored, so nothing from it can
  // land in the second's answer.
  function open() {
    const mine = ++attempt;
    const live = () => mine === attempt;
    let sawData = false;     // any SSE byte back from the server (incl. its :hb)
    let reachTimer = null;
    const sentWith = _authToken;
    const headers = {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Accept':         'text/event-stream',
    };
    if (sentWith) headers['Authorization'] = `Bearer ${sentWith}`;
    if (_companyId) headers['x-company-id'] = _companyId;
    _clientHeaders(headers);

    const req = _pinnedRequest(lib, { ...options, headers }, (response) => {
      if (!live()) { response.resume(); return; }
      // Force UTF-8 text mode — avoids chunked transfer encoding parse errors
      // from the proxy in front of the API (the ALB) that can corrupt chunk
      // boundaries.
      response.setEncoding('utf8');
      // A refusal before the stream starts is plain JSON, not SSE: the user's
      // own AI key cannot be used (409 + code, ADR 0022), a plan cap, a 500.
      // It has no `data:` lines, so it used to end the stream with nothing at
      // all and the surface waited on an answer that never came. Hand it on as
      // the same `error` event a refusal inside the stream is, code included.
      if (response.statusCode >= 400) {
        let raw = '';
        response.on('data', (t) => { raw += t; });
        response.on('end', () => {
          if (!live()) return;
          let b = null;
          try { b = JSON.parse(raw); } catch { /* not JSON */ }
          const code = (b && b.code) || null;
          if (response.statusCode === 401 && code === 'mfa_required') {
            try { if (_onMfaRequired) _onMfaRequired(); } catch { /* a UI hook never breaks the stream */ }
          } else if (response.statusCode === 401 && !renewed && _refreshToken) {
            // The token ran out before the answer began. Nothing has been
            // shown, so renewing and asking again is invisible to the user.
            renewed = true;
            enqueue({ type: 'renew', sentWith });
            return;
          }
          const msg = (b && (b.error || b.message)) || `Request failed (${response.statusCode})`;
          enqueue({ type: 'event', data: { type: 'error', error: msg, message: msg, code, status: response.statusCode } });
          done = true; enqueue({ type: 'done' });
        });
        return;
      }
      let buffer = '';
      response.on('data', (text) => {
        if (!live()) return;
        if (!sawData) { sawData = true; if (reachTimer) { clearTimeout(reachTimer); reachTimer = null; } }
        buffer += text;
        const lines = buffer.split('\n');
        buffer = lines.pop(); // keep incomplete line
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            try {
              const evt = JSON.parse(line.slice(6));
              enqueue({ type: 'event', data: evt });
            } catch { /* malformed SSE line — skip */ }
          } else if (line.startsWith(':') && typeof onAlive === 'function') {
            // An SSE comment: the server's keep-alive (':hb'). The answer is
            // still coming; say so to a caller watching for silence.
            try { onAlive(); } catch { /* a caller's hook never breaks the stream */ }
          }
        }
      });
      response.on('end',   () => { if (live()) { done = true; enqueue({ type: 'done' }); } });
      response.on('error', (e) => { if (live()) { error = e; enqueue({ type: 'done' }); } });
    });

    req.on('error', (e) => { if (live()) { if (reachTimer) clearTimeout(reachTimer); error = _netError(e); done = true; enqueue({ type: 'done' }); } });
    _failFastIfUnreachable(req);
    // If NO SSE data comes back within 20s — not one token, not even the
    // server's 15s :hb — the server is unreachable (off the network/VPN), a
    // pooled socket is dead, or something at that address answered but is not
    // our server. A reachable server always sends data within 15s, so this
    // never trips a working stream. The error is injected DIRECTLY into the
    // queue, not raised through req.destroy — whose 'error' event does not fire
    // reliably while the socket is still trying to connect, which is why an
    // unreachable server used to hang to the 60s timeout and say "AI stream
    // timed out" instead of this.
    reachTimer = setTimeout(() => {
      if (!live() || done || sawData) return;
      console.warn(`[apiClient] no data from ${_serverPin ? _serverPin.host : API_BASE_URL} in 20s — treating as unreachable`);
      error = Object.assign(new Error("Can't reach your organization's server. Check that you're connected to its network or VPN."), { code: 'server_unreachable' });
      done = true;
      try { req.destroy(); } catch { /* best effort */ }
      enqueue({ type: 'done' });
    }, 20000);
    // The last word: a stream that got nothing back at all in 60s never reached
    // the server — say so, not "timed out". (req.destroy(err) is known to reach
    // the screen: it is how "AI stream timed out" was always shown.)
    req.setTimeout(60000, () => req.destroy(sawData
      ? new Error('AI stream timed out')
      : Object.assign(new Error('server unreachable'), { code: 'SERVER_UNREACHABLE' })));
    req.write(body);
    req.end();
    return req;
  }

  // An hour into a session the token has run out: renew it BEFORE asking, so
  // the question goes out once (see "Keeping the session alive").
  await _renewIfExpiring();

  // Yield the req as the very first event so each caller gets its own reference.
  // Using a shared static property (_activeReq) caused cross-stream contamination
  // when strip and overlay chat ran concurrently — the second call overwrote the
  // first's req, meaning cancel would destroy the wrong stream. A retry after a
  // renewal yields its new req the same way; every caller keeps the latest.
  yield { type: 'stream_req', req: open() };

  // Drain the queue as an async generator
  let chunksYielded = 0;
  let sawTerminal   = false; // server sent its logical 'done' (or 'error') event
  while (true) {
    while (eventQueue.length > 0) {
      const item = eventQueue.shift();
      if (item.type === 'renew') {
        try {
          await _renewAfter401(item.sentWith);
        } catch (e) {
          // The auth server refused the session: say so plainly, with a code a
          // surface can act on. Anything else (offline, a 5xx) is not the end
          // of the session, and the message must not claim it is.
          const ended = e instanceof AuthExpiredError;
          const msg = ended ? SESSION_ENDED_MSG : `Couldn't reach QuickMind to renew your sign-in. Check your connection and try again. (${e.message})`;
          yield { type: 'error', error: msg, message: msg, code: ended ? 'auth_expired' : null, status: 401 };
          return;
        }
        done = false; error = null;
        yield { type: 'stream_req', req: open() };
        continue;
      }
      if (item.type === 'done') {
        // Transport ended. If nothing was yielded at all, surface the hard error.
        if (error && chunksYielded === 0) throw error;
        // If we showed partial content but never received the server's terminal
        // event, the connection dropped mid-response — emit an interruption so the
        // caller can reconnect and continue instead of finalizing a truncated reply.
        if (!sawTerminal && chunksYielded > 0) yield { type: 'interrupted' };
        return;
      }
      chunksYielded++;
      if (item.data && (item.data.type === 'done' || item.data.type === 'error')) sawTerminal = true;
      yield item.data;
    }
    if (done) {
      if (error && chunksYielded === 0) throw error;
      if (!sawTerminal && chunksYielded > 0) yield { type: 'interrupted' };
      return;
    }
    await new Promise((r) => { resolve = r; });
  }
}

/**
 * Lightweight reachability probe against the server's /health endpoint. Used to
 * detect when the network/server is back after a mid-stream drop. Resolves true
 * on any HTTP response (server reachable), false on connection error/timeout.
 */
function checkHealth(timeoutMs = 4000) {
  return new Promise((resolve) => {
    try {
      const parsed  = url.parse(API_BASE_URL);
      const isHttps = parsed.protocol === 'https:';
      const lib     = isHttps ? https : http;
      const req = _pinnedRequest(lib, {
        hostname: parsed.hostname,
        port:     parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
        path:     (parsed.pathname || '').replace(/\/$/, '') + '/health',
        method:   'GET',
        timeout:  timeoutMs,
      }, (res) => { res.resume(); resolve(true); }); // any response = reachable
      req.on('error',   () => resolve(false));
      req.on('timeout', () => { try { req.destroy(); } catch {} resolve(false); });
      req.end();
    } catch { resolve(false); }
  });
}

/**
 * Transcribe an audio buffer via the server's /api/ai/transcribe endpoint.
 * The audio is base64-encoded before sending so it travels as plain JSON.
 *
 * @param {Buffer} audioBuffer
 * @param {string} [mimeType='audio/webm']
 * @returns {Promise<string>} transcript text
 */
async function transcribeAudioViaAPI(audioBuffer, mimeType, opts) {
  const body = {
    mimeType:        mimeType || 'audio/webm',
    clean:           opts?.clean || false,
    appContext:       opts?.appContext || '',
    whisperPrompt:   opts?.whisperPrompt || '',
    dictionaryWords: opts?.dictionaryWords || [],
    fieldContext:    opts?.fieldContext || '',
    recentDictation: opts?.recentDictation || [],
  };
  // If rawText is provided, skip Whisper transcription — only run cleanup LLM
  if (opts?.rawText) {
    body.rawText = opts.rawText;
  } else if (audioBuffer) {
    body.audio = audioBuffer.toString('base64');
  }
  // How long this app waits for the cleanup (a long dictation's takes longer,
  // lib/dictationWait.js): the server answers with the uncleaned text before
  // it runs out (server/dictationRoom.js), and keeps the connection alive with
  // spaces meanwhile, so the socket's own idle limit can stay as it is.
  const waitMs = Number(opts?.cleanupWaitMs);
  if (Number.isFinite(waitMs) && waitMs > 0) body.cleanupWaitMs = waitMs;
  const data = await request('POST', '/api/ai/transcribe', body,
    Number.isFinite(waitMs) && waitMs > 0 ? { timeoutMs: waitMs + 5000 } : {});
  return { text: data.text || '', rawText: data.rawText || data.text || '' };
}

/**
 * Synthesize speech (text-to-speech) for an AI response via /api/ai/tts.
 * Returns { audioBase64, mime } — the renderer turns it into a playable blob.
 */
async function synthesizeSpeechViaAPI(text) {
  const data = await request('POST', '/api/ai/tts', { text: String(text || '') }, { timeoutMs: 30000 });
  return { audioBase64: data.audio || '', mime: data.mime || 'audio/mpeg' };
}

// ── Deepgram ephemeral tokens ───────────────────────────────────────────────────

// Cache the minted key until shortly before it expires so we don't hit the
// server on every (frequently pre-warmed) WebSocket connection.
let _deepgramToken = null;        // { key, expiresAt }
let _deepgramTokenPromise = null; // in-flight fetch, to dedupe concurrent calls
const DEEPGRAM_TOKEN_SKEW_MS = 30_000; // refresh 30s before expiry

/**
 * Fetch a short-lived Deepgram key from the server, cached until near expiry.
 * Returns null if the server has no token endpoint configured or the call fails,
 * so callers can degrade gracefully (e.g. batch fallback).
 * @returns {Promise<string|null>}
 */
async function getDeepgramToken() {
  const now = Date.now();
  if (_deepgramToken && _deepgramToken.expiresAt - DEEPGRAM_TOKEN_SKEW_MS > now) {
    return _deepgramToken.key;
  }
  if (_deepgramTokenPromise) return _deepgramTokenPromise;

  _deepgramTokenPromise = (async () => {
    try {
      const data = await request('GET', '/api/deepgram/token');
      if (data && data.key) {
        _deepgramToken = { key: data.key, expiresAt: data.expiresAt || (Date.now() + 300_000) };
        return _deepgramToken.key;
      }
      return null;
    } catch (err) {
      console.warn('[apiClient] Deepgram token fetch failed:', err.message);
      return null;
    } finally {
      _deepgramTokenPromise = null;
    }
  })();

  return _deepgramTokenPromise;
}

/**
 * Tell the server a dictation recording just started, so it can warm the cleanup
 * prompt's cache while the user is still speaking rather than on the request
 * that arrives when they stop.
 *
 * Pure hint: fire-and-forget, never awaited on the recording path, and a failure
 * is silent — the cleanup works exactly as before, just without the warm cache.
 * The server throttles, so calling this on every recording is fine.
 */
function warmDictation() {
  request('POST', '/api/ai/dictation-warm', {}).catch(() => {});
}

// ── Auth / migrations ─────────────────────────────────────────────────────────

/**
 * Upsert the authenticated user on the server and run server-side migrations.
 * Matches old signature: upsertUser(sub, email, name) → userId string.
 * Returns the database userId (UUID) assigned to this user.
 *
 * @param {string} sub
 * @param {string} email
 * @param {string} name
 * @returns {Promise<string>} userId
 */
async function upsertUser(sub, email, name) {
  const data = await request('POST', '/api/auth/sync', { sub, email, name });
  return data.userId;
}

/**
 * No-op: migrations now run server-side inside /api/auth/sync.
 * Kept so main.js import is unchanged when used via apiClient.
 */
async function runMigrations() {
  // Server runs migrations on startup and on /api/auth/sync.
  // Nothing for the desktop to do.
}

/**
 * Fetch the internal DB userId for the authenticated user.
 * Falls back to upsertUser when the sub is known.
 * Kept for API compatibility.
 *
 * @param {string} auth0Sub
 * @returns {Promise<string|null>}
 */
async function getUserId(auth0Sub) {
  try {
    const userId = await upsertUser(auth0Sub, null, null);
    return userId || null;
  } catch {
    return null;
  }
}

// ── Conversations ─────────────────────────────────────────────────────────────

/**
 * Fetch all conversations for the authenticated user.
 * The userId param is ignored server-side (identity comes from JWT).
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @returns {Promise<Array>}
 */
async function fetchConversations(_userId) {
  return request('GET', '/api/conversations');
}

/**
 * Upsert a single conversation for the authenticated user.
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @param {object} conv
 * @returns {Promise<void>}
 */
async function saveConversation(_userId, conv) {
  await request('POST', '/api/conversations', conv);
}

/**
 * Delete a conversation by ID.
 *
 * @param {string} convId
 * @returns {Promise<void>}
 */
async function deleteConversation(convId) {
  await request('DELETE', `/api/conversations/${encodeURIComponent(convId)}`);
}

/**
 * Delete all conversations for the authenticated user.
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @returns {Promise<void>}
 */
async function clearConversations(_userId) {
  await request('DELETE', '/api/conversations');
}

/**
 * Bulk upsert an array of local conversations to the cloud.
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @param {Array}  convs
 * @returns {Promise<void>}
 */
async function syncLocalToCloud(_userId, convs) {
  await request('POST', '/api/conversations/bulk', { conversations: convs });
}

// ── Settings ──────────────────────────────────────────────────────────────────

/**
 * Persist user settings to the cloud.
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @param {object} settings
 * @returns {Promise<void>}
 */
async function saveUserSettings(_userId, settings) {
  await request('PUT', '/api/settings', settings);
}

/**
 * Merge user data (stats, favs, micDevice) into the cloud settings blob
 * without overwriting app settings keys.
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @param {object} patch    Keys: _stats, _favs, _micDevice
 * @returns {Promise<void>}
 */
async function mergeUserSettings(_userId, patch) {
  await request('PATCH', '/api/settings', patch);
}

/**
 * Load user settings from the cloud.
 *
 * @param {string} _userId  (ignored — kept for signature compatibility)
 * @returns {Promise<object>}
 */
async function loadUserSettings(_userId) {
  const data = await request('GET', '/api/settings');
  // Server returns the settings object directly or wrapped in { settings: {} }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data.settings !== undefined ? data.settings : data;
  }
  return {};
}

// ── Active conversation (server-backed) ───────────────────────────────────────

/**
 * Get the current active conversation (id + messages) for this user.
 * @returns {Promise<{ conversationId: string|null, messages: Array }>}
 */
async function getActiveConversation() {
  const data = await request('GET', '/api/conversations/active');
  return { conversationId: data.conversationId || null, messages: data.messages || [] };
}

/**
 * Create a new conversation and set it as active for this user.
 * @returns {Promise<string>} new conversationId
 */
async function startNewConversation() {
  const data = await request('POST', '/api/conversations/active');
  return data.conversationId;
}

/**
 * Set an existing conversation as the active one for this user.
 * @param {string} conversationId
 */
async function setActiveConversation(conversationId) {
  await request('PUT', '/api/conversations/active', { conversationId });
}

/**
 * Clear the active conversation for this user (next interaction starts fresh).
 */
async function clearActiveConversation() {
  await request('DELETE', '/api/conversations/active');
}

// ── Tickets ───────────────────────────────────────────────────────────────────

/**
 * Submit a new support ticket.
 * @param {string} issueType
 * @param {string} description
 * @returns {Promise<object>} ticket
 */
async function submitTicket(issueType, description) {
  const data = await request('POST', '/api/tickets', { issue_type: issueType, description });
  return data.ticket;
}

/**
 * Fetch all support tickets for the authenticated user.
 * @returns {Promise<Array>}
 */
async function getTickets() {
  const data = await request('GET', '/api/tickets');
  return data.tickets || [];
}

/**
 * Fetch the authenticated user's subscription: plan, price, and real per-period
 * usage for every metered surface + resource cap. Powers the Subscription screen
 * and the renderer's Free-tier gates (model lock, create limits).
 * @returns {Promise<object|null>}
 */
/** QuickMind in other AI apps (ADR 0014): one read for the loopback bridge
 *  (desktop/lib/aiAppsBridge.js). GET-only on purpose — nothing that reaches
 *  here can write, and a GET is never queued for replay. */
async function aiAppsGet(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/api/ai-apps/')) throw new Error('aiAppsGet: bad path');
  return request('GET', pathname, undefined, { timeoutMs: 25000 });
}

/** The hosted Claude connector (ADR 0015): the connections a user approved
 *  on claude.ai, and the address to paste there. */
async function listConnectorGrants() {
  return request('GET', '/api/connector/grants');
}

/** Save a QuickMind-generated file to the user's Google Drive — { filename,
 *  mime, base64 } or { spec }. Resolves { ok, link } or { error, code }. */
async function saveFileToDrive(payload) {
  try {
    return await request('POST', '/api/integrations/google/drive/save', payload, { noQueue: true, timeoutMs: 45000 });
  } catch (e) {
    return { ok: false, error: e && e.message, code: e && (e.code || (e.body && e.body.code)) };
  }
}

async function revokeConnectorGrant(id) {
  return request('DELETE', `/api/connector/grants/${encodeURIComponent(id)}`, undefined, { noQueue: true });
}

async function getSubscription() {
  const data = await request('GET', '/api/subscription');
  return data.subscription || null;
}

/**
 * Per-ACCOUNT onboarding status. Returns { onboarded, onboardedAt }. A brand-new
 * account is onboarded:false (must run the tour once); any account that finished
 * it before is true (skip straight to the app, on any machine).
 */
async function getOnboardingStatus() {
  return await request('GET', '/api/auth/onboarding');
}

/** Save the About you answers from onboarding, or a skip (server/aboutYou.js). */
async function saveAboutYou(answers) {
  return await request('POST', '/api/auth/onboarding/about', answers || {});
}

/** Mark this account as having completed onboarding (idempotent — first time wins). */
async function markOnboardingComplete() {
  return await request('POST', '/api/auth/onboarding/complete');
}

/** Start a Stripe Checkout for a paid plan ('pro'|'max'). Returns the hosted URL. */
async function createCheckout(plan) {
  const data = await request('POST', '/api/billing/checkout', { plan });
  return data.url || null;
}

/** Start a one-off Stripe Checkout for a credit pack ('small'|'medium'|'large'). Returns the hosted URL. */
async function createTopupCheckout(pack) {
  const data = await request('POST', '/api/billing/topup', { pack });
  return data.url || null;
}

/**
 * The Billing page's facts from Stripe: card, price, next charge, receipt email
 * (server/billingState.js billingDetailsFrom). { ok:false } when Stripe cannot
 * be read; { billed:false } with no subscription.
 */
async function getBillingDetails() {
  return request('GET', '/api/billing/details');
}

/**
 * Open the Stripe Customer Portal (manage/cancel/invoices), or with flow
 * 'card' straight on its card form. Returns the URL. Never queued: a portal
 * link minted after the moment it was asked for opens nothing.
 */
async function createBillingPortal(flow = null) {
  const data = await request('POST', '/api/billing/portal', flow === 'card' ? { flow } : {}, { noQueue: true });
  return data.url || null;
}

/**
 * Change plan ('free'|'byo'|'pro'|'max'); the server picks the way
 * (server/planChange.js) and answers { way, url } for a Stripe page, or
 * { way, plan } / { way, endsAt }. `now` is the user's agreement to a change
 * that applies at once (a 409 confirm_now asks for it). Never queued: a plan
 * change replayed later is not the one the user made.
 */
async function changePlan(plan, { now = false } = {}) {
  return request('POST', '/api/billing/change', { plan, now: now === true }, { noQueue: true });
}

// ── Memory API ────────────────────────────────────────────────────────────────

async function getMemories() {
  const data = await request('GET', '/api/memory');
  return data.memories || [];
}

async function deleteMemoryEntry(memoryId) {
  await request('DELETE', `/api/memory/${encodeURIComponent(memoryId)}`);
}

// A memory corrected by hand (ADR 0028). Never queued: the Memory page has to
// know whether the new text was saved.
async function updateMemoryEntry(memoryId, content) {
  return request('PATCH', `/api/memory/${encodeURIComponent(memoryId)}`, { content }, { noQueue: true });
}

async function clearMemories() {
  await request('DELETE', '/api/memory');
}

async function getMemoryGraph() {
  return request('GET', '/api/memory/graph');
}

// ── Bulk clear APIs (for wipe-all-data) ──────────────────────────────────────
async function clearSnippets()   { await request('DELETE', '/api/snippets'); }
async function clearDictionary() { await request('DELETE', '/api/dictionary'); }
async function clearNotes()      { await request('DELETE', '/api/notes'); }
async function clearMeetings()   { await request('DELETE', '/api/meetings'); }
async function clearReminders()  { await request('DELETE', '/api/reminders'); }

// ── Reminders API ────────────────────────────────────────────────────────────

async function getReminders() {
  const data = await request('GET', '/api/reminders');
  return data.reminders || [];
}

async function createReminder(title, body, remindAt, conversationId) {
  const data = await request('POST', '/api/reminders', { title, body, remind_at: remindAt, conversation_id: conversationId || null });
  return data.reminder || null;
}

async function getDueReminders() {
  const data = await request('GET', '/api/reminders/due');
  return data.reminders || [];
}

async function dismissReminder(id) {
  await request('PATCH', `/api/reminders/${encodeURIComponent(id)}/dismiss`);
}

async function fireReminder(id) {
  await request('PATCH', `/api/reminders/${encodeURIComponent(id)}/fire`);
}

// Seen in the bell, which is not archived (dismissReminder): the bell keeps it.
async function markReminderRead(id) {
  await request('PATCH', `/api/reminders/${encodeURIComponent(id)}/read`);
}

// The bell's "Mark all as read" and "Archive all": what has gone off, never
// a reminder still to come. Not queued for replay: "Archive all" replayed an
// hour later would archive reminders that went off after it was pressed.
async function markAllRemindersRead() {
  const data = await request('POST', '/api/reminders/read-all', {}, { noQueue: true });
  return Number(data && data.updated) || 0;
}

async function archiveAllReminders() {
  const data = await request('POST', '/api/reminders/archive-all', {}, { noQueue: true });
  return Number(data && data.updated) || 0;
}

async function deleteReminder(id) {
  await request('DELETE', `/api/reminders/${encodeURIComponent(id)}`);
}

// ── Scheduled tasks API (ADR 0023) ───────────────────────────────────────────
// Writes are never queued for replay (noQueue): a "Run now" replayed minutes
// later is an AI run nobody is waiting for, and a stop or pause the user
// clicked must say so when it fails.

/** `includeStopped`: stopped tasks too, which a stopped task's chat needs. */
async function getTasks({ includeStopped = false } = {}) {
  const data = await request('GET', `/api/tasks${includeStopped ? '?include=stopped' : ''}`);
  return { tasks: data.tasks || [], limit: Number(data.limit) || 0 };
}

/** Make a task from the New task form: { prompt, title?, cadence, time, weekday?, timezone }. */
async function createTask(payload) {
  const data = await request('POST', '/api/tasks', payload, { noQueue: true });
  return data.task || null;
}

/** One task and its updates, newest first: { task, runs }. */
async function getTask(id) {
  return request('GET', `/api/tasks/${encodeURIComponent(id)}`);
}

async function updateTask(id, patch) {
  const data = await request('PATCH', `/api/tasks/${encodeURIComponent(id)}`, patch, { noQueue: true });
  return data.task || null;
}

async function stopTask(id) {
  await request('DELETE', `/api/tasks/${encodeURIComponent(id)}`, undefined, { noQueue: true });
}

/** Runs it now and waits for the update (a web search: up to a minute). */
async function runTaskNow(id) {
  return request('POST', `/api/tasks/${encodeURIComponent(id)}/run`, {}, { noQueue: true, timeoutMs: 120000 });
}

async function markTaskSeen(id) {
  await request('POST', `/api/tasks/${encodeURIComponent(id)}/seen`, {}, { noQueue: true });
}

/** Updates that landed and no app has shown yet, oldest first. */
async function getPendingTaskRuns() {
  const data = await request('GET', '/api/tasks/runs/pending');
  return data.runs || [];
}

async function markTaskRunDelivered(runId) {
  await request('POST', `/api/tasks/runs/${encodeURIComponent(runId)}/delivered`, {}, { noQueue: true });
}

// ── Menu bar menu (desktop lib/trayController.js) ───────────────────────────

/** The next meetings from Google Calendar: { connected, reconnect?, meetings }. */
async function getUpcomingMeetings() {
  return request('GET', '/api/integrations/google/upcoming');
}

/** The latest meeting notes' titles and times, without the notes. */
async function getRecentMeetingTitles(limit = 5) {
  const data = await request('GET', `/api/meetings?brief=1&limit=${Math.max(1, Math.min(20, parseInt(limit, 10) || 5))}`);
  return data.meetings || [];
}

/** How many meetings the account has (the sidebar's count), or null if the server did not say. */
async function getMeetingCount() {
  const data = await request('GET', '/api/meetings?brief=1&limit=1');
  return data && typeof data.total === 'number' ? data.total : null;
}

// ── Snippets API ──────────────────────────────────────────────────────────────

async function getSnippets() {
  const data = await request('GET', '/api/snippets');
  return data.snippets || [];
}

async function addSnippet(trigger, expansion) {
  const data = await request('POST', '/api/snippets', { trigger, expansion });
  return data.snippet || null;
}

async function deleteSnippet(id) {
  await request('DELETE', `/api/snippets/${encodeURIComponent(id)}`);
}

// ── QuickDot Prompts API ──────────────────────────────────────────────────────

async function getQuickDotPromptsAPI() {
  const data = await request('GET', '/api/quickdot');
  return data.prompts || [];
}

// The list after the write, or null when the write was queued offline:
// request() resolves a queued write with {}, and `data.prompts || []` used to
// turn that into an empty list, which the caller saved over the cache, so
// every prompt vanished until the next sync.
async function saveQuickDotPromptAPI(prompt) {
  const data = await request('POST', '/api/quickdot', prompt);
  return Array.isArray(data && data.prompts) ? data.prompts : null;
}

async function deleteQuickDotPromptAPI(id) {
  const data = await request('DELETE', `/api/quickdot/${encodeURIComponent(id)}`);
  return Array.isArray(data && data.prompts) ? data.prompts : null;
}

async function resetQuickDotPromptsAPI() {
  const data = await request('POST', '/api/quickdot/reset');
  return data.prompts || [];
}

// ── Notes API ─────────────────────────────────────────────────────────────────

async function getNotes() {
  const data = await request('GET', '/api/notes');
  return data.notes || [];
}

async function createNote(title, body) {
  const data = await request('POST', '/api/notes', { title, body }, { noQueue: true });
  return data.note || null;
}

/**
 * @param {string|null} [baseUpdatedAt]  the updated_at the editor loaded; when
 *   given, the server refuses with 409 (and the current note in the body) if the
 *   note changed since. Omit to overwrite unconditionally (undo cards).
 */
async function updateNote(id, title, body, baseUpdatedAt = null) {
  const payload = { title, body };
  if (baseUpdatedAt) payload.base_updated_at = baseUpdatedAt;
  const data = await request('PUT', `/api/notes/${encodeURIComponent(id)}`, payload, { noQueue: true });
  return data.note || null;
}

async function deleteNote(id) {
  await request('DELETE', `/api/notes/${encodeURIComponent(id)}`);
}

// ── Dictionary API ────────────────────────────────────────────────────────────

async function getDictionary() {
  const data = await request('GET', '/api/dictionary');
  return data.words || [];
}

async function addDictionaryWord(word, soundsLike) {
  const data = await request('POST', '/api/dictionary', soundsLike ? { word, soundsLike } : { word });
  return data.entry || null;
}

// Returns the route's body so the caller can tell a real delete from a no-op:
// `deleted` is the row count, and it is absent when the write was queued
// offline (request() resolves with {} on a network error) — which is exactly
// the case the desktop must NOT read as confirmation.
async function deleteDictionaryWord(id) {
  return request('DELETE', `/api/dictionary/${encodeURIComponent(id)}`);
}

async function extractMemoriesFromImport(conversations) {
  return request('POST', '/api/memory/extract-from-import', { conversations });
}

/**
 * Non-streaming chat completion routed through the server.
 * Used by desktop internals (e.g. conversation matcher) so no API keys
 * are needed on the desktop machine.
 */
async function chatViaAPI(systemPrompt, messages, image) {
  const body = { systemPrompt, messages };
  if (image) body.image = image;
  // 30s, not the 10s default: this is an LLM completion, and when the upstream
  // provider is overloaded the server retries with up to ~7s of backoff before
  // answering. Callers that need to stay snappy already race this with their
  // own short timeout (see conversationMatcher's 400ms race).
  const data = await request('POST', '/api/ai/chat', body, { timeoutMs: 30000 });
  return data.text || '';
}

async function getIntegrations() {
  const data = await request('GET', '/api/integrations');
  return data.integrations || [];
}

async function getIntegrationAuthUrl(provider) {
  const data = await request('GET', `/api/integrations/auth-url/${provider}`);
  return data.url || null;
}

async function disconnectIntegration(provider) {
  return request('DELETE', `/api/integrations/${provider}`);
}

async function executeIntegrationAction(provider, action, payload) {
  return request('POST', `/api/integrations/actions/${provider}/${action}`, payload);
}

/**
 * One look of QuickMind Assistant's looking and clicking (ADR 0025): a
 * screenshot of the window it is working in, back the next actions. Never
 * queued: a step replayed after a reconnect would act on a screen that has
 * long since moved on.
 */
async function agentStep(body) {
  return request('POST', '/api/agent/step', body, { timeoutMs: 45000, noQueue: true });
}

// ── MCP servers (ADR 0011) ────────────────────────────────────────────────────

async function listMcpServers() {
  const data = await request('GET', '/api/mcp/servers');
  return data.servers || [];
}

async function addMcpServer(name, serverUrl, redirectUri) {
  return request('POST', '/api/mcp/servers', { name, server_url: serverUrl, redirect_uri: redirectUri });
}

async function completeMcpServerOAuth(serverId, state, code) {
  return request('POST', `/api/mcp/servers/${serverId}/complete`, { state, code });
}

async function removeMcpServer(serverId) {
  return request('DELETE', `/api/mcp/servers/${serverId}`);
}

async function refreshMcpServerTools(serverId) {
  return request('POST', `/api/mcp/servers/${serverId}/tools/refresh`);
}

async function executeMcpToolCall(serverId, toolName, args) {
  return request('POST', `/api/mcp/servers/${serverId}/tools/call`, { toolName, arguments: args });
}

/**
 * Fetch a complete Gmail thread by ID, with all message bodies decoded.
 * Returns { subject, messageCount, messages: [{from,to,date,subject,body}] }.
 * Requires the user to have Google connected as an integration.
 */
async function fetchGmailThread(threadId) {
  return request('GET', `/api/integrations/gmail/thread/${threadId}`);
}

async function fetchGmailThreadBySubject(subject) {
  return request('GET', `/api/integrations/gmail/thread-by-subject?subject=${encodeURIComponent(subject)}`);
}

/** The email address of the CONNECTED Google account (server-cached after one
 *  Gmail profile call). Used to detect "the Gmail tab on screen belongs to a
 *  different account" and skip doomed thread fetches. */
async function fetchGoogleAccountEmail() {
  return request('GET', '/api/integrations/google/account');
}

// ── Dictation pair logging (for local fast-path results) ──────────────────────
async function logDictationPairViaAPI(data) {
  return request('POST', '/api/ai/log-dictation', data);
}

// ── Meeting capture ───────────────────────────────────────────────────────────
async function summarizeMeeting(data) {
  return request('POST', '/api/meetings/summarize', data, { timeoutMs: 120000 });
}
// Live (incremental) notes while a meeting records. { notes, transcriptDelta } →
// { notes }. Short timeout — it runs on a ~30s cadence, so a slow tick is skipped.
async function liveNotes(data) {
  return request('POST', '/api/meetings/live-notes', data, { timeoutMs: 25000 });
}
async function getMeetings() {
  return request('GET', '/api/meetings');
}
// Regenerate notes for a meeting whose summary came back empty (LLM/billing
// outage at stop time). Idempotent server-side.
async function resummarizeMeeting(id) {
  return request('POST', `/api/meetings/${id}/resummarize`, undefined, { timeoutMs: 120000 });
}

// ── Daily brief ───────────────────────────────────────────────────────────────
// dateStr = the LOCAL day the brief covers; tzOffset = Date.getTimezoneOffset()
async function getDailyBrief(dateStr, tzOffset) {
  return request('GET', `/api/daily-brief?date=${encodeURIComponent(dateStr)}&tzOffset=${tzOffset | 0}`, undefined, { timeoutMs: 30000 });
}
async function getMeeting(id) {
  return request('GET', `/api/meetings/${id}`);
}
async function deleteMeeting(id) {
  return request('DELETE', `/api/meetings/${id}`);
}
async function keepMeetingMemories(id) {
  return request('POST', `/api/meetings/${id}/keep`, undefined, { timeoutMs: 120000 });
}
async function updateMeetingSpeakers(id, speakerNames) {
  return request('PATCH', `/api/meetings/${id}/speakers`, { speakerNames });
}
/** Fix who said a line, or every line by that speaker: changes = [{ index, speaker, all? }]. */
async function fixMeetingSegments(id, changes) {
  return request('PATCH', `/api/meetings/${id}/segments`, { changes });
}

// ── Avatar ────────────────────────────────────────────────────────────────────

async function uploadAvatar(avatarUrl) {
  return request('PUT', '/api/auth/avatar', { avatar_url: avatarUrl });
}

async function fetchAvatar() {
  return request('GET', '/api/auth/avatar');
}

// QuickDot streaming — same SSE machinery as streamAICommand, but the lean
// /api/ai/quickdot endpoint (no context pipeline, fast model).
function streamQuickDot(payload) {
  return streamAICommand(payload, '/api/ai/quickdot');
}

// ── Exports ───────────────────────────────────────────────────────────────────

// ── A company's own app (ADR 0037) ───────────────────────────────────────────
// Sign-in by an emailed code happens before there is a session, so those two
// calls go without one. The rest are a signed-in member's (or admin's).

function enterpriseSignInStart(companyId, email) {
  return _rawRequest('POST', '/api/enterprise/sign-in/start', { companyId, email }, true, 20000);
}
function enterpriseSignInVerify(companyId, email, code) {
  return _rawRequest('POST', '/api/enterprise/sign-in/verify', { companyId, email, code }, true, 20000);
}
// "Continue with Microsoft" (ADR 0043, addendum 2026-11-08), also before there
// is a session: whether the sign-in screen offers it (the company's public
// brand), Microsoft's page for this sign-in, and its code for the session.
function enterpriseBrand(companyId) {
  return _rawRequest('GET', `/api/enterprise/companies/${encodeURIComponent(String(companyId || ''))}/brand`, undefined, true, 10000);
}
function enterpriseSignInMicrosoftStart(companyId, redirectUri, loginHint) {
  return _rawRequest('POST', '/api/enterprise/sign-in/microsoft/start', { companyId, redirectUri, loginHint: loginHint || undefined }, true, 20000);
}
function enterpriseSignInMicrosoftComplete(companyId, state, code) {
  return _rawRequest('POST', '/api/enterprise/sign-in/microsoft/complete', { companyId, state, code }, true, 30000);
}
function enterpriseMe() { return request('GET', '/api/enterprise/me', undefined, { noQueue: true }); }
function enterprisePeople() { return request('GET', '/api/enterprise/people', undefined, { noQueue: true }); }
function enterpriseInvite(emails, role = 'member') { return request('POST', '/api/enterprise/invites', { emails, role }, { noQueue: true }); }
function enterpriseResendInvite(id) { return request('POST', `/api/enterprise/invites/${encodeURIComponent(id)}/resend`, undefined, { noQueue: true }); }
function enterpriseRevokeInvite(id) { return request('DELETE', `/api/enterprise/invites/${encodeURIComponent(id)}`, undefined, { noQueue: true }); }
function enterpriseSetRole(userId, role) { return request('PATCH', `/api/enterprise/members/${encodeURIComponent(userId)}`, { role }, { noQueue: true }); }
function enterpriseRemoveMember(userId) { return request('DELETE', `/api/enterprise/members/${encodeURIComponent(userId)}`, undefined, { noQueue: true }); }
function enterpriseSetDomainJoin(on) { return request('PATCH', '/api/enterprise/company', { domainJoin: !!on }, { noQueue: true }); }
// What the admins decide for everyone (ADR 0037, addendum 2026-11-06): screen
// context, MagicDot and the running apps in the + menu. Every member reads it;
// only admins change it (the server refuses anyone else).
function enterprisePolicies() { return request('GET', '/api/enterprise/policies', undefined, { noQueue: true }); }
function enterpriseSetPolicies(patch = {}) { return request('PUT', '/api/enterprise/policies', patch, { noQueue: true }); }

// Admin › AI models & keys (ADR 0037 addendum 2026-11-06, phase 2): a key per
// provider, a model per task, a monthly budget; every answer is the whole page.
// Like a person's own key, never queued (a key saved offline would land later,
// a surprise, and sit in the queue in memory), sent once and never sent back:
// answers carry its last four characters. A key is checked with its provider
// before it is saved, so those calls wait longer.
const _aiKeyPath = (provider) => `/api/enterprise/ai-keys/${encodeURIComponent(String(provider || ''))}`;
function enterpriseAi() { return request('GET', '/api/enterprise/ai', undefined, { noQueue: true }); }
function enterpriseAiSetKey(provider, { apiKey, workspaceId, acknowledgeTraining } = {}) {
  const body = { apiKey, acknowledgeTraining: acknowledgeTraining === true };
  if (workspaceId) body.workspaceId = workspaceId;
  return request('PUT', _aiKeyPath(provider), body, { noQueue: true, timeoutMs: 20000 });
}
function enterpriseAiCheckKey(provider) { return request('POST', `${_aiKeyPath(provider)}/check`, {}, { noQueue: true, timeoutMs: 20000 }); }
function enterpriseAiRemoveKey(provider) { return request('DELETE', _aiKeyPath(provider), undefined, { noQueue: true }); }
function enterpriseAiSetModels(models) { return request('PUT', '/api/enterprise/ai-models', models, { noQueue: true }); }
function enterpriseAiSetBudget(budget) { return request('PUT', '/api/enterprise/ai-budget', budget, { noQueue: true }); }

// The organization's own data sources (MCP servers, ADR 0040). Adding one and
// signing in go through ipc/auth.js (the browser and the loopback); these are
// the rest. Never queued: each answers a click.
const _mcpPath = (id) => `/api/enterprise/mcp-servers/${encodeURIComponent(String(id || ''))}`;
function enterpriseMcpServers() { return request('GET', '/api/enterprise/mcp-servers', undefined, { noQueue: true }); }
function enterpriseUpdateMcpServer(id, patch = {}) { return request('PATCH', _mcpPath(id), patch, { noQueue: true }); }
function enterpriseRefreshMcpTools(id) { return request('POST', `${_mcpPath(id)}/tools/refresh`, {}, { noQueue: true, timeoutMs: 30000 }); }
function enterpriseRemoveMcpServer(id) { return request('DELETE', _mcpPath(id), undefined, { noQueue: true }); }
function enterpriseDisconnectMcpServer(id) { return request('DELETE', `${_mcpPath(id)}/connection`, undefined, { noQueue: true }); }

// Microsoft 365 for the organization (ADR 0043, addendum 2026-11-08): the
// company's OWN Microsoft app. Everyone: whether it can be connected. Its
// admins: the app as saved (never the secret), how many connected and the
// steps for their IT; saving its three values (checked with Microsoft first)
// and removing it.
function enterpriseMicrosoft() { return request('GET', '/api/enterprise/microsoft', undefined, { noQueue: true }); }
function enterpriseMicrosoftSave(app) {
  const b = app || {};
  return request('PUT', '/api/enterprise/microsoft', { clientId: b.clientId, tenantId: b.tenantId, secret: b.secret }, { noQueue: true });
}
function enterpriseMicrosoftRemove() { return request('DELETE', '/api/enterprise/microsoft', undefined, { noQueue: true }); }

// Admin › Activity (ADR 0037 addendum 2026-11-06, phase 3): what the
// organization's people did with its AI, details only, for its admins. Reads,
// never queued. The CSV comes back as text, the way the server named it.
function _activityQuery(params = {}) {
  const q = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== 'all')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return q.length ? `?${q.join('&')}` : '';
}
const _activityFilters = (f = {}) => ({ range: f.range, tz: f.tz, status: f.status, feature: f.feature, model: f.model, user: f.userId, q: f.q });
function enterpriseActivity({ range, tz } = {}) { return request('GET', `/api/enterprise/activity${_activityQuery({ range, tz })}`, undefined, { noQueue: true, timeoutMs: 20000 }); }
function enterpriseActivityPeople({ range, tz } = {}) { return request('GET', `/api/enterprise/activity/people${_activityQuery({ range, tz })}`, undefined, { noQueue: true, timeoutMs: 20000 }); }
function enterpriseActivityRequests(f = {}) { return request('GET', `/api/enterprise/activity/requests${_activityQuery({ ..._activityFilters(f), before: f.before })}`, undefined, { noQueue: true, timeoutMs: 20000 }); }
function enterpriseActivityChanges({ range, tz, before } = {}) { return request('GET', `/api/enterprise/activity/changes${_activityQuery({ range, tz, before })}`, undefined, { noQueue: true }); }
function enterpriseActivityExport(f = {}) {
  return request('GET', `/api/enterprise/activity/export${_activityQuery({ kind: f.kind === 'people' ? 'people' : 'requests', ..._activityFilters(f) })}`, undefined, { noQueue: true, timeoutMs: 60000, asText: true });
}

module.exports = {
  setCompanyId, setClientInfo,
  enterpriseSignInStart, enterpriseSignInVerify, enterpriseMe, enterprisePeople, enterpriseInvite,
  enterpriseBrand, enterpriseSignInMicrosoftStart, enterpriseSignInMicrosoftComplete,
  enterprisePolicies, enterpriseSetPolicies,
  enterpriseResendInvite, enterpriseRevokeInvite, enterpriseSetRole, enterpriseRemoveMember, enterpriseSetDomainJoin,
  enterpriseAi, enterpriseAiSetKey, enterpriseAiCheckKey, enterpriseAiRemoveKey, enterpriseAiSetModels, enterpriseAiSetBudget,
  enterpriseMcpServers, enterpriseUpdateMcpServer, enterpriseRefreshMcpTools, enterpriseRemoveMcpServer, enterpriseDisconnectMcpServer,
  enterpriseMicrosoft, enterpriseMicrosoftSave, enterpriseMicrosoftRemove,
  enterpriseActivity, enterpriseActivityPeople, enterpriseActivityRequests, enterpriseActivityChanges, enterpriseActivityExport,
  // Auth token management
  setAuthToken,
  setRefreshToken,
  setOnTokenRefreshed,
  getAuthToken, getRefreshToken,
  // The app's one session renewal, for code that talks to the auth server itself
  refreshSession, freshAccessToken,
  // The request wrapper, for callers whose paths the helpers below do not cover
  request,
  AuthExpiredError,
  aiAppsGet,
  getAiKeys, saveAiKey, checkAiKey, setActiveAiKey, removeAiKey,
  listConnectorGrants, revokeConnectorGrant, saveFileToDrive,
  agentStep,
  // Two-step verification
  setOnMfaRequired, getMfaStatus, mintRecoveryCodes, deleteRecoveryCodes, recoverMfa,
  // Core data functions
  runMigrations,
  upsertUser,
  getUserId,
  fetchConversations,
  saveConversation,
  deleteConversation,
  clearConversations,
  syncLocalToCloud,
  saveUserSettings,
  loadUserSettings,
  mergeUserSettings,
  // Offline queue
  flushQueue,
  getQueueLength,
  // AI proxy
  streamAICommand,
  streamQuickDot,
  checkHealth,
  transcribeAudioViaAPI,
  synthesizeSpeechViaAPI,
  getDeepgramToken,
  warmDictation,
  logDictationPairViaAPI,
  // Active conversation
  getActiveConversation,
  startNewConversation,
  setActiveConversation,
  clearActiveConversation,
  // Tickets
  submitTicket,
  getTickets,
  // Subscription
  getSubscription,
  getBillingDetails,
  // Onboarding (per-account)
  getOnboardingStatus,
  markOnboardingComplete,
  saveAboutYou,
  // Billing (Stripe)
  createCheckout,
  createBillingPortal,
  createTopupCheckout,
  changePlan,
  // Memory
  getMemories,
  deleteMemoryEntry,
  updateMemoryEntry,
  clearMemories,
  clearSnippets,
  clearDictionary,
  clearNotes,
  clearMeetings,
  getMemoryGraph,
  extractMemoriesFromImport,
  // Desktop internals
  chatViaAPI,
  // Snippets
  getSnippets,
  addSnippet,
  deleteSnippet,
  // QuickDot
  getQuickDotPromptsAPI,
  saveQuickDotPromptAPI,
  deleteQuickDotPromptAPI,
  resetQuickDotPromptsAPI,
  // Notes
  getNotes,
  createNote,
  updateNote,
  deleteNote,
  // Dictionary
  getDictionary,
  addDictionaryWord,
  deleteDictionaryWord,
  // Integrations
  getIntegrations,
  getIntegrationAuthUrl,
  disconnectIntegration,
  executeIntegrationAction,
  // MCP servers
  listMcpServers,
  addMcpServer,
  completeMcpServerOAuth,
  removeMcpServer,
  refreshMcpServerTools,
  executeMcpToolCall,
  fetchGmailThread,
  fetchGmailThreadBySubject,
  fetchGoogleAccountEmail,
  // Meetings
  summarizeMeeting,
  resummarizeMeeting,
  getDailyBrief,
  liveNotes,
  getMeetings,
  getMeeting,
  deleteMeeting,
  keepMeetingMemories,
  updateMeetingSpeakers,
  fixMeetingSegments,
  // Reminders
  getReminders,
  createReminder,
  getDueReminders,
  dismissReminder,
  markReminderRead,
  markAllRemindersRead,
  archiveAllReminders,
  fireReminder,
  deleteReminder,
  clearReminders,
  // Menu bar menu
  getUpcomingMeetings,
  getRecentMeetingTitles,
  getMeetingCount,
  // Scheduled tasks
  getTasks,
  createTask,
  getTask,
  updateTask,
  stopTask,
  runTaskNow,
  markTaskSeen,
  getPendingTaskRuns,
  markTaskRunDelivered,
  // Avatar
  uploadAvatar,
  fetchAvatar,
};
