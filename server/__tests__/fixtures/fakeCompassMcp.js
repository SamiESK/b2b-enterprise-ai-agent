'use strict';

/**
 * A stand-in for Compass (an enterprise customer's MCP server, 2026-11-05),
 * built from the connection sheet its developer sent, for tests only:
 *
 *   MCP URL     <base>/api/mcp, Streamable HTTP, stateless, JSON replies
 *   Sign-in     OAuth 2.1 with PKCE (S256); the client registers itself, no secret
 *   Discovery   <base>/.well-known/oauth-protected-resource/api/mcp
 *   Authorize   <base>/api/oauth/authorize
 *   Token       <base>/api/oauth/token
 *   Register    <base>/api/oauth/register
 *   Scope       compass.read
 *   Redirect    must be on localhost or 127.0.0.1
 *   Tools       describe, find, get, count (read-only)
 *   Notes       a default User-Agent gets a 403 (Cloudflare); an access token
 *               lasts an hour, a refresh token renews it
 *
 * What is not on the sheet is chosen to be strict: a refresh token works once
 * (rotated, reuse refused), and `resource` must name the MCP URL. The browser
 * step is automatic: GET the authorization URL and read the redirect.
 *
 * It is NOT Compass. A test passing here says QuickMind follows that sheet;
 * only a run against the real server says Compass agrees.
 */

const http = require('http');
const crypto = require('crypto');

const TOOLS = [
  { name: 'describe', description: 'The data map and example calls. Call first, with no arguments.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, $schema: 'http://json-schema.org/draft-07/schema#' },
    annotations: { readOnlyHint: true } },
  { name: 'find', description: 'Find facilities by name, city or status.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words to match' }, status: { type: ['string', 'null'], enum: ['open', 'closed'] }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['query'] },
    annotations: { readOnlyHint: true } },
  { name: 'get', description: 'One facility by id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: true } },
  { name: 'count', description: 'How many facilities match.',
    inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
    annotations: { readOnlyHint: true } },
];

function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
const token = () => b64url(crypto.randomBytes(24));

function startFakeCompass({ tools = TOOLS, accessTtlS = 3600, annotate = true, firewall = false } = {}) {
  const st = {
    clients: new Map(),      // client_id → { redirect_uris, client_name }
    codes: new Map(),        // code → { client_id, redirect_uri, challenge, scope, resource, used }
    access: new Map(),       // token → { client_id, expiresAt }
    refresh: new Map(),      // token → { client_id, used }
    counts: { register: 0, authorize: 0, code: 0, refresh: 0, refreshReused: 0, mcp: 0, uaRefused: 0, unauthorized: 0, calls: [] },
    lastAuthorizeQuery: null,
    lastRegistration: null,
    userAgents: [],
  };
  let base = '';

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; });
    req.on('end', () => resolve(d));
  });
  const isLoopback = (u) => { try { const x = new URL(u); return x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname); } catch { return false; } };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const ua = String(req.headers['user-agent'] || '');
    st.userAgents.push(ua);
    // Cloudflare in front of everything: fetch's and Python's defaults are refused.
    if (!ua || /^(node|undici|python-urllib)/i.test(ua)) { st.counts.uaRefused++; return json(res, 403, { error: 'blocked' }); }
    // firewall: a block on the caller itself (its address, say), whatever it
    // sends: every request gets the HTML page a firewall answers with.
    if (firewall) {
      st.counts.uaRefused++;
      res.writeHead(403, { 'content-type': 'text/html; charset=UTF-8' });
      return res.end('<!DOCTYPE html><html lang="en-US"><head><title>Attention Required! | Cloudflare</title></head>'
        + '<body><div id="cf-wrapper"><h1>Sorry, you have been blocked</h1><h2>You are unable to access compass.example</h2>'
        + '<p>This website is using a security service to protect itself from online attacks.</p></div></body></html>');
    }

    // Any /api/mcp* path is an MCP endpoint of its own (a second server for a test).
    const prm = /^\/\.well-known\/oauth-protected-resource(\/api\/mcp[\w-]*)$/.exec(url.pathname);
    if (req.method === 'GET' && prm) {
      return json(res, 200, { resource: `${base}${prm[1]}`, authorization_servers: [base], scopes_supported: ['compass.read'], bearer_methods_supported: ['header'] });
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/api/oauth/authorize`,
        token_endpoint: `${base}/api/oauth/token`,
        registration_endpoint: `${base}/api/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['compass.read'],
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/oauth/register') {
      const body = JSON.parse((await readBody(req)) || '{}');
      st.lastRegistration = body;
      const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (!uris.length || !uris.every(isLoopback)) return json(res, 400, { error: 'invalid_redirect_uri', error_description: 'Redirect URI must be on localhost or 127.0.0.1' });
      st.counts.register++;
      const id = `client-${token()}`;
      st.clients.set(id, { redirect_uris: uris, client_name: body.client_name });
      return json(res, 201, { client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: uris, client_name: body.client_name,
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
    }
    if (req.method === 'GET' && url.pathname === '/api/oauth/authorize') {
      st.counts.authorize++;
      const q = Object.fromEntries(url.searchParams);
      st.lastAuthorizeQuery = q;
      const c = st.clients.get(q.client_id);
      if (!c) return json(res, 400, { error: 'invalid_client' });
      if (!c.redirect_uris.includes(q.redirect_uri)) return json(res, 400, { error: 'invalid_request', error_description: 'redirect_uri not registered' });
      if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !q.code_challenge) return json(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' });
      if (!/^\/api\/mcp[\w-]*$/.test(new URL(q.resource || 'http://x/', base).pathname) || !String(q.resource).startsWith(base)) {
        return json(res, 400, { error: 'invalid_target', error_description: 'resource must be the MCP URL' });
      }
      if (!String(q.scope || '').split(/\s+/).includes('compass.read')) return json(res, 400, { error: 'invalid_scope' });
      // The person signs in to Compass here; in this stand-in, at once.
      const code = token();
      st.codes.set(code, { client_id: q.client_id, redirect_uri: q.redirect_uri, challenge: q.code_challenge, scope: 'compass.read', resource: q.resource, used: false });
      const to = new URL(q.redirect_uri);
      to.searchParams.set('code', code);
      if (q.state) to.searchParams.set('state', q.state);
      res.writeHead(302, { location: to.toString() });
      return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/api/oauth/token') {
      const p = new URLSearchParams(await readBody(req));
      const issue = (clientId) => {
        const a = token(); const r = token();
        st.access.set(a, { client_id: clientId, expiresAt: Date.now() + accessTtlS * 1000 });
        st.refresh.set(r, { client_id: clientId, used: false });
        return { access_token: a, refresh_token: r, token_type: 'Bearer', expires_in: accessTtlS, scope: 'compass.read' };
      };
      if (p.get('grant_type') === 'authorization_code') {
        const code = st.codes.get(p.get('code'));
        if (!code || code.used) return json(res, 400, { error: 'invalid_grant', error_description: 'code' });
        if (code.client_id !== p.get('client_id') || code.redirect_uri !== p.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant', error_description: 'client or redirect' });
        const challenge = b64url(crypto.createHash('sha256').update(String(p.get('code_verifier') || '')).digest());
        if (challenge !== code.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE' });
        if (p.get('resource') !== code.resource) return json(res, 400, { error: 'invalid_target' });
        code.used = true;
        st.counts.code++;
        return json(res, 200, issue(code.client_id));
      }
      if (p.get('grant_type') === 'refresh_token') {
        const r = st.refresh.get(p.get('refresh_token'));
        if (!r) return json(res, 400, { error: 'invalid_grant', error_description: 'unknown refresh token' });
        if (r.used) { st.counts.refreshReused++; return json(res, 400, { error: 'invalid_grant', error_description: 'refresh token reused' }); }
        if (r.client_id !== p.get('client_id')) return json(res, 400, { error: 'invalid_grant', error_description: 'client' });
        r.used = true;   // rotated: a refresh token works once
        st.counts.refresh++;
        return json(res, 200, issue(r.client_id));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }

    if (/^\/api\/mcp[\w-]*$/.test(url.pathname)) {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
      const auth = String(req.headers.authorization || '');
      const a = st.access.get(auth.replace(/^Bearer\s+/i, ''));
      if (!a || a.expiresAt <= Date.now()) {
        st.counts.unauthorized++;
        return json(res, 401, { error: 'invalid_token' }, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${url.pathname}"` });
      }
      st.counts.mcp++;
      const msg = JSON.parse((await readBody(req)) || '{}');
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }   // a notification
      const reply = (result) => json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize') {
        return reply({ protocolVersion: msg.params && msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'compass', version: '1.0.0' } });
      }
      if (msg.method === 'tools/list') {
        return reply({ tools: annotate ? tools : tools.map(({ annotations, ...t }) => t) });
      }
      if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params || {};
        st.counts.calls.push({ name, args });
        if (name === 'count') return reply({ content: [{ type: 'text', text: '183 facilities' }] });
        if (name === 'describe') return reply({ content: [{ type: 'text', text: 'Facilities: id, name, city, status. Example: find {"query":"Dubai"}' }] });
        if (name === 'find') return reply({ content: [{ type: 'text', text: JSON.stringify([{ id: 'F-7', name: 'Al Quoz Clinic', city: 'Dubai', status: 'open' }]) }] });
        if (name === 'get') return reply({ content: [{ type: 'text', text: JSON.stringify({ id: args && args.id, name: 'Al Quoz Clinic', beds: 40 }) }] });
        return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown tool' } });
      }
      return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    }
    return json(res, 404, { error: 'not_found' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        mcpUrl: `${base}/api/mcp`,
        state: st,
        /** Make every access token run out now. */
        expireAll() { for (const v of st.access.values()) v.expiresAt = Date.now() - 1; },
        /** The browser step: follow the authorization URL, return the redirect it lands on. */
        async approve(authorizeUrl) {
          const r = await fetch(authorizeUrl, { redirect: 'manual', headers: { 'user-agent': 'browser-test/1.0' } });
          const loc = r.headers.get('location');
          if (!loc) throw new Error(`no redirect (${r.status}): ${await r.text()}`);
          const u = new URL(loc);
          return { url: u, code: u.searchParams.get('code'), state: u.searchParams.get('state') };
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { startFakeCompass, TOOLS };
