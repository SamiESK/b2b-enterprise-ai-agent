'use strict';


const crypto = require('crypto');

const SCOPE = 'quickmind.read';
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 60 * 24 * 60 * 60;
const CODE_TTL_S = 5 * 60;
const REQUEST_TTL_S = 30 * 60;
const PENDING_TTL_S = 10 * 60;

const CATEGORIES = Object.freeze(['meetings', 'memory', 'notes', 'commands']);

const FIXED_REDIRECTS = Object.freeze([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]);

const TRUSTED_HOSTS = Object.freeze([
  'chatgpt.com', 'chat.openai.com',
  'gemini.google.com',
]);

function _trustedHttps(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'https:' && TRUSTED_HOSTS.includes(u.hostname) && !u.port && !u.username && !u.password && !u.hash;
  } catch { return false; }
}

function _extraRedirects(env = process.env) {
  return String(env.CONNECTOR_EXTRA_REDIRECTS || '').split(',').map((s) => s.trim()).filter((s) => /^https:\/\//.test(s));
}

function _loopback(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && !u.username && !u.password && !u.hash ? u : null;
  } catch { return null; }
}

function isAllowedRedirect(uri, env) {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  if (FIXED_REDIRECTS.includes(uri) || _extraRedirects(env).includes(uri)) return true;
  return _trustedHttps(uri) || !!_loopback(uri);
}

function redirectMatches(registered, requested) {
  if (!Array.isArray(registered) || typeof requested !== 'string') return false;
  if (registered.includes(requested)) return true;
  const r = _loopback(requested);
  if (!r) return false;
  return registered.some((reg) => {
    const g = _loopback(reg);
    return !!g && g.hostname === r.hostname && g.pathname === r.pathname && g.search === r.search;
  });
}

function validateRegistration(body, env) {
  const b = body && typeof body === 'object' ? body : {};
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u) => typeof u === 'string') : [];
  if (!uris.length) return { error: 'invalid_redirect_uri', error_description: 'redirect_uris is required' };
  if (uris.length > 10) return { error: 'invalid_redirect_uri', error_description: 'too many redirect_uris' };
  const bad = uris.find((u) => !isAllowedRedirect(u, env));
  if (bad) return { error: 'invalid_redirect_uri', error_description: `redirect_uri not allowed: ${String(bad).slice(0, 120)}` };
  const method = b.token_endpoint_auth_method || 'none';
  if (method !== 'none') return { error: 'invalid_client_metadata', error_description: 'only public clients (token_endpoint_auth_method "none") are supported' };
  const grants = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code', 'refresh_token'];
  if (grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    return { error: 'invalid_client_metadata', error_description: 'unsupported grant_types' };
  }
  const name = String(b.client_name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80) || 'An AI app';
  return { client: { client_name: name, redirect_uris: uris } };
}

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9\-_]{43}$/;

function s256(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function isValidChallenge(challenge, method) {
  return method === 'S256' && typeof challenge === 'string' && CHALLENGE_RE.test(challenge);
}

function verifyPkce(verifier, challenge) {
  if (typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)) return false;
  const a = Buffer.from(s256(verifier));
  const b = Buffer.from(String(challenge || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const PREFIX = Object.freeze({ access: 'qmca_', refresh: 'qmcr_', code: 'qmcc_', client: 'qmcl_' });

function newSecret(kind) {
  return (PREFIX[kind] || '') + crypto.randomBytes(32).toString('base64url');
}

function hashSecret(s) {
  return crypto.createHash('sha256').update(String(s || '')).digest('hex');
}

function newClientId() {
  return PREFIX.client + crypto.randomBytes(16).toString('base64url');
}


function signingKey(env = process.env) {
  const k = env.INTEGRATION_ENCRYPTION_KEY;
  if (!k || k.length < 32) return null;
  return crypto.createHash('sha256').update('quickmind-connector-authorize:' + k).digest();
}

function signRequest(params, key, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...params, exp: Math.floor(now / 1000) + REQUEST_TTL_S })).toString('base64url');
  const mac = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifyRequest(token, key, now = Date.now()) {
  if (!key || typeof token !== 'string' || token.length > 4000) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = Buffer.from(crypto.createHmac('sha256', key).update(body).digest('base64url'));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!p || typeof p.exp !== 'number' || p.exp * 1000 < now) return null;
  return p;
}

function resourceUrl(base) { return `${base}/mcp`; }

function protectedResourceMetadata(base) {
  return {
    resource: resourceUrl(base),
    authorization_servers: [base],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'QuickMind',
    resource_documentation: 'https://tryquickmind.com',
  };
}

function authorizationServerMetadata(base) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/connector/authorize`,
    token_endpoint: `${base}/connector/token`,
    registration_endpoint: `${base}/connector/register`,
    revocation_endpoint: `${base}/connector/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
  };
}

function wwwAuthenticate(base, error) {
  const meta = `${base}/.well-known/oauth-protected-resource/mcp`;
  return `Bearer resource_metadata="${meta}", scope="${SCOPE}"${error ? `, error="${error}"` : ''}`;
}

function normalizeCategories(v) {
  if (!Array.isArray(v)) return [];
  const on = new Set(v);
  return CATEGORIES.filter((c) => on.has(c));
}

function clientRedirect(redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  return u.toString();
}

module.exports = {
  TRUSTED_HOSTS,
  SCOPE, ACCESS_TTL_S, REFRESH_TTL_S, CODE_TTL_S, REQUEST_TTL_S, PENDING_TTL_S, CATEGORIES, FIXED_REDIRECTS,
  isAllowedRedirect, redirectMatches, validateRegistration,
  s256, isValidChallenge, verifyPkce,
  newSecret, hashSecret, newClientId,
  signingKey, signRequest, verifyRequest,
  resourceUrl, protectedResourceMetadata, authorizationServerMetadata, wwwAuthenticate,
  normalizeCategories, clientRedirect,
};
