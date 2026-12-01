'use strict';

/**
 * auth.js — auth-server helpers.
 *
 * Handles signup, login, token refresh, and PKCE code exchange by calling the
 * auth server's REST endpoints directly. That server is self-hosted GoTrue
 * (ADR 0008); it was hosted Supabase until 2026-08-31, and because GoTrue is the
 * software Supabase Auth is built on, not one path in this file changed.
 *
 * Address and keys come from authConfig.js — see it for why two spellings of
 * every variable are still read.
 */

const https = require('https');
const { targetsForToken } = require('./authIssuers');
const { authConfig, apiKeyHeader } = require('./authConfig');

function authPost(path, body, anonKey, hostname) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const options = {
      hostname,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...apiKeyHeader(anonKey),
      },
    };
    const req = https.request(options, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, data: raw }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getHostname() {
  const { url } = authConfig();
  return new URL(url).hostname;
}

async function signupWithEmail(fullName, email, password) {
  const { anonKey } = authConfig();
  const res = await authPost(
    '/auth/v1/signup',
    { email, password, data: { full_name: fullName } },
    anonKey,
    getHostname()
  );
  if (res.status !== 200 && res.status !== 201) {
    const msg = res.data?.msg || res.data?.message || res.data?.error_description || 'Signup failed';
    throw new Error(msg);
  }
  return res.data; // { access_token, refresh_token, user }
}

async function loginWithEmail(email, password) {
  const { anonKey } = authConfig();
  const res = await authPost(
    '/auth/v1/token?grant_type=password',
    { email, password },
    anonKey,
    getHostname()
  );
  if (res.status !== 200) {
    const msg = res.data?.error_description || res.data?.error || res.data?.msg || 'Login failed';
    throw new Error(msg);
  }
  // Supabase returns { access_token, refresh_token, token_type, expires_in, user }
  // For API compatibility, alias access_token as id_token so callers get the JWT
  return { ...res.data, id_token: res.data.access_token };
}

async function refreshAccessToken(refreshToken) {
  // A refresh token is opaque — no `iss` to route on — so during the migration
  // (ADR 0008) both issuers are tried in order. This is the path that decides
  // whether an already-signed-in user survives the cutover: their access token
  // expires within the hour, and a refresh that only asked the new server would
  // log out everyone holding a session from the old one.
  const targets = targetsForToken(refreshToken);
  let res = null;
  for (const target of targets) {
    const attempt = await authPost(
      '/auth/v1/token?grant_type=refresh_token',
      { refresh_token: refreshToken },
      target.key,
      target.hostname
    );
    if (!res) res = attempt;
    if (attempt.status === 200) { res = attempt; break; }
  }
  if (res.status !== 200) {
    const d = res.data || {};
    const detail = typeof d === 'string' ? d.slice(0, 200)
      : (d.error_description || d.msg || d.error || d.error_code || d.code || 'Token refresh failed');
    const err = new Error(`Token refresh failed (${res.status}): ${detail}`);
    // CARRY THE VERDICT, don't make the caller re-read the sentence. A refresh
    // that comes back 400/401 is the auth server ANSWERING — this token is dead
    // — which is a normal thing for a client holding an old session to hear. A
    // 5xx or a transport failure is a different event entirely, and the two must
    // not log at the same level or the real one is invisible.
    err.status = res.status;
    err.code = (d && typeof d === 'object' && (d.error_code || d.code)) || null;
    throw err;
  }
  // GoTrue ROTATES refresh tokens: this answer carries a new one and the one
  // just used is spent (a short reuse window aside). Dropping it here — as
  // this used to — left every client holding a dead refresh token after its
  // first refresh, one hour into the session.
  return { access_token: res.data.access_token, id_token: res.data.access_token, refresh_token: res.data.refresh_token || null };
}

async function exchangeCode(code, codeVerifier) {
  const { anonKey } = authConfig();
  const res = await authPost(
    '/auth/v1/token?grant_type=pkce',
    { auth_code: code, code_verifier: codeVerifier },
    anonKey,
    getHostname()
  );
  if (res.status !== 200) {
    // Surface the REAL Supabase error — GoTrue uses several shapes
    // ({error,error_description} / {code,msg} / {error_code,msg}); the generic
    // fallback hid the cause. Body carries no secrets on an error (no tokens).
    const d = res.data || {};
    const detail = typeof d === 'string' ? d.slice(0, 300)
      : (d.error_description || d.msg || d.error || d.error_code || d.code || JSON.stringify(d).slice(0, 300));
    console.error(`[auth] exchangeCode failed: HTTP ${res.status} — ${detail}`);
    throw new Error(`Token exchange failed (${res.status}): ${detail}`);
  }
  return { ...res.data, id_token: res.data.access_token };
}

// Decode JWT payload without verifying signature (safe for client-side display only)
function decodeIdToken(token) {
  try {
    const payload = token.split('.')[1];
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

async function resendOtp(email) {
  const { anonKey } = authConfig();
  const res = await authPost(
    '/auth/v1/resend',
    { type: 'signup', email },
    anonKey,
    getHostname()
  );
  if (res.status !== 200 && res.status !== 204) {
    const msg = res.data?.error_description || res.data?.error || res.data?.msg || 'Failed to resend code.';
    throw new Error(msg);
  }
  return true;
}

async function verifyOtp(email, token, type = 'signup') {
  const { anonKey } = authConfig();
  const res = await authPost(
    '/auth/v1/verify',
    { type, email, token },
    anonKey,
    getHostname()
  );
  if (res.status !== 200) {
    const msg = res.data?.error_description || res.data?.error || res.data?.msg || 'Invalid or expired code.';
    throw new Error(msg);
  }
  return { ...res.data, id_token: res.data.access_token };
}

// Trigger Supabase's password-recovery email. Supabase returns 200 whether or not
// the email exists (deliberate — no account-enumeration leak), so the caller shows
// the same "if an account exists, we sent a code" message either way. The email
// delivers a 6-digit OTP (Reset Password template must use {{ .Token }}); the user
// then enters that code + a new password via verifyOtp(…, 'recovery') + updateUser.
async function requestPasswordReset(email) {
  const { anonKey } = authConfig();
  const res = await authPost(
    '/auth/v1/recover',
    { email },
    anonKey,
    getHostname()
  );
  if (res.status !== 200 && res.status !== 204) {
    const d = res.data || {};
    const msg = (typeof d === 'string' ? d : (d.error_description || d.msg || d.error)) || 'Failed to send reset email.';
    throw new Error(msg);
  }
  return true;
}

async function updateUserProfile(accessToken, updates) {
  const { url, anonKey } = authConfig();
  const hostname = new URL(url).hostname;
  const data = JSON.stringify(updates);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname,
      path: '/auth/v1/user',
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...apiKeyHeader(anonKey),
        'Authorization': `Bearer ${accessToken}`,
      },
    }, (res) => {
      let raw = '';
      res.on('data', chunk => raw += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          if (res.statusCode >= 400) reject(new Error(parsed.message || parsed.error || 'Update failed'));
          else resolve(parsed);
        } catch { reject(new Error('Invalid response')); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// ── Two-step verification (ADR 0010) — GoTrue's MFA endpoints ───────────────
// Every one of these is the user's own session talking to GoTrue with the
// publishable key; nothing here needs the service key. The desktop main
// process calls them (ipc/auth.js); mobile has the same calls in
// mobile/src/lib/authClient.ts.

function authRequest(method, pathname, body, { bearer } = {}) {
  const { anonKey } = authConfig();
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { ...apiKeyHeader(anonKey) };
    if (data !== null) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    const req = https.request({ hostname: getHostname(), path: pathname, method, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : {} }); }
        catch { resolve({ status: res.statusCode, data: raw }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('auth request timed out')));
    if (data !== null) req.write(data);
    req.end();
  });
}

function _authError(res, fallback) {
  const d = res.data || {};
  const msg = typeof d === 'string' ? d.slice(0, 200) : (d.error_description || d.msg || d.message || d.error || fallback);
  const err = new Error(msg || fallback);
  err.status = res.status;
  err.code = (d && typeof d === 'object' && (d.error_code || d.code)) || null;
  return err;
}

/** The user behind an access token, INCLUDING `factors` — that list is how
 *  a client learns whether a session it just received still owes a second step. */
async function getAuthUser(accessToken) {
  const res = await authRequest('GET', '/auth/v1/user', undefined, { bearer: accessToken });
  if (res.status !== 200) throw _authError(res, 'Could not load the account');
  return res.data;
}

/** Start enrolling an authenticator app. Returns { id, totp: { qr_code, secret, uri } };
 *  the factor is UNVERIFIED until verifyFactor succeeds with a code from it. */
async function enrollTotp(accessToken, { friendlyName = 'QuickMind', issuer = 'QuickMind' } = {}) {
  const res = await authRequest('POST', '/auth/v1/factors', { factor_type: 'totp', friendly_name: friendlyName, issuer }, { bearer: accessToken });
  if (res.status !== 200 && res.status !== 201) throw _authError(res, 'Could not start two-step verification');
  return res.data;
}

async function challengeFactor(accessToken, factorId) {
  const res = await authRequest('POST', `/auth/v1/factors/${encodeURIComponent(factorId)}/challenge`, {}, { bearer: accessToken });
  if (res.status !== 200 && res.status !== 201) throw _authError(res, 'Could not start the code check');
  return res.data; // { id, expires_at }
}

/** Verify a code. On success GoTrue answers with a NEW session at aal2 —
 *  { access_token, refresh_token, user } — which replaces the aal1 one. */
async function verifyFactor(accessToken, factorId, challengeId, code) {
  const res = await authRequest('POST', `/auth/v1/factors/${encodeURIComponent(factorId)}/verify`, { challenge_id: challengeId, code: String(code || '').trim() }, { bearer: accessToken });
  if (res.status !== 200) throw _authError(res, 'That code is not right');
  return { ...res.data, id_token: res.data.access_token };
}

/** Remove a factor. A VERIFIED factor needs an aal2 session; an abandoned
 *  (unverified) one can be dropped by the aal1 session that created it. */
async function unenrollFactor(accessToken, factorId) {
  const res = await authRequest('DELETE', `/auth/v1/factors/${encodeURIComponent(factorId)}`, undefined, { bearer: accessToken });
  if (res.status !== 200) throw _authError(res, 'Could not turn off two-step verification');
  return res.data;
}

module.exports = {
  signupWithEmail, loginWithEmail, exchangeCode, decodeIdToken, refreshAccessToken, verifyOtp, resendOtp, updateUserProfile, requestPasswordReset,
  getAuthUser, enrollTotp, challengeFactor, verifyFactor, unenrollFactor,
};
