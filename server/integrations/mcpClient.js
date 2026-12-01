'use strict';

/**
 * integrations/mcpClient.js — QuickMind as an MCP (Model Context Protocol)
 * client (ADR 0011).
 *
 * One user_mcp_servers row = one MCP server a user added. This module:
 *  - runs the OAuth 2.1 + dynamic-client-registration flow against it via
 *    the official @modelcontextprotocol/sdk (never hand-rolled — RFC 8414 /
 *    RFC 7591 / PKCE are easy to get subtly wrong)
 *  - connects over Streamable HTTP and lists/calls its tools
 *
 * A DbOAuthClientProvider backs the SDK's OAuthClientProvider interface
 * directly against the row — tokens and the dynamically-registered client
 * credentials persist there (encrypted via integrations/crypto.js), so a
 * later call (token refresh before a tools/call, e.g.) needs no separate
 * in-memory session.
 */

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { auth: mcpAuthorize, refreshAuthorization } = require('@modelcontextprotocol/sdk/client/auth.js');
const { pool } = require('../db');
const { encrypt, decrypt, isConfigured } = require('./crypto');
const { generateMcpState, attachCodeVerifier } = require('./mcpAuth');
const { safeFetch } = require('../safeFetch');
const { APP_REDIRECT_URIS } = require('./config');
const logger = require('../logger');

const CLIENT_NAME = 'QuickMind';
const CLIENT_VERSION = '1.0.0';

// ── Every request to an MCP server ──────────────────────────────────────────
// safeFetch (SSRF, safeFetch.js), and a name of our own. Fetch's default
// User-Agent is what a server behind Cloudflare refuses: Compass, an
// enterprise customer's facility data, answers Python's with a 403, "any
// custom name works" (its developer, 2026-11-05).
const USER_AGENT = 'QuickMind-MCP/1.0';
function mcpFetch(input, init = {}) {
  const headers = {};
  try { for (const [k, v] of new Headers(init.headers || {}).entries()) headers[k] = v; } catch { /* no headers given */ }
  if (!headers['user-agent']) headers['user-agent'] = USER_AGENT;
  return safeFetch(input, { ...init, headers });
}

/** OAuth with an MCP server: discovery, registration, the code, a refresh. The
 *  one place the SDK's auth() is called, for a person's servers and an
 *  organization's (companyMcp.js) alike. */
function authorize(provider, opts) {
  return mcpAuthorize(provider, { ...opts, fetchFn: mcpFetch });
}

/**
 * Trade a refresh token for new tokens, at the token endpoint the discovery
 * state names. For a caller that renews before a token runs out, under its own
 * lock (companyMcp.js: one sign-in shared by a whole organization must never be
 * renewed twice at once, or a server that rotates refresh tokens drops it).
 * @param {{ discovery: object, clientInformation: object, refreshToken: string }} p
 */
function refreshWith({ discovery, clientInformation, refreshToken }) {
  const d = discovery || {};
  const metadata = d.authorizationServerMetadata || undefined;
  const resource = d.resourceMetadata && d.resourceMetadata.resource ? new URL(d.resourceMetadata.resource) : undefined;
  return refreshAuthorization(d.authorizationServerUrl || (metadata && metadata.issuer), {
    metadata, clientInformation, refreshToken, resource, fetchFn: mcpFetch,
  });
}

/** A connected client for one server. The one place a transport is made. */
async function openSession(provider, serverUrl) {
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider, fetch: mcpFetch });
  const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

// ── DB row <-> encrypted columns ───────────────────────────────────────────

async function _loadRow(serverId, userId) {
  const { rows } = await pool.query(
    `SELECT * FROM user_mcp_servers WHERE id = $1 AND user_id = $2`,
    [serverId, userId]
  );
  return rows[0] || null;
}

/**
 * DbOAuthClientProvider — one instance per (server row) OAuth attempt.
 * `state` is the mcpAuth CSRF token for THIS attempt; it's threaded through
 * so saveCodeVerifier() can attach the PKCE verifier to that same state
 * entry (the SDK generates the verifier internally during
 * startAuthorization() and hands it to us here to persist).
 */
class DbOAuthClientProvider {
  constructor({ serverId, userId, state, redirectUri }) {
    this.serverId = serverId;
    this.userId = userId;
    this._csrf = state || null;
    this.redirectUri = redirectUri;
    this.capturedAuthorizationUrl = null;
  }

  // The SDK CALLS provider.state() (auth.js: `provider.state ? await
  // provider.state() : undefined`). It was a string property here: auth()
  // threw "provider.state is not a function" before any browser opened, so no
  // MCP server could be added with SDK 1.30, and the state never reached the
  // authorization URL the desktop's loopback matches on.
  state() { return this._csrf || undefined; }

  get redirectUrl() {
    return this.redirectUri;
  }

  get clientMetadata() {
    return {
      redirect_uris: [this.redirectUri],
      client_name: CLIENT_NAME,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none', // public client — PKCE carries proof of possession
    };
  }

  async clientInformation() {
    const row = await _loadRow(this.serverId, this.userId);
    if (!row || !row.oauth_client_id) return undefined;
    return {
      client_id: row.oauth_client_id,
      client_secret: row.oauth_client_secret ? decrypt(row.oauth_client_secret) : undefined,
    };
  }

  async saveClientInformation(info) {
    await pool.query(
      `UPDATE user_mcp_servers SET oauth_client_id = $3, oauth_client_secret = $4, updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [this.serverId, this.userId, info.client_id, info.client_secret ? encrypt(info.client_secret) : null]
    );
  }

  async tokens() {
    const row = await _loadRow(this.serverId, this.userId);
    if (!row || !row.access_token) return undefined;
    const accessToken = decrypt(row.access_token);
    if (!accessToken) return undefined;
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: row.refresh_token ? decrypt(row.refresh_token) : undefined,
      scope: row.scope || undefined,
    };
  }

  async saveTokens(tokens) {
    if (!isConfigured()) {
      logger.error('mcp', 'INTEGRATION_ENCRYPTION_KEY is not set — refusing to store MCP tokens in plaintext');
      throw new Error('Server misconfiguration: encryption key not set. Contact support.');
    }
    const expiresAt = tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null;
    await pool.query(
      `UPDATE user_mcp_servers
       SET access_token = $3, refresh_token = COALESCE($4, refresh_token), expires_at = $5, scope = $6,
           status = 'connected', last_error = NULL, updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [
        this.serverId, this.userId,
        encrypt(tokens.access_token),
        tokens.refresh_token ? encrypt(tokens.refresh_token) : null,
        expiresAt,
        tokens.scope || null,
      ]
    );
  }

  // Invoked mid-flow by startAuthorization() with the URL the user must
  // visit. There is no browser here — this is a server-side API call — so
  // "redirect" just means "hand the URL back to the caller" via this capture.
  redirectToAuthorization(authorizationUrl) {
    this.capturedAuthorizationUrl = authorizationUrl;
  }

  async saveCodeVerifier(codeVerifier) {
    if (this._csrf) await attachCodeVerifier(this._csrf, codeVerifier);
  }

  async codeVerifier() {
    // Only needed mid-exchange, when the caller already pulled the verifier
    // out of mcpAuth's consumeMcpState() and should pass it in directly —
    // see completeMcpOAuth() below, which bypasses this by constructing a
    // provider that already carries it.
    if (this._codeVerifier) return this._codeVerifier;
    throw new Error('No PKCE code_verifier available for this provider instance');
  }

  async saveDiscoveryState(discovery) {
    await pool.query(
      `UPDATE user_mcp_servers
       SET authorization_endpoint = $3, token_endpoint = $4, registration_endpoint = $5, updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [
        this.serverId, this.userId,
        discovery.authorizationServerMetadata?.authorization_endpoint || null,
        discovery.authorizationServerMetadata?.token_endpoint || null,
        discovery.authorizationServerMetadata?.registration_endpoint || null,
      ]
    );
  }

  async discoveryState() {
    const row = await _loadRow(this.serverId, this.userId);
    if (!row || !row.token_endpoint) return undefined;
    return {
      authorizationServerUrl: row.authorization_endpoint || row.server_url,
      authorizationServerMetadata: {
        authorization_endpoint: row.authorization_endpoint,
        token_endpoint: row.token_endpoint,
        registration_endpoint: row.registration_endpoint,
        // Only these three columns are kept, and the SDK's startAuthorization
        // reads this list (a TypeError without it, on adding a server again).
        // A server this flow signed in to supports the code flow.
        response_types_supported: ['code'],
      },
    };
  }
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Start the OAuth flow for a newly-added server: discovery + dynamic client
 * registration (if not already registered) + build the authorization URL.
 * Returns { authorizeUrl, state } — the caller hands authorizeUrl to the
 * client to open, and returns state so the desktop app can round-trip it
 * back through POST /api/mcp/oauth/complete.
 */
async function startMcpOAuth({ serverId, userId, serverUrl, redirectUri }) {
  const state = generateMcpState(userId, serverId, redirectUri);
  const provider = new DbOAuthClientProvider({ serverId, userId, state, redirectUri });
  // Every request in the flow goes through safeFetch (mcpFetch): the server's
  // metadata names the token and registration endpoints, so those URLs are not
  // even the user's choice (SSRF, see safeFetch.js).
  const result = await authorize(provider, { serverUrl });
  if (result !== 'REDIRECT' || !provider.capturedAuthorizationUrl) {
    // Some servers may not require interactive auth at all (rare, but the
    // SDK models it) — nothing to do, tokens are already usable.
    return { authorizeUrl: null, state: null, alreadyAuthorized: result === 'AUTHORIZED' };
  }
  return { authorizeUrl: provider.capturedAuthorizationUrl.toString(), state };
}

/**
 * Finish the OAuth flow after the user authorized in a browser and the
 * desktop app posted the code back. `codeVerifier` and `serverId`/`userId`
 * come from mcpAuth.consumeMcpState() — the caller (routes/mcp.js) already
 * verified state.userId === the authenticated caller before reaching here.
 */
async function completeMcpOAuth({ serverId, userId, serverUrl, code, codeVerifier, redirectUri }) {
  const provider = new DbOAuthClientProvider({ serverId, userId, state: null, redirectUri });
  provider._codeVerifier = codeVerifier;
  const result = await authorize(provider, { serverUrl, authorizationCode: code });
  if (result !== 'AUTHORIZED') {
    throw new Error(`MCP authorization did not complete (${result})`);
  }
}

/** Open a short-lived MCP connection against a connected server row. */
// A provider with no redirect URL is a client-credentials one to the SDK: on a
// 401 (an access token past its hour) auth() asked it for a client-credentials
// token instead of trying the refresh token, threw, and the server was dead
// until removed and added again. With one, the refresh token is used. The URL
// only matters if a new sign-in starts, which a tool call never completes.
const _LOOPBACK = APP_REDIRECT_URIS.find((u) => u.startsWith('http://127.0.0.1')) || APP_REDIRECT_URIS[0];
async function _connect(row) {
  const provider = new DbOAuthClientProvider({ serverId: row.id, userId: row.user_id, state: null, redirectUri: _LOOPBACK });
  return openSession(provider, row.server_url);
}

/** List tools, cache them on the row, return the list. Never throws — marks the row 'error' and returns []. */
async function refreshMcpTools(row) {
  let client, transport;
  try {
    ({ client, transport } = await _connect(row));
    const { tools } = await client.listTools();
    await pool.query(
      `UPDATE user_mcp_servers SET tools_cache = $2, tools_cached_at = NOW(), status = 'connected', last_error = NULL, updated_at = NOW()
       WHERE id = $1`,
      [row.id, JSON.stringify(tools || [])]
    );
    return tools || [];
  } catch (e) {
    logger.warn('mcp', `refreshMcpTools(${row.id}) failed: ${e.message}`);
    await pool.query(
      `UPDATE user_mcp_servers SET status = 'error', last_error = $2, updated_at = NOW() WHERE id = $1`,
      [row.id, String(e.message || e).slice(0, 500)]
    );
    return [];
  } finally {
    try { await transport?.close(); } catch { /* best-effort */ }
  }
}

/**
 * Call a tool. Only ever invoked from the confirm-first execution route
 * (POST /api/mcp/servers/:id/tools/call) — never auto-triggered.
 * Returns { ok, result } / { ok: false, error } — never throws.
 */
async function callMcpTool(row, toolName, args) {
  let client, transport;
  try {
    ({ client, transport } = await _connect(row));
    const result = await client.callTool({ name: toolName, arguments: args || {} });
    return { ok: true, result };
  } catch (e) {
    logger.warn('mcp', `callMcpTool(${row.id}, ${toolName}) failed: ${e.message}`);
    return { ok: false, error: e.message };
  } finally {
    try { await transport?.close(); } catch { /* best-effort */ }
  }
}

module.exports = { startMcpOAuth, completeMcpOAuth, refreshMcpTools, callMcpTool, authorize, openSession, refreshWith, mcpFetch, USER_AGENT };
