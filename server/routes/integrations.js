'use strict';


const express      = require('express');
const crypto       = require('crypto');
const { pool }     = require('../db');
const authenticate = require('../middleware/authenticate');
const logger       = require('../logger');
const { PROVIDERS, APP_REDIRECT_URIS } = require('../integrations/config');
const { encrypt, isConfigured } = require('../integrations/crypto');
const { invalidateCache, getToken } = require('../integrations/dataFetchers');
const { executeAction } = require('../integrations/actions');
const { GOOGLE_RESTRICTED_READS } = require('../integrations/googleScopes');
const companyMicrosoftApp = require('../companyMicrosoftApp');

function _gmailReadsOff(res) {
  if (GOOGLE_RESTRICTED_READS) return false;
  res.status(403).json({ error: 'Reading Gmail is not enabled', code: 'gmail_read_disabled' });
  return true;
}

const router = express.Router();

// ── Helpers ───────────────────────────────────────────────────────────────────

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

const { generateState, consumeState } = require('../integrations/oauthState');

function allowedRedirectUris(cfg) {
  return [cfg.callbackUrl, ...APP_REDIRECT_URIS];
}
function isAllowedRedirectUri(cfg, uri) {
  return allowedRedirectUris(cfg).includes(uri);
}

async function exchangeCode(cfg, code, codeVerifier, redirectUri) {
  const params = new URLSearchParams({
    grant_type:   'authorization_code',
    code,
    redirect_uri: redirectUri || cfg.callbackUrl,
    client_id:    cfg.clientId(),
    client_secret: cfg.clientSecret(),
  });
  if (codeVerifier) params.set('code_verifier', codeVerifier);

  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (cfg.jsonAccept) headers['Accept'] = 'application/json';

  if (cfg.basicAuth) {
    const cred = Buffer.from(`${cfg.clientId()}:${cfg.clientSecret()}`).toString('base64');
    headers['Authorization'] = `Basic ${cred}`;
    params.delete('client_id');
    params.delete('client_secret');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  let res;
  try {
    res = await fetch(cfg.tokenUrl, {
      method:  'POST',
      headers,
      body:    params.toString(),
      signal:  controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Token exchange failed (${res.status}): ${text.slice(0, 200)}`);
  }

  const data = await res.json();
  return data;
}

async function saveIntegration(userId, provider, tokenData, extraMeta = {}) {
  let accessToken, refreshToken, expiresIn, scope;
  if (PROVIDERS[provider].slackFlow) {
    accessToken  = tokenData.access_token || tokenData.authed_user?.access_token;
    refreshToken = tokenData.refresh_token || null;
    expiresIn    = tokenData.expires_in || null;
    scope        = tokenData.scope || '';
  } else {
    accessToken  = tokenData.access_token;
    refreshToken = tokenData.refresh_token || null;
    expiresIn    = tokenData.expires_in || null;
    scope        = Array.isArray(tokenData.scope)
      ? tokenData.scope.join(' ')
      : (tokenData.scope || '');
  }

  if (!isConfigured()) {
    logger.error('integrations', 'INTEGRATION_ENCRYPTION_KEY is not set — refusing to store tokens in plaintext');
    throw new Error('Server misconfiguration: encryption key not set. Contact support.');
  }
  const encAccess  = encrypt(accessToken);
  const encRefresh = refreshToken ? encrypt(refreshToken) : null;
  const expiresAt  = expiresIn
    ? new Date(Date.now() + expiresIn * 1000).toISOString()
    : null;

  const metadata = {};
  if (tokenData.instance_url) metadata.instanceUrl = tokenData.instance_url;
  if (PROVIDERS[provider].accountFromIdToken) {
    const acct = require('../integrations/microsoftGraph').accountFromIdToken(tokenData.id_token);
    if (acct) metadata.account = acct;
  }
  Object.assign(metadata, extraMeta);

  await pool.query(
    `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, expires_at, scope, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, provider)
     DO UPDATE SET
       access_token  = EXCLUDED.access_token,
       refresh_token = EXCLUDED.refresh_token,
       expires_at    = EXCLUDED.expires_at,
       scope         = EXCLUDED.scope,
       metadata      = EXCLUDED.metadata,
       connected_at  = NOW(),
       updated_at    = NOW()`,
    [userId, provider, encAccess, encRefresh, expiresAt, scope, JSON.stringify(metadata)]
  );
}


router.get('/auth-url/:provider', authenticate, async (req, res, next) => {
  try {
    const { provider } = req.params;
    let cfg = PROVIDERS[provider];
    if (!cfg) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    let msApp = null;
    if (cfg.companyApp) {
      const r = await companyMicrosoftApp.forRequest(req);
      if (!r.ok) return res.status(r.status).json({ error: r.error, code: r.code });
      cfg = r.cfg;
      msApp = r.app;
    }

    const clientId = cfg.clientId();
    if (!clientId) {
      return res.status(503).json({ error: `${cfg.name || provider} isn’t available yet.`, code: 'provider_not_configured' });
    }

    const userId = await resolveUserId(req);

    if (req.query.redirect_uri === undefined) {
      return res.status(400).json({ error: 'Start connecting from the QuickMind app.', code: 'app_bound_required' });
    }
    const redirectUri = String(req.query.redirect_uri);
    if (!isAllowedRedirectUri(cfg, redirectUri) || redirectUri === cfg.callbackUrl) {
      return res.status(400).json({ error: 'redirect_uri is not allowed' });
    }
    if (msApp && redirectUri !== companyMicrosoftApp.REDIRECT_URI) {
      return res.status(400).json({ error: 'redirect_uri is not allowed' });
    }

    let codeVerifier;
    const extras = { ...cfg.extras };
    if (cfg.pkce) {
      codeVerifier = crypto.randomBytes(32).toString('base64url');
      extras.code_challenge        = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      extras.code_challenge_method = 'S256';
    }

    const stateExtra = { redirectUri };
    if (codeVerifier) stateExtra.codeVerifier = codeVerifier;
    if (msApp) stateExtra.app = { companyId: msApp.companyId, clientId: msApp.clientId, tenantId: msApp.tenantId };
    const state = await generateState(userId, provider, stateExtra);

    const params = new URLSearchParams({
      response_type: 'code',
      client_id:     clientId,
      redirect_uri:  redirectUri,
      scope:         cfg.scopes.join(' '),
      state,
      ...extras,
    });

    if (cfg.trelloFlow) {
      params.set('callback_method', 'fragment');
      params.set('return_url', redirectUri);
    }

    const authUrl = `${cfg.authUrl}?${params.toString()}`;
    res.json({ url: authUrl, state });
  } catch (err) {
    next(err);
  }
});


router.get('/callback/:provider', async (req, res) => {
  const { provider } = req.params;
  const { state, error, error_description } = req.query;

  const errorHtml = (msg) => `<!DOCTYPE html><html><head>
<meta charset="utf-8"><title>Connection Failed</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
       background:#0d0d0d;color:#fff;display:flex;align-items:center;
       justify-content:center;height:100vh;text-align:center}
  .card{background:#1a1a1a;border:1px solid #333;border-radius:16px;
        padding:48px 64px;max-width:420px}
  .icon{font-size:48px;margin-bottom:16px}
  h1{font-size:22px;font-weight:700;margin-bottom:8px}
  p{color:#888;font-size:14px}
</style></head><body>
<div class="card">
  <div class="icon">✗</div>
  <h1>Connection Failed</h1>
  <p>${msg}</p>
</div></body></html>`;

  const cfg = PROVIDERS[provider];
  if (!cfg) return res.status(400).send(errorHtml('Unknown provider.'));

  if (error) {
    logger.warn('integrations', `OAuth error for ${provider}: ${error} — ${error_description}`);
    const safeMsg = String(error_description || error).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return res.send(errorHtml(safeMsg));
  }

  if (state) { try { await consumeState(state); } catch { } }
  logger.warn('integrations', `${provider} code arrived on the retired web callback — not exchanged`);
  res.status(400).send(errorHtml('This link can\'t finish connecting. Open QuickMind and connect from Settings ▸ Connect.'));
});

router.post('/complete/:provider', authenticate, async (req, res, next) => {
  try {
    const { provider } = req.params;
    const cfg = PROVIDERS[provider];
    if (!cfg) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    const { state, code } = req.body || {};

    if (!state || !code) return res.status(400).json({ ok: false, error: 'Missing state or code' });

    const stateEntry = await consumeState(state);
    if (!stateEntry || stateEntry.provider !== provider) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired state' });
    }

    const userId = await resolveUserId(req);
    if (userId !== stateEntry.userId) {
      logger.warn('integrations', `complete/${provider} ownership mismatch: caller ${userId} != state ${stateEntry.userId}`);
      return res.status(403).json({ ok: false, error: 'State does not belong to the authenticated user' });
    }

    let exCfg = cfg;
    let extraMeta = {};
    if (cfg.companyApp) {
      const r = await companyMicrosoftApp.forRequest(req);
      if (!r.ok) return res.status(r.status).json({ ok: false, error: r.error, code: r.code });
      const was = stateEntry.app || {};
      if (r.app.clientId !== was.clientId || r.app.tenantId !== was.tenantId) {
        return res.status(409).json({ ok: false, error: 'Your organization’s Microsoft 365 setup changed while you were signing in. Connect again.', code: 'microsoft_changed' });
      }
      exCfg = r.cfg;
      extraMeta = { app: { clientId: r.app.clientId, tenantId: r.app.tenantId } };
    }

    try {
      const tokenData = await exchangeCode(exCfg, code, stateEntry.codeVerifier, stateEntry.redirectUri);
      await saveIntegration(stateEntry.userId, provider, tokenData, extraMeta);
      invalidateCache(stateEntry.userId);
      logger.info('integrations', `${provider} connected (complete) for user ${stateEntry.userId}`);
      return res.json({ ok: true, provider });
    } catch (err) {
      logger.error('integrations', `complete/${provider} exchange error: ${err.message}`);
      const appStatus = cfg.companyApp ? companyMicrosoftApp.appStatusOf(err.message) : null;
      if (appStatus) {
        await companyMicrosoftApp.markStatus(req.company && req.company.id, appStatus).catch(() => {});
        const admin = req.company && req.company.role === 'admin';
        return res.status(409).json({ ok: false, code: 'microsoft_needs_admin', error: admin
          ? 'Microsoft 365 needs attention: Admin › Data sources › Microsoft 365.'
          : 'Microsoft 365 needs attention from your admin. Ask them to check it in Admin › Data sources.' });
      }
      return res.status(502).json({ ok: false, error: 'Failed to complete authentication.' });
    }
  } catch (err) {
    next(err);
  }
});


router.get('/', authenticate, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);

    const result = await pool.query(
      `SELECT provider, scope, connected_at, updated_at, expires_at, metadata
       FROM user_integrations
       WHERE user_id = $1
       ORDER BY connected_at DESC`,
      [userId]
    );

    const { missingScopes } = require('../integrations/driveUpload');
    const { microsoftMissingPermissions } = require('../integrations/config');
    const msApp = result.rows.some((r) => r.provider === 'microsoft')
      ? await companyMicrosoftApp.appForUser(userId).catch(() => null) : null;
    const msBound = (r) => {
      const a = r.metadata && r.metadata.app;
      return !!(msApp && a && a.clientId === msApp.clientId && a.tenantId === msApp.tenantId);
    };
    const connected = result.rows.map(r => ({
      provider:    r.provider,
      name:        PROVIDERS[r.provider]?.name || r.provider,
      scope:       r.scope,
      connectedAt: r.connected_at,
      updatedAt:   r.updated_at,
      expiresAt:   r.expires_at,
      account:     (r.metadata && r.metadata.account && r.metadata.account.email) || undefined,
      needsReconnect: (r.provider === 'google' && !!r.scope
        && missingScopes(r.scope, PROVIDERS.google.scopes).length > 0)
        || (r.provider === 'microsoft' && ((!!r.scope && microsoftMissingPermissions(r.scope).length > 0) || !msBound(r))),
    }));

    res.json({ integrations: connected });
  } catch (err) {
    next(err);
  }
});


router.delete('/:provider', authenticate, async (req, res, next) => {
  try {
    const { provider } = req.params;
    if (!PROVIDERS[provider]) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    const userId = await resolveUserId(req);

    const { canRevoke, revokeGrant } = require('../integrations/revoke');
    let tokens = null;
    if (canRevoke(provider)) {
      try {
        const { rows } = await pool.query(
          'SELECT access_token, refresh_token FROM user_integrations WHERE user_id = $1 AND provider = $2',
          [userId, provider]
        );
        if (rows[0]) {
          const { decrypt } = require('../integrations/crypto');
          tokens = { accessToken: decrypt(rows[0].access_token), refreshToken: decrypt(rows[0].refresh_token) };
        }
      } catch (e) { logger.warn('integrations', `${provider} token read for revoke failed: ${e.message}`); }
    }

    await pool.query(
      'DELETE FROM user_integrations WHERE user_id = $1 AND provider = $2',
      [userId, provider]
    );

    invalidateCache(userId);
    let revoked = null;
    if (tokens) {
      const r = await revokeGrant(provider, tokens);
      revoked = r.ok;
      logger.info('integrations', `${provider} revoke at provider: ${r.ok ? 'ok' : 'failed'} (${r.status})`);
    }
    logger.info('integrations', `${provider} disconnected for user ${userId}`);
    res.json({ ok: true, revoked });
  } catch (err) {
    next(err);
  }
});

router.post('/google/drive/save', authenticate, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const { uploadToDrive, MAX_BYTES } = require('../integrations/driveUpload');
    const token = await getToken(userId, 'google');
    if (!token) return res.status(409).json({ error: 'Connect Google in Settings → Connect first', code: 'google_not_connected' });

    const b = req.body || {};
    let file = null;
    if (typeof b.base64 === 'string' && b.base64) {
      if (b.base64.length > Math.ceil(MAX_BYTES * 4 / 3) + 8) return res.status(413).json({ error: 'That file is too large to save to Drive from QuickMind' });
      file = { filename: b.filename, mime: b.mime, buffer: Buffer.from(b.base64, 'base64') };
    } else if (b.spec && typeof b.spec === 'object') {
      const g = await require('../generatedFiles').fileFor(userId, b.spec);
      file = { filename: g.filename, mime: g.mime, buffer: g.buffer };
    } else {
      return res.status(400).json({ error: 'Send the file (base64) or its spec' });
    }

    const r = await uploadToDrive(token, file);
    if (!r.ok) {
      logger.warn('integrations', `Drive save failed for user ${userId}: ${r.reason || ''} ${r.error}`);
      const code = r.reconnect ? 'google_reconnect' : r.apiDisabled ? 'drive_api_disabled' : 'drive_failed';
      return res.status(r.reconnect ? 409 : 424).json({ error: r.error, code });
    }
    logger.info('integrations', `Drive save ok for user ${userId} (${file.buffer.length} bytes)`);
    res.json({ ok: true, id: r.id, name: r.name, link: r.link });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/integrations/gmail/thread/:threadId — full thread via Gmail API ──

function _htmlToText(html) {
  return String(html)
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|tr|table|h[1-6]|li|ul|ol|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch { return ' '; } })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function _decodeBodyText(payload, maxChars = 8000) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    try {
      return Buffer.from(payload.body.data, 'base64url').toString('utf8').slice(0, maxChars);
    } catch { return ''; }
  }
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    try {
      const html = Buffer.from(payload.body.data, 'base64url').toString('utf8');
      return _htmlToText(html).slice(0, maxChars);
    } catch { return ''; }
  }
  if (Array.isArray(payload.parts)) {
    const plain = payload.parts.find(p => p.mimeType === 'text/plain');
    if (plain) { const t = _decodeBodyText(plain, maxChars); if (t) return t; }
    const html = payload.parts.find(p => p.mimeType === 'text/html');
    if (html) { const t = _decodeBodyText(html, maxChars); if (t) return t; }
    for (const part of payload.parts) {
      const text = _decodeBodyText(part, maxChars);
      if (text) return text;
    }
  }
  return '';
}

function _formatThread(thread) {
  const msgs = (thread.messages || []).map(msg => {
    const hdrs = msg.payload?.headers || [];
    const get  = (name) => hdrs.find(h => h.name === name)?.value || '';
    return {
      from:    get('From'),
      to:      get('To'),
      date:    get('Date'),
      subject: get('Subject'),
      body:    _decodeBodyText(msg.payload, 8000),
    };
  });
  return {
    subject:      msgs[0]?.subject || '(no subject)',
    messageCount: msgs.length,
    messages:     msgs,
  };
}

router.get('/google/account', authenticate, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const row = await pool.query(
      `SELECT metadata FROM user_integrations WHERE user_id = $1 AND provider = 'google'`, [userId]);
    if (!row.rows.length) return res.status(403).json({ error: 'Google not connected' });
    const cached = row.rows[0].metadata && row.rows[0].metadata.gmail_email;
    if (cached) return res.json({ email: cached });
    const token = await getToken(userId, 'google');
    if (!token) return res.status(403).json({ error: 'Google not connected' });
    const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo',
      { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return res.status(r.status).json({ error: `Google userinfo: ${r.status}` });
    const email = (await r.json()).email || null;
    if (email) {
      await pool.query(
        `UPDATE user_integrations SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('gmail_email', $2::text), updated_at = NOW()
         WHERE user_id = $1 AND provider = 'google'`, [userId, email]);
    }
    res.json({ email });
  } catch (err) { next(err); }
});

const UPCOMING_TTL_MS = 2 * 60 * 1000;
const _upcomingCache = new Map();
router.get('/google/upcoming', authenticate, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const hit = _upcomingCache.get(userId);
    if (hit && Date.now() - hit.at < UPCOMING_TTL_MS) return res.json(hit.body);
    const token = await getToken(userId, 'google');
    let body;
    if (!token) {
      body = { connected: false, meetings: [] };
    } else {
      const now = new Date();
      try {
        const items = await require('../integrations/googleTools').fetchCalendarItems(token, {
          timeMin: now.toISOString(),
          timeMax: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
        });
        body = { connected: true, meetings: require('../integrations/upcomingMeetings').upcomingFrom(items, { now }) };
      } catch (e) {
        if (e.status === 401 || e.status === 403) body = { connected: false, reconnect: true, meetings: [] };
        else return res.status(502).json({ error: 'Calendar unavailable' });
      }
    }
    if (_upcomingCache.size > 5000) _upcomingCache.clear();
    _upcomingCache.set(userId, { at: Date.now(), body });
    res.json(body);
  } catch (err) { next(err); }
});

router.get('/gmail/thread/:threadId', authenticate, async (req, res, next) => {
  try {
    if (_gmailReadsOff(res)) return;
    const { threadId } = req.params;
    if (!threadId || !/^[a-zA-Z0-9]{8,32}$/.test(threadId)) {
      return res.status(400).json({ error: 'Invalid thread ID' });
    }

    const userId = await resolveUserId(req);
    const token  = await getToken(userId, 'google');
    if (!token) return res.status(403).json({ error: 'Google not connected' });

    const gmailRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}?format=full`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!gmailRes.ok) {
      return res.status(gmailRes.status).json({ error: `Gmail API: ${gmailRes.status}` });
    }

    const thread = await gmailRes.json();
    res.json(_formatThread(thread));
  } catch (err) {
    next(err);
  }
});

// ── GET /api/integrations/gmail/thread-by-subject — search + fetch by subject ─

router.get('/gmail/thread-by-subject', authenticate, async (req, res, next) => {
  try {
    if (_gmailReadsOff(res)) return;
    const subject = (req.query.subject || '').trim();
    if (!subject) return res.status(400).json({ error: 'subject required' });

    const userId = await resolveUserId(req);
    const token  = await getToken(userId, 'google');
    if (!token) return res.status(403).json({ error: 'Google not connected' });

    const searchRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=1&q=${encodeURIComponent(`subject:"${subject}"`)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!searchRes.ok) return res.status(searchRes.status).json({ error: `Gmail search: ${searchRes.status}` });

    const searchData = await searchRes.json();
    const threads = searchData.threads || [];
    if (threads.length === 0) return res.json({ subject, messageCount: 0, messages: [] });

    const threadId = threads[0].id;
    const threadRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}?format=full`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!threadRes.ok) return res.status(threadRes.status).json({ error: `Gmail thread: ${threadRes.status}` });

    res.json(_formatThread(await threadRes.json()));
  } catch (err) {
    next(err);
  }
});


router.post('/actions/:provider/:action', authenticate, async (req, res, next) => {
  try {
    const { provider, action } = req.params;
    if (!PROVIDERS[provider]) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    const userId = await resolveUserId(req);
    const token  = await getToken(userId, provider);
    if (!token) return res.status(401).json({ error: `Not connected to ${provider} or token expired` });

    const result = await executeAction(provider, action, token, req.body || {}, { company: req.company || null, userId });
    if (result.ok) invalidateCache(userId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
