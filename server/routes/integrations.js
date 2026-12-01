'use strict';

/**
 * routes/integrations.js — OAuth integration endpoints.
 *
 * GET  /api/integrations/auth-url/:provider  — generate auth URL + state
 * GET  /api/integrations/callback/:provider  — OAuth callback (browser)
 * POST /api/integrations/complete/:provider  — authenticated finalize (app-bound
 *                                              state)
 * GET  /api/integrations                     — list connected integrations
 * DELETE /api/integrations/:provider         — disconnect
 */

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

// Both Gmail thread routes need gmail.readonly, a RESTRICTED scope that is
// switched off (integrations/googleScopes.js). Answer before touching Google:
// the desktop catches any error from these and reads the thread off the screen
// instead (desktop/lib/pdfExtract.js), which is where it lands anyway.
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

// OAuth state store — one-time, Redis when available for multi-replica
// support, an in-memory Map for a single instance (integrations/oauthState.js).
const { generateState, consumeState } = require('../integrations/oauthState');

// Redirect-URI allowlist. App clients may request an APP-BOUND redirect instead
// of the shared server callback; anything not on this list is rejected (an
// open-redirect / token-hijack guard). The chosen value is pinned into the OAuth
// state and reused verbatim at token exchange (Google et al. REQUIRE the exchange
// redirect_uri to byte-match the auth request).
function allowedRedirectUris(cfg) {
  return [cfg.callbackUrl, ...APP_REDIRECT_URIS];
}
function isAllowedRedirectUri(cfg, uri) {
  return allowedRedirectUris(cfg).includes(uri);
}

// Exchange authorization code for tokens (standard flow), as `cfg` (a
// PROVIDERS entry, or for Microsoft 365 the company's own app's:
// companyMicrosoftApp.providerFor).
// `redirectUri` MUST equal the redirect_uri used in the auth request; callers
// pass the value stored in state. Defaults to cfg.callbackUrl (the web flow).
async function exchangeCode(cfg, code, codeVerifier, redirectUri) {
  const params = new URLSearchParams({
    grant_type:   'authorization_code',
    code,
    redirect_uri: redirectUri || cfg.callbackUrl,
    client_id:    cfg.clientId(),
    client_secret: cfg.clientSecret(),
  });
  // PKCE: include code_verifier so the server can verify the challenge
  if (codeVerifier) params.set('code_verifier', codeVerifier);

  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (cfg.jsonAccept) headers['Accept'] = 'application/json';

  // Notion uses HTTP Basic auth for token exchange
  if (cfg.basicAuth) {
    const cred = Buffer.from(`${cfg.clientId()}:${cfg.clientSecret()}`).toString('base64');
    headers['Authorization'] = `Basic ${cred}`;
    // Notion doesn't want client_id / client_secret in body when using Basic auth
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

// Persist tokens to user_integrations table. `extraMeta`: what else the row
// keeps (Microsoft 365: the company app the connection belongs to).
async function saveIntegration(userId, provider, tokenData, extraMeta = {}) {
  // Handle Slack's non-standard response shape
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

  // Extra provider-specific metadata (e.g. Salesforce instance URL)
  const metadata = {};
  if (tokenData.instance_url) metadata.instanceUrl = tokenData.instance_url; // Salesforce
  // Microsoft 365: which account, in which organization (ADR 0043). Connect
  // shows the address, and an admin's page counts the organization's people.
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

// ── GET /api/integrations/auth-url/:provider ──────────────────────────────────

router.get('/auth-url/:provider', authenticate, async (req, res, next) => {
  try {
    const { provider } = req.params;
    let cfg = PROVIDERS[provider];
    if (!cfg) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    // Microsoft 365 runs on the person's company's OWN app, on its own tenant
    // (companyMicrosoftApp.js, ADR 0043 addendum 2026-11-08). No company, or
    // no app set up: nothing to connect to, said in that person's words.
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

    // APP-BOUND ONLY. The client supplies its own redirect (desktop loopback,
    // mobile App Link / custom scheme), so the code returns to the app instance
    // that started the flow and is finalized via the authenticated POST
    // /complete, which checks the signed-in user owns the state.
    //
    // There is no default to the shared web callback any more (2026-10-05
    // security review, HIGH). That callback was unauthenticated and stored the
    // tokens for whoever CREATED the link: an attacker could request a Google
    // consent link from their own account, send it to a victim, and receive
    // the victim's Gmail/Drive tokens on the attacker's account. Nothing ties a
    // browser to a QuickMind account (there is no web login), so that flow
    // cannot be made safe; it is closed instead.
    if (req.query.redirect_uri === undefined) {
      return res.status(400).json({ error: 'Start connecting from the QuickMind app.', code: 'app_bound_required' });
    }
    const redirectUri = String(req.query.redirect_uri);
    if (!isAllowedRedirectUri(cfg, redirectUri) || redirectUri === cfg.callbackUrl) {
      return res.status(400).json({ error: 'redirect_uri is not allowed' });
    }
    // The one address the company's IT registered on its app.
    if (msApp && redirectUri !== companyMicrosoftApp.REDIRECT_URI) {
      return res.status(400).json({ error: 'redirect_uri is not allowed' });
    }

    // PKCE (Twitter/X): generate a code_verifier and derive the challenge
    let codeVerifier;
    const extras = { ...cfg.extras };
    if (cfg.pkce) {
      codeVerifier = crypto.randomBytes(32).toString('base64url');
      extras.code_challenge        = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      extras.code_challenge_method = 'S256';
    }

    // Pin the chosen redirect into state so /callback and /complete reuse the
    // exact value at token exchange.
    const stateExtra = { redirectUri };
    if (codeVerifier) stateExtra.codeVerifier = codeVerifier;
    // Which app this connection is being made with: /complete finishes it on
    // the same one, and the token is bound to it.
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

    // Trello uses a different flow — token comes back directly (implicit)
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

// ── GET /api/integrations/callback/:provider ─────────────────────────────────
// No authenticate middleware — a browser lands here after a provider redirect.
//
// IT NEVER EXCHANGES A CODE. It used to, storing the tokens under the user who
// created the link, which let an attacker attach a victim's Google account to
// their own (see /auth-url above). /auth-url no longer issues links to it; a
// stale or crafted link that still arrives here gets an explanation and the
// code is dropped unused.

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

  // Burn the state so the code cannot be finished anywhere else either.
  if (state) { try { await consumeState(state); } catch { /* already gone */ } }
  logger.warn('integrations', `${provider} code arrived on the retired web callback — not exchanged`);
  res.status(400).send(errorHtml('This link can\'t finish connecting. Open QuickMind and connect from Settings ▸ Connect.'));
});

// ── POST /api/integrations/complete/:provider — authenticated finalize ────────
//
// The SECURE app-client path. The initiating app instance received the OAuth
// code at its own app-bound redirect (quickmind://oauth-callback / loopback),
// then posts { state, code } here WITH its bearer token. We bind the save to the
// AUTHENTICATED caller: the token is only stored if the signed-in user is the
// same user who started the flow (state.userId). This closes the shared-callback
// hole where a victim's tokens could be saved under an attacker's account.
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

    // THE auth binding: the finalizing user must be the user who initiated the
    // flow. Without this, a phished victim completing consent against an
    // attacker-minted state would save tokens under the attacker's account.
    const userId = await resolveUserId(req);
    if (userId !== stateEntry.userId) {
      logger.warn('integrations', `complete/${provider} ownership mismatch: caller ${userId} != state ${stateEntry.userId}`);
      return res.status(403).json({ ok: false, error: 'State does not belong to the authenticated user' });
    }

    // Microsoft 365: the company's app the connect started on, still the
    // company's and still working (an admin may have changed it meanwhile).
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
      // A refused or expired secret is the company app's: its admins see it on
      // their card, and this person is told who can fix it.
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

// ── GET /api/integrations — list connected integrations ───────────────────────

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

    // Return metadata only — never expose tokens. `needsReconnect`: the grant
    // predates a permission QuickMind now asks for (Google gained drive.file
    // for Save to Drive) — the app shows Reconnect instead of silently failing.
    // Microsoft 365: a tenant may grant fewer permissions than were asked for.
    const { missingScopes } = require('../integrations/driveUpload');
    const { microsoftMissingPermissions } = require('../integrations/config');
    // Microsoft 365: a connection made with another app than the company's
    // current one (or with none left) cannot be renewed: Reconnect.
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
      // The connected account's address, where the provider tells us (Microsoft 365).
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

// ── DELETE /api/integrations/:provider — disconnect ───────────────────────────

router.delete('/:provider', authenticate, async (req, res, next) => {
  try {
    const { provider } = req.params;
    if (!PROVIDERS[provider]) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    const userId = await resolveUserId(req);

    // Take the grant back at the provider too (integrations/revoke.js), so it
    // leaves the user's Google Account "third-party access" list rather than
    // lingering there. The row goes first: disconnecting must not wait on, or
    // fail because of, the provider.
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

// ── POST /api/integrations/google/drive/save — a generated file into Drive ───
//
// The Save to Drive button on a file card. Body: { filename, mime, base64 }
// when the app holds the file's bytes (exactly what it shows), or { spec } for
// a card from history, which is rebuilt here the way Download rebuilds it.
// Always a user act; the voice path is the save_to_drive action (actions.js),
// which runs only after the user confirms its card.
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
      // The file as it was made (photos included) when it is still kept, else
      // rebuilt from the spec (generatedFiles.js). A big file's card sends
      // its spec, not its bytes: no request can carry more than 25 MB.
      const g = await require('../generatedFiles').fileFor(userId, b.spec);
      file = { filename: g.filename, mime: g.mime, buffer: g.buffer };
    } else {
      return res.status(400).json({ error: 'Send the file (base64) or its spec' });
    }

    const r = await uploadToDrive(token, file);
    if (!r.ok) {
      logger.warn('integrations', `Drive save failed for user ${userId}: ${r.reason || ''} ${r.error}`);
      const code = r.reconnect ? 'google_reconnect' : r.apiDisabled ? 'drive_api_disabled' : 'drive_failed';
      // 424 Failed Dependency, not 502: the API worked, Google refused. A 5xx
      // here reached the app as a bare "API error 502" instead of the reason
      // (seen live: "Drive API disabled" arrived as "API error 502").
      return res.status(r.reconnect ? 409 : 424).json({ error: r.error, code });
    }
    logger.info('integrations', `Drive save ok for user ${userId} (${file.buffer.length} bytes)`);
    res.json({ ok: true, id: r.id, name: r.name, link: r.link });
  } catch (err) {
    next(err);
  }
});

// ── GET /api/integrations/gmail/thread/:threadId — full thread via Gmail API ──
//
// Reads every message in a Gmail thread (including "clipped" ones) using the
// stored Google OAuth token.  Returns decoded plain-text bodies for all messages.

// Strip an HTML email body down to readable text. Marketing/newsletter/transactional
// emails are frequently HTML-ONLY (no text/plain alternative), so without this the
// body decodes to an empty string and we return just the headers.
function _htmlToText(html) {
  return String(html)
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')   // drop non-content blocks
    .replace(/<!--[\s\S]*?-->/g, ' ')                        // comments
    .replace(/<\/(p|div|tr|table|h[1-6]|li|ul|ol|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')                                // remaining tags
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
  // HTML-only emails have no text/plain part — decode the HTML and strip tags so we
  // still return the real body text instead of an empty string (the "email only
  // shows headers / didn't get the text I had to scroll for" bug).
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    try {
      const html = Buffer.from(payload.body.data, 'base64url').toString('utf8');
      return _htmlToText(html).slice(0, maxChars);
    } catch { return ''; }
  }
  if (Array.isArray(payload.parts)) {
    // Prefer the plain-text alternative, then the HTML alternative, then any part.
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

/** Decode a Gmail threads.get response into a clean JSON object. */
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

// ── GET /google/account — which Google account is connected? ─────────────────
// The desktop uses this to route Gmail-tab extraction: tab titles carry the
// signed-in address ("Subject - user@gmail.com - Gmail"), and fetching a
// thread from a DIFFERENT account's mailbox can only fail after burning two
// round-trips — so the client compares first and goes straight to on-screen
// extraction on mismatch. The address comes from Google's userinfo ONCE,
// then lives in user_integrations.metadata (no extra Google call per check).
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
    // OpenID userinfo, not Gmail users/getProfile: getProfile needs a Gmail READ
    // scope, and those are switched off (integrations/googleScopes.js). The
    // `email` scope the connect flow already asks for is enough here, and it is
    // the same address.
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

// GET /api/integrations/google/upcoming — the user's next meetings, for the
// desktop's menu bar menu (next meeting, its countdown, today's list).
// { connected:false } when Google is not connected (or its access was
// revoked): the menu then offers "Connect your calendar…". Cached per user for
// two minutes: the menu refreshes on a timer and on every open.
const UPCOMING_TTL_MS = 2 * 60 * 1000;
const _upcomingCache = new Map(); // userId → { at, body }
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
        // Access revoked or scope missing: the same as not connected, so the
        // menu can say so. Anything else is a failed read; the app keeps what
        // it had and asks again later.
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
    // Validate: thread IDs are alphanumeric, typically 16 chars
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
//
// Used when the tab URL is unavailable or lacks a thread ID.
// Searches Gmail for the most-recent thread matching the given subject line,
// then returns the full decoded thread — same shape as /gmail/thread/:id.

router.get('/gmail/thread-by-subject', authenticate, async (req, res, next) => {
  try {
    if (_gmailReadsOff(res)) return;
    const subject = (req.query.subject || '').trim();
    if (!subject) return res.status(400).json({ error: 'subject required' });

    const userId = await resolveUserId(req);
    const token  = await getToken(userId, 'google');
    if (!token) return res.status(403).json({ error: 'Google not connected' });

    // Search for threads with this exact subject, newest first
    const searchRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=1&q=${encodeURIComponent(`subject:"${subject}"`)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!searchRes.ok) return res.status(searchRes.status).json({ error: `Gmail search: ${searchRes.status}` });

    const searchData = await searchRes.json();
    const threads = searchData.threads || [];
    if (threads.length === 0) return res.json({ subject, messageCount: 0, messages: [] });

    // Fetch the full thread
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

// ── POST /api/integrations/actions/:provider/:action — execute a write action ──

router.post('/actions/:provider/:action', authenticate, async (req, res, next) => {
  try {
    const { provider, action } = req.params;
    if (!PROVIDERS[provider]) return res.status(404).json({ error: `Unknown provider: ${provider}` });

    const userId = await resolveUserId(req);
    const token  = await getToken(userId, provider);
    if (!token) return res.status(401).json({ error: `Not connected to ${provider} or token expired` });

    // The company a member belongs to (companyGate): where a OneDrive file goes
    // is named for their company's app, never decided by the payload. The
    // user, so a file to send or save is the one they made (generatedFiles.js).
    const result = await executeAction(provider, action, token, req.body || {}, { company: req.company || null, userId });
    // Invalidate the context cache so the next AI request fetches fresh data
    if (result.ok) invalidateCache(userId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
