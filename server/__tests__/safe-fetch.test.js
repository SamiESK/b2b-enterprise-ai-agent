import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dns = require('dns');
const { isBlockedAddress, checkUrl, safeFetch, _makeSafeFetch, BlockedUrlError, MAX_REDIRECTS } = require('../safeFetch');

/**
 * SSRF (2026-10-05 review): a user-added MCP server made the API fetch URLs
 * the user, or that server's metadata, chose — including this machine's own
 * services and the EC2 metadata endpoint that hands out AWS credentials.
 * safeFetch allows https to public addresses only, checked at connect time,
 * and re-checks every redirect.
 */
describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.1.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fd00::1', 'fd00:ec2::254', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1',
    'not-an-ip', '',
  ])('blocks %s', (ip) => { expect(isBlockedAddress(ip)).toBe(true); });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'allows public %s', (ip) => { expect(isBlockedAddress(ip)).toBe(false); });
});

describe('checkUrl', () => {
  it.each([
    'http://example.com/mcp', 'https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data',
    'https://localhost:5000/', 'https://metadata.google.internal/', 'https://user:pw@example.com/', 'ftp://example.com', 'nonsense',
  ])('refuses %s', (u) => { expect(() => checkUrl(u)).toThrow(BlockedUrlError); });

  it('accepts a public https URL', () => {
    expect(checkUrl('https://mcp.example.com/mcp').hostname).toBe('mcp.example.com');
  });
});

describe('safeFetch refuses a name that RESOLVES to a private address (checked at connect time)', () => {
  const orig = dns.lookup;
  afterEach(() => { dns.lookup = orig; });

  it('rejects with BlockedUrlError as the cause', async () => {
    dns.lookup = (host, opts, cb) => (host === 'rebind.test'
      ? cb(null, [{ address: '169.254.169.254', family: 4 }])
      : orig(host, opts, cb));
    const err = await safeFetch('https://rebind.test/latest/meta-data').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.cause).toBeInstanceOf(BlockedUrlError);
  });
});

describe('redirects are followed by hand and every hop is checked', () => {
  const resp = (status, location) => ({
    status,
    headers: { get: (k) => (k.toLowerCase() === 'location' ? location : null) },
    body: { cancel: async () => {} },
  });

  it('refuses a redirect to the metadata service', async () => {
    const calls = [];
    const f = _makeSafeFetch(async (url, opts) => { calls.push([url, opts.redirect]); return resp(302, 'https://169.254.169.254/latest'); });
    await expect(f('https://mcp.example.com/')).rejects.toThrow(BlockedUrlError);
    expect(calls).toEqual([['https://mcp.example.com/', 'manual']]);
  });

  it('refuses a downgrade to http', async () => {
    const f = _makeSafeFetch(async () => resp(301, 'http://mcp.example.com/'));
    await expect(f('https://mcp.example.com/')).rejects.toThrow(/only https/);
  });

  it('follows a public redirect, turning a 303 into a GET without a body', async () => {
    const seen = [];
    const f = _makeSafeFetch(async (url, opts) => {
      seen.push([url, opts.method, opts.body]);
      return seen.length === 1 ? resp(303, '/next') : resp(200, null);
    });
    const r = await f('https://mcp.example.com/start', { method: 'POST', body: 'x' });
    expect(r.status).toBe(200);
    expect(seen).toEqual([['https://mcp.example.com/start', 'POST', 'x'], ['https://mcp.example.com/next', 'GET', undefined]]);
  });

  it('stops after MAX_REDIRECTS', async () => {
    const f = _makeSafeFetch(async () => resp(307, 'https://mcp.example.com/again'));
    await expect(f('https://mcp.example.com/')).rejects.toThrow(/too many redirects/);
    expect(MAX_REDIRECTS).toBe(5);
  });
});

describe('wiring: every MCP request goes through safeFetch', () => {
  const client = readFileSync(path.join(ROOT, 'integrations/mcpClient.js'), 'utf8');
  const routes = readFileSync(path.join(ROOT, 'routes/mcp.js'), 'utf8');

  it('the SDK\'s auth() and the transport each run in ONE place, on mcpFetch, which is safeFetch', () => {
    // One authorize() and one openSession() serve a person's servers and an
    // organization's (companyMcp.js, ADR 0040) alike. mcpFetch only adds a
    // User-Agent (Cloudflare refuses fetch's default) and calls safeFetch.
    expect(client).toMatch(/function mcpFetch\(input, init = \{\}\) \{[\s\S]{0,400}?return safeFetch\(input, \{ \.\.\.init, headers \}\);/);
    expect(client).toMatch(/return mcpAuthorize\(provider, \{ \.\.\.opts, fetchFn: mcpFetch \}\);/);
    expect(client).toMatch(/new StreamableHTTPClientTransport\(new URL\(serverUrl\), \{ authProvider: provider, fetch: mcpFetch \}\)/);
    expect((client.match(/mcpAuthorize\(/g) || []).length).toBe(1);
    expect((client.match(/new StreamableHTTPClientTransport\(/g) || []).length).toBe(1);
    expect(client).toMatch(/await authorize\(provider, \{ serverUrl \}\)/);
    expect(client).toMatch(/await authorize\(provider, \{ serverUrl, authorizationCode: code \}\)/);
    // The organization's flow never builds its own: it borrows these.
    const company = readFileSync(path.join(ROOT, 'companyMcp.js'), 'utf8');
    expect(company).not.toMatch(/mcpAuthorize|new StreamableHTTPClientTransport|require\('@modelcontextprotocol/);
    expect(company).toMatch(/require\('\.\/integrations\/mcpClient'\)/);
  });

  it('adding a server uses checkUrl and no longer allows http on localhost', () => {
    expect(routes).toMatch(/try \{ checkUrl\(u\); return true; \} catch \{ return false; \}/);
    expect(routes).not.toMatch(/localhost\|127/);
  });
});

describe('what it hands back is the Response everyone checks for', () => {
  // A tester's Compass, 2026-11-05: its developer's logs showed QuickMind-MCP/1.0
  // fetch both discovery documents (200) and never send the registration; the
  // admin read "[object Response]". undici's own fetch (needed for the SSRF
  // dispatcher) returns undici's Response, which is not `instanceof` the global
  // one, and the MCP SDK reads an error reply only when it is: it took the
  // object itself for the body, and the status and the page were lost.
  const undici = require('undici');
  const blocked = () => new undici.Response('<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>',
    { status: 403, headers: { 'content-type': 'text/html' } });

  it('the global Response, with the status, the headers and the body of the reply', async () => {
    const f = _makeSafeFetch(async () => blocked());
    const res = await f('https://compass.example.com/api/oauth/register', { method: 'POST', body: '{}' });
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(403);
    expect(res.ok).toBe(false);
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(await res.text()).toMatch(/Attention Required! \| Cloudflare/);
  });

  it('so a refused registration reaches the MCP SDK as "HTTP 403" and its page, not "[object Response]"', async () => {
    const { registerClient } = require('@modelcontextprotocol/sdk/client/auth.js');
    const f = _makeSafeFetch(async () => blocked());
    const err = await registerClient('https://compass.example.com/', {
      metadata: {
        issuer: 'https://compass.example.com/', authorization_endpoint: 'https://compass.example.com/api/oauth/authorize',
        token_endpoint: 'https://compass.example.com/api/oauth/token', registration_endpoint: 'https://compass.example.com/api/oauth/register',
        response_types_supported: ['code'],
      },
      clientMetadata: { client_name: 'MODHS', redirect_uris: ['http://127.0.0.1:43110/oauth-callback'], token_endpoint_auth_method: 'none' },
      fetchFn: f,
    }).then(() => null, (e) => e);
    expect(err).toBeTruthy();
    expect(err.message).not.toMatch(/\[object Response\]/);
    expect(err.message).toMatch(/^HTTP 403: /);
    expect(err.message).toMatch(/Attention Required! \| Cloudflare/);
  });

  it('a reply with no body (204) stays one, and a global Response passes through untouched', async () => {
    const empty = await _makeSafeFetch(async () => new undici.Response(null, { status: 204 }))('https://mcp.example.com/mcp');
    expect(empty).toBeInstanceOf(Response);
    expect(empty.status).toBe(204);
    const own = new Response('ok', { status: 200 });
    expect(await _makeSafeFetch(async () => own)('https://mcp.example.com/mcp')).toBe(own);
  });
});
