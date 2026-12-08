'use strict';


const http  = require('http');
const https = require('https');
const url   = require('url');

const API_BASE_URL = (process.env.API_BASE_URL || 'http://localhost:5050').replace(/\/$/, '');
console.log(`[apiClient] API_BASE_URL = ${API_BASE_URL}`);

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

function _pinnedRequest(lib, options, cb) {
  const pin = _serverPin && lib === https && options && options.hostname === _serverPin.host;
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
function _failFastIfUnreachable(req, ms = 8000) {
  req.on('socket', (socket) => {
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


let _authToken = null;

let _refreshToken = null;

let _onTokenRefreshed = null;

const _writeQueue = [];


function setAuthToken(idToken) {
  _authToken = idToken || null;
}

let _companyId = null;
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
function setCompanyId(id) {
  _companyId = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id.toLowerCase() : null;
}

function setRefreshToken(token) {
  _refreshToken = token || null;
}

function setOnTokenRefreshed(cb) {
  _onTokenRefreshed = typeof cb === 'function' ? cb : null;
}

function getAuthToken() {
  return _authToken;
}
function getRefreshToken() {
  return _refreshToken;
}


class AuthExpiredError extends Error {
  constructor(message) {
    super(message || 'Authentication expired. Please log in again.');
    this.name = 'AuthExpiredError';
  }
}


function isNetworkError(err) {
  return !err.statusCode;
}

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
      res.setEncoding('utf8');
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          let msg = `API error ${res.statusCode}`;
          try {
            const body = JSON.parse(raw);
            msg = body.error || body.message || msg;
          } catch { }
          const err = new Error(msg);
          err.statusCode = res.statusCode;
          try { err.body = JSON.parse(raw); } catch { err.body = null; }
          return reject(err);
        }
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

const RENEW_AHEAD_MS = 2 * 60 * 1000;
const REFUSED_RETRY_MS = 60 * 1000;
const SESSION_ENDED_MSG = 'Your QuickMind session has ended. Sign in again to keep going.';

let _renewal = null;
let _refused = null;

function _tokenExpiresAt(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return 0;
    const exp = Number(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')).exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch { return 0; }
}

async function _doRefresh() {
  const rt = _refreshToken;
  if (!rt) throw new AuthExpiredError(SESSION_ENDED_MSG);
  if (_refused && _refused.token === rt && Date.now() - _refused.at < REFUSED_RETRY_MS) {
    throw new AuthExpiredError(SESSION_ENDED_MSG);
  }
  let data;
  try {
    data = await _rawRequest('POST', '/api/auth/refresh', { refresh_token: rt }, true);
  } catch (err) {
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
  if (_refreshToken !== rt) return data;
  setAuthToken(access);
  if (data.refresh_token) setRefreshToken(data.refresh_token);
  if (_onTokenRefreshed) _onTokenRefreshed(access, data.refresh_token || null);
  console.log('[apiClient] session renewed');
  return data;
}

function refreshSession() {
  if (!_renewal) _renewal = _doRefresh().finally(() => { _renewal = null; });
  return _renewal;
}

async function _renewIfExpiring() {
  if (!_authToken || !_refreshToken) return;
  const exp = _tokenExpiresAt(_authToken);
  if (!exp || exp - Date.now() > RENEW_AHEAD_MS) return;
  try { await refreshSession(); } catch { }
}

async function _renewAfter401(sentWith) {
  if (_authToken && _authToken !== sentWith) return;
  await refreshSession();
}

async function freshAccessToken(minValidityMs = RENEW_AHEAD_MS) {
  const exp = _tokenExpiresAt(_authToken);
  if (_authToken && exp && exp - Date.now() > minValidityMs) return _authToken;
  if (!_refreshToken) return _authToken;
  await refreshSession();
  return _authToken;
}

async function request(method, pathname, body, { timeoutMs, noQueue = false, asText = false } = {}) {
  const isWriteMethod = method === 'POST' || method === 'PUT' || method === 'DELETE';
  const isQueueable = isWriteMethod && !noQueue && !pathname.startsWith('/api/ai/');

  await _renewIfExpiring();
  for (let attempt = 0; ; attempt++) {
    const sentWith = _authToken;
    try {
      return await _rawRequest(method, pathname, body, false, timeoutMs, asText);
    } catch (err) {
      if (err.statusCode === 401 && err.body && err.body.code === 'mfa_required') {
        err.code = 'mfa_required';
        try { if (_onMfaRequired) _onMfaRequired(); } catch { }
        throw err;
      }
      if (err.statusCode === 401 && attempt === 0 && _refreshToken) {
        await _renewAfter401(sentWith);
        continue;
      }
      if (err.statusCode === 403 && err.body && err.body.code === 'feature_off' && err.body.feature) {
        try { if (_onFeatureOff) _onFeatureOff(String(err.body.feature), err.body.error || ''); } catch { }
      }

      if (isQueueable && isNetworkError(err)) {
        console.error(`[apiClient] Network error on ${method} ${pathname}: ${err.message} — queued for retry`);
        _writeQueue.push({ method, pathname, body, timestamp: Date.now() });
        return {};
      }

      throw err;
    }
  }
}


let _onMfaRequired = null;
function setOnMfaRequired(cb) { _onMfaRequired = cb; }
let _onFeatureOff = null;
function setOnFeatureOff(cb) { _onFeatureOff = typeof cb === 'function' ? cb : null; }

async function getMfaStatus() {
  return request('GET', '/api/mfa/status');
}

async function mintRecoveryCodes() {
  const data = await request('POST', '/api/mfa/recovery-codes', {}, { noQueue: true });
  return Array.isArray(data.codes) ? data.codes : [];
}

async function deleteRecoveryCodes() {
  await request('DELETE', '/api/mfa/recovery-codes', undefined, { noQueue: true });
}

async function recoverMfa(code) {
  return request('POST', '/api/mfa/recover', { code }, { noQueue: true });
}


async function getAiKeys() {
  return request('GET', '/api/ai-keys');
}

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


async function flushQueue() {
  if (_writeQueue.length === 0) return;

  await _renewIfExpiring();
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
      if (isNetworkError(err) && !(err instanceof AuthExpiredError)) {
        _writeQueue.unshift(item);
      }
    }
  }
}

function getQueueLength() {
  return _writeQueue.length;
}


async function* streamAICommand(payload, endpoint = '/api/ai/command', { onAlive } = {}) {
  const parsed  = url.parse(API_BASE_URL);
  const isHttps = parsed.protocol === 'https:';
  const lib     = isHttps ? https : http;

  let sc = payload.screenContext;
  let serializedPayload = payload;
  if (sc && typeof sc === 'object' && Buffer.isBuffer(sc.imageBuffer)) {
    const _txt = (typeof sc.text === 'string' && sc.text.trim()) ? sc.text.trim() : null;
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

  try {
    serializedPayload = {
      ...serializedPayload,
      clientTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      clientTzOffset: new Date().getTimezoneOffset(),
    };
  } catch { }

  const body = JSON.stringify(serializedPayload);

  const options = {
    hostname: parsed.hostname,
    port:     parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
    path:     (parsed.pathname || '').replace(/\/$/, '') + endpoint,
    method:   'POST',
  };

  const eventQueue = [];
  let done    = false;
  let error   = null;
  let resolve = null;
  let attempt = 0;
  let renewed = false;

  function enqueue(item) {
    eventQueue.push(item);
    if (resolve) { const r = resolve; resolve = null; r(); }
  }

  function open() {
    const mine = ++attempt;
    const live = () => mine === attempt;
    let sawData = false;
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
      response.setEncoding('utf8');
      if (response.statusCode >= 400) {
        let raw = '';
        response.on('data', (t) => { raw += t; });
        response.on('end', () => {
          if (!live()) return;
          let b = null;
          try { b = JSON.parse(raw); } catch { }
          const code = (b && b.code) || null;
          if (response.statusCode === 401 && code === 'mfa_required') {
            try { if (_onMfaRequired) _onMfaRequired(); } catch { }
          } else if (response.statusCode === 401 && !renewed && _refreshToken) {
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
        buffer = lines.pop();
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            try {
              const evt = JSON.parse(line.slice(6));
              enqueue({ type: 'event', data: evt });
            } catch { }
          } else if (line.startsWith(':') && typeof onAlive === 'function') {
            try { onAlive(); } catch { }
          }
        }
      });
      response.on('end',   () => { if (live()) { done = true; enqueue({ type: 'done' }); } });
      response.on('error', (e) => { if (live()) { error = e; enqueue({ type: 'done' }); } });
    });

    req.on('error', (e) => { if (live()) { if (reachTimer) clearTimeout(reachTimer); error = _netError(e); done = true; enqueue({ type: 'done' }); } });
    _failFastIfUnreachable(req);
    reachTimer = setTimeout(() => {
      if (!live() || done || sawData) return;
      console.warn(`[apiClient] no data from ${_serverPin ? _serverPin.host : API_BASE_URL} in 20s — treating as unreachable`);
      error = Object.assign(new Error("Can't reach your organization's server. Check that you're connected to its network or VPN."), { code: 'server_unreachable' });
      done = true;
      try { req.destroy(); } catch { }
      enqueue({ type: 'done' });
    }, 20000);
    req.setTimeout(60000, () => req.destroy(sawData
      ? new Error('AI stream timed out')
      : Object.assign(new Error('server unreachable'), { code: 'SERVER_UNREACHABLE' })));
    req.write(body);
    req.end();
    return req;
  }

  await _renewIfExpiring();

  yield { type: 'stream_req', req: open() };

  let chunksYielded = 0;
  let sawTerminal   = false;
  while (true) {
    while (eventQueue.length > 0) {
      const item = eventQueue.shift();
      if (item.type === 'renew') {
        try {
          await _renewAfter401(item.sentWith);
        } catch (e) {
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
        if (error && chunksYielded === 0) throw error;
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
      }, (res) => { res.resume(); resolve(true); });
      req.on('error',   () => resolve(false));
      req.on('timeout', () => { try { req.destroy(); } catch {} resolve(false); });
      req.end();
    } catch { resolve(false); }
  });
}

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
  if (opts?.rawText) {
    body.rawText = opts.rawText;
  } else if (audioBuffer) {
    body.audio = audioBuffer.toString('base64');
  }
  const waitMs = Number(opts?.cleanupWaitMs);
  if (Number.isFinite(waitMs) && waitMs > 0) body.cleanupWaitMs = waitMs;
  const data = await request('POST', '/api/ai/transcribe', body,
    Number.isFinite(waitMs) && waitMs > 0 ? { timeoutMs: waitMs + 5000 } : {});
  return { text: data.text || '', rawText: data.rawText || data.text || '' };
}

async function synthesizeSpeechViaAPI(text) {
  const data = await request('POST', '/api/ai/tts', { text: String(text || '') }, { timeoutMs: 30000 });
  return { audioBase64: data.audio || '', mime: data.mime || 'audio/mpeg' };
}


let _deepgramToken = null;
let _deepgramTokenPromise = null;
const DEEPGRAM_TOKEN_SKEW_MS = 30_000;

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

function warmDictation() {
  request('POST', '/api/ai/dictation-warm', {}).catch(() => {});
}


async function upsertUser(sub, email, name) {
  const data = await request('POST', '/api/auth/sync', { sub, email, name });
  return data.userId;
}

async function runMigrations() {
}

async function getUserId(auth0Sub) {
  try {
    const userId = await upsertUser(auth0Sub, null, null);
    return userId || null;
  } catch {
    return null;
  }
}


async function fetchConversations(_userId) {
  return request('GET', '/api/conversations');
}

async function saveConversation(_userId, conv) {
  await request('POST', '/api/conversations', conv);
}

async function deleteConversation(convId) {
  await request('DELETE', `/api/conversations/${encodeURIComponent(convId)}`);
}

async function clearConversations(_userId, { allData = false } = {}) {
  await request('DELETE', allData ? '/api/conversations?scope=all' : '/api/conversations');
}

async function syncLocalToCloud(_userId, convs) {
  await request('POST', '/api/conversations/bulk', { conversations: convs });
}


async function saveUserSettings(_userId, settings) {
  await request('PUT', '/api/settings', settings);
}

async function mergeUserSettings(_userId, patch) {
  await request('PATCH', '/api/settings', patch);
}

async function loadUserSettings(_userId) {
  const data = await request('GET', '/api/settings');
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data.settings !== undefined ? data.settings : data;
  }
  return {};
}


async function getActiveConversation() {
  const data = await request('GET', '/api/conversations/active');
  return { conversationId: data.conversationId || null, messages: data.messages || [] };
}

async function startNewConversation() {
  const data = await request('POST', '/api/conversations/active');
  return data.conversationId;
}

async function setActiveConversation(conversationId) {
  await request('PUT', '/api/conversations/active', { conversationId });
}

async function clearActiveConversation() {
  await request('DELETE', '/api/conversations/active');
}


async function submitTicket(issueType, description) {
  const data = await request('POST', '/api/tickets', { issue_type: issueType, description });
  return data.ticket;
}

async function canvasCall(method, pathname, body) {
  const m = String(method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'DELETE'].includes(m)) throw new Error('canvasCall: bad method');
  if (typeof pathname !== 'string' || !/^\/api\/canvas\/[A-Za-z0-9_.%-]+(\/[a-z-]+(\/\d+)?)?$/.test(pathname)) throw new Error('canvasCall: bad path');
  return request(m, pathname, m === 'GET' ? undefined : (body || {}), { noQueue: true, timeoutMs: 60000 });
}

async function getTickets() {
  const data = await request('GET', '/api/tickets');
  return data.tickets || [];
}

async function aiAppsGet(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/api/ai-apps/')) throw new Error('aiAppsGet: bad path');
  return request('GET', pathname, undefined, { timeoutMs: 25000 });
}

async function listConnectorGrants() {
  return request('GET', '/api/connector/grants');
}

async function saveFileToDrive(payload) {
  try {
    return await request('POST', '/api/integrations/google/drive/save', payload, { noQueue: true, timeoutMs: 45000 });
  } catch (e) {
    return { ok: false, error: e && e.message, code: e && (e.code || (e.body && e.body.code)) };
  }
}

async function getGeneratedFile(id) {
  try {
    const f = await request('GET', `/api/files/generated/${encodeURIComponent(String(id || ''))}`, undefined, { timeoutMs: 30000 });
    if (!f || typeof f.base64 !== 'string' || !f.base64) return { ok: false, gone: false };
    return { ok: true, id: f.id, filename: f.filename, mime: f.mime, size: f.size, base64: f.base64 };
  } catch (e) {
    return { ok: false, gone: !!(e && e.statusCode === 404), error: e && e.message };
  }
}

async function rebuildFile(spec) {
  return request('POST', '/api/ai/files/rebuild', { spec }, { noQueue: true, timeoutMs: 60000 });
}

async function revokeConnectorGrant(id) {
  return request('DELETE', `/api/connector/grants/${encodeURIComponent(id)}`, undefined, { noQueue: true });
}

async function getSubscription() {
  const data = await request('GET', '/api/subscription');
  return data.subscription || null;
}

async function getOnboardingStatus() {
  return await request('GET', '/api/auth/onboarding');
}

async function saveAboutYou(answers) {
  return await request('POST', '/api/auth/onboarding/about', answers || {});
}

async function markOnboardingComplete() {
  return await request('POST', '/api/auth/onboarding/complete');
}

async function createCheckout(plan) {
  const data = await request('POST', '/api/billing/checkout', { plan });
  return data.url || null;
}

async function createTopupCheckout(pack) {
  const data = await request('POST', '/api/billing/topup', { pack });
  return data.url || null;
}

async function getBillingDetails() {
  return request('GET', '/api/billing/details');
}

async function createBillingPortal(flow = null) {
  const data = await request('POST', '/api/billing/portal', flow === 'card' ? { flow } : {}, { noQueue: true });
  return data.url || null;
}

async function changePlan(plan, { now = false } = {}) {
  return request('POST', '/api/billing/change', { plan, now: now === true }, { noQueue: true });
}


async function getMemories() {
  const data = await request('GET', '/api/memory');
  return data.memories || [];
}

async function deleteMemoryEntry(memoryId) {
  await request('DELETE', `/api/memory/${encodeURIComponent(memoryId)}`);
}

async function updateMemoryEntry(memoryId, content) {
  return request('PATCH', `/api/memory/${encodeURIComponent(memoryId)}`, { content }, { noQueue: true });
}

async function clearMemories() {
  await request('DELETE', '/api/memory');
}

async function getMemoryGraph() {
  return request('GET', '/api/memory/graph');
}

async function clearSnippets()   { await request('DELETE', '/api/snippets'); }
async function clearDictionary() { await request('DELETE', '/api/dictionary'); }
async function clearNotes()      { await request('DELETE', '/api/notes'); }
async function clearMeetings()   { await request('DELETE', '/api/meetings'); }
async function clearReminders()  { await request('DELETE', '/api/reminders'); }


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

async function markReminderRead(id) {
  await request('PATCH', `/api/reminders/${encodeURIComponent(id)}/read`);
}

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


async function getTasks({ includeStopped = false } = {}) {
  const data = await request('GET', `/api/tasks${includeStopped ? '?include=stopped' : ''}`);
  return { tasks: data.tasks || [], limit: Number(data.limit) || 0 };
}

async function createTask(payload) {
  const data = await request('POST', '/api/tasks', payload, { noQueue: true });
  return data.task || null;
}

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

async function runTaskNow(id) {
  return request('POST', `/api/tasks/${encodeURIComponent(id)}/run`, {}, { noQueue: true, timeoutMs: 120000 });
}

async function markTaskSeen(id) {
  await request('POST', `/api/tasks/${encodeURIComponent(id)}/seen`, {}, { noQueue: true });
}

async function getPendingTaskRuns() {
  const data = await request('GET', '/api/tasks/runs/pending');
  return data.runs || [];
}

async function markTaskRunDelivered(runId) {
  await request('POST', `/api/tasks/runs/${encodeURIComponent(runId)}/delivered`, {}, { noQueue: true });
}


async function getUpcomingMeetings() {
  return request('GET', '/api/integrations/google/upcoming');
}

async function getRecentMeetingTitles(limit = 5) {
  const data = await request('GET', `/api/meetings?brief=1&limit=${Math.max(1, Math.min(20, parseInt(limit, 10) || 5))}`);
  return data.meetings || [];
}

async function getMeetingCount() {
  const data = await request('GET', '/api/meetings?brief=1&limit=1');
  return data && typeof data.total === 'number' ? data.total : null;
}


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


async function getQuickDotPromptsAPI() {
  const data = await request('GET', '/api/quickdot');
  return data.prompts || [];
}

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


async function getNotes() {
  const data = await request('GET', '/api/notes');
  return data.notes || [];
}

async function createNote(title, body) {
  const data = await request('POST', '/api/notes', { title, body }, { noQueue: true });
  return data.note || null;
}

async function updateNote(id, title, body, baseUpdatedAt = null) {
  const payload = { title, body };
  if (baseUpdatedAt) payload.base_updated_at = baseUpdatedAt;
  const data = await request('PUT', `/api/notes/${encodeURIComponent(id)}`, payload, { noQueue: true });
  return data.note || null;
}

async function deleteNote(id) {
  await request('DELETE', `/api/notes/${encodeURIComponent(id)}`);
}


async function getDictionary() {
  const data = await request('GET', '/api/dictionary');
  return data.words || [];
}

async function addDictionaryWord(word, soundsLike) {
  const data = await request('POST', '/api/dictionary', soundsLike ? { word, soundsLike } : { word });
  return data.entry || null;
}

async function deleteDictionaryWord(id) {
  return request('DELETE', `/api/dictionary/${encodeURIComponent(id)}`);
}

async function extractMemoriesFromImport(conversations) {
  return request('POST', '/api/memory/extract-from-import', { conversations });
}

async function chatViaAPI(systemPrompt, messages, image) {
  const body = { systemPrompt, messages };
  if (image) body.image = image;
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

async function agentStep(body) {
  return request('POST', '/api/agent/step', body, { timeoutMs: 45000, noQueue: true });
}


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

async function fetchGmailThread(threadId) {
  return request('GET', `/api/integrations/gmail/thread/${threadId}`);
}

async function fetchGmailThreadBySubject(subject) {
  return request('GET', `/api/integrations/gmail/thread-by-subject?subject=${encodeURIComponent(subject)}`);
}

async function fetchGoogleAccountEmail() {
  return request('GET', '/api/integrations/google/account');
}

async function logDictationPairViaAPI(data) {
  return request('POST', '/api/ai/log-dictation', data);
}

async function summarizeMeeting(data) {
  return request('POST', '/api/meetings/summarize', data, { timeoutMs: 120000 });
}
async function liveNotes(data) {
  return request('POST', '/api/meetings/live-notes', data, { timeoutMs: 25000 });
}
async function getMeetings() {
  return request('GET', '/api/meetings');
}
async function resummarizeMeeting(id) {
  return request('POST', `/api/meetings/${id}/resummarize`, undefined, { timeoutMs: 120000 });
}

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
async function fixMeetingSegments(id, changes) {
  return request('PATCH', `/api/meetings/${id}/segments`, { changes });
}


async function uploadAvatar(avatarUrl) {
  return request('PUT', '/api/auth/avatar', { avatar_url: avatarUrl });
}

async function fetchAvatar() {
  return request('GET', '/api/auth/avatar');
}

function streamQuickDot(payload) {
  return streamAICommand(payload, '/api/ai/quickdot');
}



function enterpriseSignInStart(companyId, email) {
  return _rawRequest('POST', '/api/enterprise/sign-in/start', { companyId, email }, true, 20000);
}
function enterpriseSignInVerify(companyId, email, code) {
  return _rawRequest('POST', '/api/enterprise/sign-in/verify', { companyId, email, code }, true, 20000);
}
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
function enterprisePolicies() { return request('GET', '/api/enterprise/policies', undefined, { noQueue: true }); }
function enterpriseSetPolicies(patch = {}) { return request('PUT', '/api/enterprise/policies', patch, { noQueue: true }); }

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

const _mcpPath = (id) => `/api/enterprise/mcp-servers/${encodeURIComponent(String(id || ''))}`;
function enterpriseMcpServers() { return request('GET', '/api/enterprise/mcp-servers', undefined, { noQueue: true }); }
function enterpriseUpdateMcpServer(id, patch = {}) { return request('PATCH', _mcpPath(id), patch, { noQueue: true }); }
function enterpriseRefreshMcpTools(id) { return request('POST', `${_mcpPath(id)}/tools/refresh`, {}, { noQueue: true, timeoutMs: 30000 }); }
function enterpriseRemoveMcpServer(id) { return request('DELETE', _mcpPath(id), undefined, { noQueue: true }); }
function enterpriseDisconnectMcpServer(id) { return request('DELETE', `${_mcpPath(id)}/connection`, undefined, { noQueue: true }); }

function enterpriseMicrosoft() { return request('GET', '/api/enterprise/microsoft', undefined, { noQueue: true }); }
function enterpriseMicrosoftSave(app) {
  const b = app || {};
  return request('PUT', '/api/enterprise/microsoft', { clientId: b.clientId, tenantId: b.tenantId, secret: b.secret }, { noQueue: true });
}
function enterpriseMicrosoftRemove() { return request('DELETE', '/api/enterprise/microsoft', undefined, { noQueue: true }); }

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
  setAuthToken,
  setOnFeatureOff,
  setRefreshToken,
  setOnTokenRefreshed,
  getAuthToken, getRefreshToken,
  refreshSession, freshAccessToken,
  request,
  AuthExpiredError,
  aiAppsGet,
  getAiKeys, saveAiKey, checkAiKey, setActiveAiKey, removeAiKey,
  listConnectorGrants, revokeConnectorGrant, saveFileToDrive, rebuildFile, getGeneratedFile,
  agentStep,
  setOnMfaRequired, getMfaStatus, mintRecoveryCodes, deleteRecoveryCodes, recoverMfa,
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
  flushQueue,
  getQueueLength,
  streamAICommand,
  canvasCall,
  streamQuickDot,
  checkHealth,
  transcribeAudioViaAPI,
  synthesizeSpeechViaAPI,
  getDeepgramToken,
  warmDictation,
  logDictationPairViaAPI,
  getActiveConversation,
  startNewConversation,
  setActiveConversation,
  clearActiveConversation,
  submitTicket,
  getTickets,
  getSubscription,
  getBillingDetails,
  getOnboardingStatus,
  markOnboardingComplete,
  saveAboutYou,
  createCheckout,
  createBillingPortal,
  createTopupCheckout,
  changePlan,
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
  chatViaAPI,
  getSnippets,
  addSnippet,
  deleteSnippet,
  getQuickDotPromptsAPI,
  saveQuickDotPromptAPI,
  deleteQuickDotPromptAPI,
  resetQuickDotPromptsAPI,
  getNotes,
  createNote,
  updateNote,
  deleteNote,
  getDictionary,
  addDictionaryWord,
  deleteDictionaryWord,
  getIntegrations,
  getIntegrationAuthUrl,
  disconnectIntegration,
  executeIntegrationAction,
  listMcpServers,
  addMcpServer,
  completeMcpServerOAuth,
  removeMcpServer,
  refreshMcpServerTools,
  executeMcpToolCall,
  fetchGmailThread,
  fetchGmailThreadBySubject,
  fetchGoogleAccountEmail,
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
  getUpcomingMeetings,
  getRecentMeetingTitles,
  getMeetingCount,
  getTasks,
  createTask,
  getTask,
  updateTask,
  stopTask,
  runTaskNow,
  markTaskSeen,
  getPendingTaskRuns,
  markTaskRunDelivered,
  uploadAvatar,
  fetchAvatar,
};
