'use strict';


const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');
const logger = require('../logger');
const O = require('../connectorOAuth');
const page = require('../connectorPage');
const { BASE } = require('../integrations/config');

const router = express.Router();
const jsonBody = express.json({ limit: '16kb' });
const formBody = express.urlencoded({ extended: false, limit: '16kb' });


function _noStore(res) { res.set('Cache-Control', 'no-store'); res.set('Pragma', 'no-cache'); }

function _sendPage(res, status, html, nonce) {
  _noStore(res);
  res.set('Content-Security-Policy', page.csp(nonce));
  res.set('X-Frame-Options', 'DENY');
  res.status(status).type('html').send(html);
}

function _nonce() { return crypto.randomBytes(16).toString('base64'); }

function _key(res) {
  const k = O.signingKey();
  if (!k) {
    logger.error('connector', 'INTEGRATION_ENCRYPTION_KEY missing — connector sign-in disabled');
    res.status(503).json({ error: 'Sign-in is unavailable right now.' });
    return null;
  }
  return k;
}

async function _limit(ns, id, max, windowSeconds) {
  try { const { hit } = require('../rateLimit'); return (await hit(ns, id, { max, windowSeconds })).ok; }
  catch { return true; }
}

async function _allowedPlan(userId) {
  try {
    const { getUserPlan } = require('../planGate');
    const { getPlan } = require('../config');
    return !!getPlan(await getUserPlan(userId)).aiApps;
  } catch { return false; }
}

async function _client(clientId) {
  if (typeof clientId !== 'string' || clientId.length > 100) return null;
  const { rows } = await pool.query('SELECT client_id, client_name, redirect_uris FROM connector_clients WHERE client_id = $1', [clientId]);
  return rows[0] || null;
}

async function _putPending(kind, data, ttlS = O.PENDING_TTL_S) {
  const { encrypt } = require('../integrations/crypto');
  const id = crypto.randomBytes(24).toString('base64url');
  await pool.query(
    `INSERT INTO connector_pending (id, kind, data, expires_at) VALUES ($1, $2, $3, NOW() + ($4 || ' seconds')::interval)`,
    [id, kind, encrypt(JSON.stringify(data)), String(ttlS)]
  );
  return id;
}

async function _getPending(id, kind, { take = false } = {}) {
  if (typeof id !== 'string' || id.length > 100) return null;
  const q = take
    ? 'DELETE FROM connector_pending WHERE id = $1 AND kind = $2 AND expires_at > NOW() RETURNING data'
    : 'SELECT data FROM connector_pending WHERE id = $1 AND kind = $2 AND expires_at > NOW()';
  const { rows } = await pool.query(q, [id, kind]);
  if (!rows.length) return null;
  try { return JSON.parse(require('../integrations/crypto').decrypt(rows[0].data)); } catch { return null; }
}

function _req(token) {
  const key = O.signingKey();
  const p = O.verifyRequest(token, key);
  if (!p) return null;
  return { ...p, reqHash: crypto.createHash('sha256').update(token).digest('hex').slice(0, 32) };
}

async function _afterSignIn(session, req) {
  const auth = require('../auth');
  const { sessionAal, hasVerifiedFactor, mfaRequired } = require('../mfa');
  const user = await auth.getAuthUser(session.access_token);
  if (mfaRequired({ aal: sessionAal(session.access_token), enrolled: hasVerifiedFactor(user) })) {
    const factor = (user.factors || []).find((f) => f && f.status === 'verified' && f.factor_type === 'totp')
      || (user.factors || []).find((f) => f && f.status === 'verified');
    const ticket = await _putPending('mfa', { access_token: session.access_token, factorId: factor && factor.id, reqHash: req.reqHash });
    return { step: 'mfa', ticket };
  }
  return _identified(user, req);
}

async function _identified(user, req) {
  const { upsertUser } = require('../conversationSync');
  const meta = user.user_metadata || {};
  const userId = await upsertUser(user.id, user.email, meta.full_name || meta.name || '');
  const session = await _putPending('session', { userId, reqHash: req.reqHash });
  if (!(await _allowedPlan(userId))) return { step: 'upgrade', session, email: user.email };
  return { step: 'consent', session, email: user.email };
}


router.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(O.protectedResourceMetadata(BASE));
});

router.get('/.well-known/oauth-authorization-server', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(O.authorizationServerMetadata(BASE));
});


router.post('/connector/register', jsonBody, async (req, res) => {
  _noStore(res);
  if (!(await _limit('connreg', req.ip, 30, 3600))) return res.status(429).json({ error: 'slow_down' });
  const v = O.validateRegistration(req.body);
  if (v.error) return res.status(400).json(v);
  try {
    const clientId = O.newClientId();
    await pool.query(
      'INSERT INTO connector_clients (client_id, client_name, redirect_uris) VALUES ($1, $2, $3)',
      [clientId, v.client.client_name, JSON.stringify(v.client.redirect_uris)]
    );
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: v.client.client_name,
      redirect_uris: v.client.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  } catch (e) {
    logger.warn('connector', `register failed: ${e.message}`);
    res.status(500).json({ error: 'server_error' });
  }
});


router.get('/connector/authorize', async (req, res) => {
  const nonce = _nonce();
  const q = req.query || {};
  const key = O.signingKey();
  if (!key) return _sendPage(res, 503, page.renderError({ nonce, message: 'Sign-in is unavailable right now. Try again later.' }), nonce);
  try {
    const client = await _client(String(q.client_id || ''));
    if (!client) return _sendPage(res, 400, page.renderError({ nonce, message: 'This connection request is not valid (unknown app). Start again from Claude.' }), nonce);
    let redirectUri = typeof q.redirect_uri === 'string' ? q.redirect_uri : '';
    if (!redirectUri && client.redirect_uris.length === 1) redirectUri = client.redirect_uris[0];
    if (!O.redirectMatches(client.redirect_uris, redirectUri)) {
      return _sendPage(res, 400, page.renderError({ nonce, message: 'This connection request is not valid (redirect). Start again from Claude.' }), nonce);
    }
    const state = typeof q.state === 'string' ? q.state.slice(0, 500) : '';
    const fail = (error, description) => res.redirect(302, O.clientRedirect(redirectUri, { error, error_description: description, state }));
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    if (!O.isValidChallenge(q.code_challenge, q.code_challenge_method)) return fail('invalid_request', 'PKCE with S256 is required');
    const scope = String(q.scope || O.SCOPE);
    if (!scope.split(/\s+/).includes(O.SCOPE)) return fail('invalid_scope', `scope must include ${O.SCOPE}`);

    const signed = O.signRequest({
      client_id: client.client_id, client_name: client.client_name,
      redirect_uri: redirectUri, code_challenge: q.code_challenge, state,
    }, key);
    _sendPage(res, 200, page.render({ nonce, state: { step: 'signin', req: signed, client: client.client_name } }), nonce);
  } catch (e) {
    logger.warn('connector', `authorize failed: ${e.message}`);
    _sendPage(res, 500, page.renderError({ nonce, message: 'Something went wrong. Try again from Claude.' }), nonce);
  }
});

// ── authorize: sign in with email + password ────────────────────────────────

router.post('/connector/authorize/password', jsonBody, async (req, res) => {
  _noStore(res);
  if (!_key(res)) return;
  const r = _req(req.body && req.body.req);
  if (!r) return res.status(400).json({ error: 'This sign-in page has expired. Start again from Claude.' });
  if (!(await _limit('connlogin', req.ip, 10, 600))) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
  const email = String((req.body && req.body.email) || '').trim().slice(0, 320);
  const password = String((req.body && req.body.password) || '');
  if (!email || !password) return res.status(400).json({ error: 'Enter your email and password.' });
  let session;
  try { session = await require('../auth').loginWithEmail(email, password); }
  catch { return res.status(401).json({ error: 'That email and password don’t match a QuickMind account.' }); }
  try { res.json(await _afterSignIn(session, r)); }
  catch (e) { logger.warn('connector', `sign-in step failed: ${e.message}`); res.status(500).json({ error: 'Something went wrong. Try again.' }); }
});


router.post('/connector/authorize/mfa', jsonBody, async (req, res) => {
  _noStore(res);
  if (!_key(res)) return;
  const r = _req(req.body && req.body.req);
  if (!r) return res.status(400).json({ error: 'This sign-in page has expired. Start again from Claude.' });
  const ticketId = req.body && req.body.ticket;
  if (!(await _limit('connmfa', String(ticketId || req.ip), 6, 600))) return res.status(429).json({ error: 'Too many attempts. Start again from Claude.' });
  const t = await _getPending(ticketId, 'mfa');
  if (!t || t.reqHash !== r.reqHash || !t.factorId) return res.status(400).json({ error: 'This sign-in has expired. Start again from Claude.' });
  const auth = require('../auth');
  let session;
  try {
    const ch = await auth.challengeFactor(t.access_token, t.factorId);
    session = await auth.verifyFactor(t.access_token, t.factorId, ch.id, String((req.body && req.body.code) || '').replace(/\s+/g, ''));
  } catch { return res.status(401).json({ error: 'That code isn’t right. Try the current one.' }); }
  await _getPending(ticketId, 'mfa', { take: true }).catch(() => {});
  try { res.json(await _identified(await auth.getAuthUser(session.access_token), r)); }
  catch (e) { logger.warn('connector', `mfa step failed: ${e.message}`); res.status(500).json({ error: 'Something went wrong. Try again.' }); }
});


router.get('/connector/authorize/google', async (req, res) => {
  const nonce = _nonce();
  const r = _req(req.query && req.query.req);
  if (!r) return _sendPage(res, 400, page.renderError({ nonce, message: 'This sign-in page has expired. Start again from Claude.' }), nonce);
  try {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const sid = await _putPending('google', { verifier, req: req.query.req });
    const { authConfig } = require('../authConfig');
    const back = `${BASE}/connector/authorize/google/return?sid=${encodeURIComponent(sid)}`;
    const u = new URL(`${authConfig().url.replace(/\/$/, '')}/auth/v1/authorize`);
    u.searchParams.set('provider', 'google');
    u.searchParams.set('redirect_to', back);
    u.searchParams.set('code_challenge', O.s256(verifier));
    u.searchParams.set('code_challenge_method', 's256');
    _noStore(res);
    res.redirect(302, u.toString());
  } catch (e) {
    logger.warn('connector', `google start failed: ${e.message}`);
    _sendPage(res, 500, page.renderError({ nonce, message: 'Google sign-in is unavailable right now. Use your email and password.' }), nonce);
  }
});

router.get('/connector/authorize/google/return', async (req, res) => {
  const nonce = _nonce();
  const g = await _getPending(req.query && req.query.sid, 'google', { take: true }).catch(() => null);
  const r = g && _req(g.req);
  if (!r) return _sendPage(res, 400, page.renderError({ nonce, message: 'This sign-in has expired. Start again from Claude.' }), nonce);
  const base = { req: g.req, client: r.client_name };
  if (!req.query.code) {
    return _sendPage(res, 200, page.render({ nonce, state: { ...base, step: 'signin', error: 'Google sign-in was cancelled.' } }), nonce);
  }
  try {
    const session = await require('../auth').exchangeCode(String(req.query.code), g.verifier);
    const next = await _afterSignIn(session, r);
    _sendPage(res, 200, page.render({ nonce, state: { ...base, ...next } }), nonce);
  } catch (e) {
    logger.warn('connector', `google return failed: ${e.message}`);
    _sendPage(res, 200, page.render({ nonce, state: { ...base, step: 'signin', error: 'Google sign-in didn’t finish. Try again, or use your email and password.' } }), nonce);
  }
});


router.post('/connector/authorize/consent', jsonBody, async (req, res) => {
  _noStore(res);
  if (!_key(res)) return;
  const r = _req(req.body && req.body.req);
  if (!r) return res.status(400).json({ error: 'This sign-in page has expired. Start again from Claude.' });
  const s = await _getPending(req.body && req.body.session, 'session', { take: true }).catch(() => null);
  if (!s || s.reqHash !== r.reqHash) return res.status(400).json({ error: 'This sign-in has expired. Start again from Claude.' });
  if (!(req.body && req.body.approve === true)) {
    return res.json({ redirect: O.clientRedirect(r.redirect_uri, { error: 'access_denied', state: r.state }) });
  }
  const categories = O.normalizeCategories(req.body.categories);
  if (!categories.length) return res.status(400).json({ error: 'Choose at least one thing to share.' });
  if (!(await _allowedPlan(s.userId))) return res.json({ step: 'upgrade', session: await _putPending('session', s) });
  try {
    const code = O.newSecret('code');
    await pool.query(
      `INSERT INTO connector_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, categories, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() + ($7 || ' seconds')::interval)`,
      [O.hashSecret(code), r.client_id, s.userId, r.redirect_uri, r.code_challenge, JSON.stringify(categories), String(O.CODE_TTL_S)]
    );
    logger.info('connector', `code issued for user ${s.userId} to ${r.client_name} (${categories.join(',')})`);
    res.json({ redirect: O.clientRedirect(r.redirect_uri, { code, state: r.state }) });
  } catch (e) {
    logger.warn('connector', `consent failed: ${e.message}`);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
});

// ── token ────────────────────────────────────────────────────────────────────

function _tokenError(res, status, error, description) {
  _noStore(res);
  return res.status(status).json({ error, error_description: description });
}

async function _issue(grantId) {
  const access = O.newSecret('access');
  const refresh = O.newSecret('refresh');
  await pool.query(
    `INSERT INTO connector_tokens (token_hash, grant_id, kind, expires_at) VALUES
       ($1, $3, 'access',  NOW() + ($4 || ' seconds')::interval),
       ($2, $3, 'refresh', NOW() + ($5 || ' seconds')::interval)`,
    [O.hashSecret(access), O.hashSecret(refresh), grantId, String(O.ACCESS_TTL_S), String(O.REFRESH_TTL_S)]
  );
  return { access_token: access, token_type: 'Bearer', expires_in: O.ACCESS_TTL_S, refresh_token: refresh, scope: O.SCOPE };
}

function _sweep() {
  if (Math.random() > 0.02) return;
  pool.query(`DELETE FROM connector_codes WHERE expires_at < NOW() - INTERVAL '1 day'`).catch(() => {});
  pool.query('DELETE FROM connector_pending WHERE expires_at < NOW()').catch(() => {});
  pool.query(`DELETE FROM connector_tokens WHERE expires_at < NOW() - INTERVAL '1 day'`).catch(() => {});
}

router.post('/connector/token', formBody, jsonBody, async (req, res) => {
  const b = req.body || {};
  const clientId = String(b.client_id || '');
  if (!(await _limit('conntoken', clientId || req.ip, 60, 60))) return _tokenError(res, 429, 'slow_down', 'Too many requests');
  try {
    _sweep();
    if (b.grant_type === 'authorization_code') {
      const code = String(b.code || '');
      const { rows } = await pool.query(
        `UPDATE connector_codes SET used_at = NOW()
         WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW()
         RETURNING client_id, user_id, redirect_uri, code_challenge, categories`,
        [O.hashSecret(code)]
      );
      const c = rows[0];
      if (!c) return _tokenError(res, 400, 'invalid_grant', 'The code is invalid, expired or already used');
      if (c.client_id !== clientId) return _tokenError(res, 400, 'invalid_grant', 'The code was issued to another client');
      if (String(b.redirect_uri || c.redirect_uri) !== c.redirect_uri) return _tokenError(res, 400, 'invalid_grant', 'redirect_uri does not match');
      if (!O.verifyPkce(String(b.code_verifier || ''), c.code_challenge)) return _tokenError(res, 400, 'invalid_grant', 'PKCE verification failed');
      if (!(await _allowedPlan(c.user_id))) return _tokenError(res, 400, 'invalid_grant', 'This account’s plan does not include QuickMind in Claude');
      const client = await _client(clientId);
      const { rows: g } = await pool.query(
        'INSERT INTO connector_grants (user_id, client_id, client_name, categories) VALUES ($1, $2, $3, $4) RETURNING id',
        [c.user_id, clientId, (client && client.client_name) || '', JSON.stringify(c.categories || [])]
      );
      pool.query('UPDATE connector_clients SET last_used_at = NOW() WHERE client_id = $1', [clientId]).catch(() => {});
      _noStore(res);
      return res.json(await _issue(g[0].id));
    }

    if (b.grant_type === 'refresh_token') {
      const hash = O.hashSecret(String(b.refresh_token || ''));
      const { rows } = await pool.query(
        `SELECT t.used_at, t.expires_at, g.id AS grant_id, g.user_id, g.client_id, g.revoked_at
         FROM connector_tokens t JOIN connector_grants g ON g.id = t.grant_id
         WHERE t.token_hash = $1 AND t.kind = 'refresh'`,
        [hash]
      );
      const t = rows[0];
      if (!t || t.revoked_at) return _tokenError(res, 400, 'invalid_grant', 'The refresh token is invalid');
      if (t.client_id !== clientId) return _tokenError(res, 400, 'invalid_grant', 'The refresh token belongs to another client');
      if (t.used_at) {
        await pool.query('UPDATE connector_grants SET revoked_at = NOW() WHERE id = $1', [t.grant_id]);
        logger.warn('connector', `refresh token reuse — grant ${t.grant_id} revoked`);
        return _tokenError(res, 400, 'invalid_grant', 'The refresh token was already used');
      }
      if (new Date(t.expires_at) < new Date()) return _tokenError(res, 400, 'invalid_grant', 'The refresh token expired');
      if (!(await _allowedPlan(t.user_id))) return _tokenError(res, 400, 'invalid_grant', 'This account’s plan does not include QuickMind in Claude');
      const claimed = await pool.query(`UPDATE connector_tokens SET used_at = NOW() WHERE token_hash = $1 AND used_at IS NULL RETURNING 1`, [hash]);
      if (!claimed.rows.length) return _tokenError(res, 400, 'invalid_grant', 'The refresh token was already used');
      _noStore(res);
      return res.json(await _issue(t.grant_id));
    }

    return _tokenError(res, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  } catch (e) {
    logger.warn('connector', `token failed: ${e.message}`);
    return _tokenError(res, 500, 'server_error', 'Try again');
  }
});

// ── revoke (RFC 7009) ────────────────────────────────────────────────────────

router.post('/connector/revoke', formBody, jsonBody, async (req, res) => {
  _noStore(res);
  const token = String((req.body && req.body.token) || '');
  try {
    if (token) {
      await pool.query(
        `UPDATE connector_grants SET revoked_at = NOW()
         WHERE revoked_at IS NULL AND id = (SELECT grant_id FROM connector_tokens WHERE token_hash = $1)`,
        [O.hashSecret(token)]
      );
    }
  } catch (e) { logger.warn('connector', `revoke failed: ${e.message}`); }
  res.status(200).end();
});


const api = express.Router();
api.use(require('../middleware/authenticate'));

async function _me(req) {
  const { upsertUser } = require('../conversationSync');
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

api.get('/grants', async (req, res, next) => {
  try {
    const userId = await _me(req);
    const { rows } = await pool.query(
      `SELECT id, client_name, categories, created_at, last_used_at FROM connector_grants
       WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 50`,
      [userId]
    );
    res.json({ grants: rows, url: O.resourceUrl(BASE) });
  } catch (e) { next(e); }
});

api.delete('/grants/:id', async (req, res, next) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Not found' });
    const userId = await _me(req);
    const { rowCount } = await pool.query(
      'UPDATE connector_grants SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [String(req.params.id || ''), userId]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = { router, api };
