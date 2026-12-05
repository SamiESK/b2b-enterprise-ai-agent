'use strict';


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

const USER_AGENT = 'QuickMind-MCP/1.0';
function mcpFetch(input, init = {}) {
  const headers = {};
  try { for (const [k, v] of new Headers(init.headers || {}).entries()) headers[k] = v; } catch { }
  if (!headers['user-agent']) headers['user-agent'] = USER_AGENT;
  return safeFetch(input, { ...init, headers });
}

function authorize(provider, opts) {
  return mcpAuthorize(provider, { ...opts, fetchFn: mcpFetch });
}

function refreshWith({ discovery, clientInformation, refreshToken }) {
  const d = discovery || {};
  const metadata = d.authorizationServerMetadata || undefined;
  const resource = d.resourceMetadata && d.resourceMetadata.resource ? new URL(d.resourceMetadata.resource) : undefined;
  return refreshAuthorization(d.authorizationServerUrl || (metadata && metadata.issuer), {
    metadata, clientInformation, refreshToken, resource, fetchFn: mcpFetch,
  });
}

async function openSession(provider, serverUrl, { limit = null, signal = null } = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider, fetch: limit ? limit(mcpFetch) : mcpFetch });
  const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION }, { capabilities: {} });
  await client.connect(transport, signal ? { signal } : undefined);
  return { client, transport };
}


async function _loadRow(serverId, userId) {
  const { rows } = await pool.query(
    `SELECT * FROM user_mcp_servers WHERE id = $1 AND user_id = $2`,
    [serverId, userId]
  );
  return rows[0] || null;
}

class DbOAuthClientProvider {
  constructor({ serverId, userId, state, redirectUri }) {
    this.serverId = serverId;
    this.userId = userId;
    this._csrf = state || null;
    this.redirectUri = redirectUri;
    this.capturedAuthorizationUrl = null;
  }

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
      token_endpoint_auth_method: 'none',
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

  redirectToAuthorization(authorizationUrl) {
    this.capturedAuthorizationUrl = authorizationUrl;
  }

  async saveCodeVerifier(codeVerifier) {
    if (this._csrf) await attachCodeVerifier(this._csrf, codeVerifier);
  }

  async codeVerifier() {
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
        response_types_supported: ['code'],
      },
    };
  }
}


async function startMcpOAuth({ serverId, userId, serverUrl, redirectUri }) {
  const state = generateMcpState(userId, serverId, redirectUri);
  const provider = new DbOAuthClientProvider({ serverId, userId, state, redirectUri });
  const result = await authorize(provider, { serverUrl });
  if (result !== 'REDIRECT' || !provider.capturedAuthorizationUrl) {
    return { authorizeUrl: null, state: null, alreadyAuthorized: result === 'AUTHORIZED' };
  }
  return { authorizeUrl: provider.capturedAuthorizationUrl.toString(), state };
}

async function completeMcpOAuth({ serverId, userId, serverUrl, code, codeVerifier, redirectUri }) {
  const provider = new DbOAuthClientProvider({ serverId, userId, state: null, redirectUri });
  provider._codeVerifier = codeVerifier;
  const result = await authorize(provider, { serverUrl, authorizationCode: code });
  if (result !== 'AUTHORIZED') {
    throw new Error(`MCP authorization did not complete (${result})`);
  }
}

const _LOOPBACK = APP_REDIRECT_URIS.find((u) => u.startsWith('http://127.0.0.1')) || APP_REDIRECT_URIS[0];
async function _connect(row) {
  const provider = new DbOAuthClientProvider({ serverId: row.id, userId: row.user_id, state: null, redirectUri: _LOOPBACK });
  return openSession(provider, row.server_url);
}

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
    try { await transport?.close(); } catch { }
  }
}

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
    try { await transport?.close(); } catch { }
  }
}

module.exports = { startMcpOAuth, completeMcpOAuth, refreshMcpTools, callMcpTool, authorize, openSession, refreshWith, mcpFetch, USER_AGENT };
