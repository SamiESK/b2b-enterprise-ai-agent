import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The hosted Claude connector (ADR 0015). The full flow — discovery, DCR,
// sign-in, consent, PKCE, rotation, reuse detection, /mcp — runs against a
// real Postgres in scripts/connector-e2e.js; this file is what CI can check
// without one: the rules, the page, and the wiring.
const require_ = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const O = require_(path.resolve(SERVER, 'connectorOAuth.js'));
const PAGE = require_(path.resolve(SERVER, 'connectorPage.js'));

describe('who may register, and where the browser may be sent', () => {
  it('Claude\u2019s hosted callbacks and loopback (Claude Code) — nothing else', () => {
    expect(O.isAllowedRedirect('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(O.isAllowedRedirect('https://claude.com/api/mcp/auth_callback')).toBe(true);
    expect(O.isAllowedRedirect('http://localhost:53682/callback')).toBe(true);
    expect(O.isAllowedRedirect('http://127.0.0.1:9/callback')).toBe(true);
    for (const bad of ['https://evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'http://claude.ai/api/mcp/auth_callback',
      'javascript:alert(1)', 'http://user:pw@localhost/cb', 'http://localhost/cb#frag', 'quickmind://callback']) {
      expect(O.isAllowedRedirect(bad), bad).toBe(false);
    }
    expect(O.isAllowedRedirect('https://partner.example/cb', { CONNECTOR_EXTRA_REDIRECTS: 'https://partner.example/cb' })).toBe(true);
  });

  it('ChatGPT and Gemini on their own hosts only', () => {
    for (const ok of ['https://chatgpt.com/connector_platform_oauth_redirect', 'https://chat.openai.com/auth/callback',
      'https://gemini.google.com/some/callback', 'http://localhost:8787/callback']) {
      expect(O.isAllowedRedirect(ok), ok).toBe(true);
    }
    for (const bad of ['https://chatgpt.com.evil.example/cb', 'https://evil.chatgpt.com/cb', 'http://chatgpt.com/cb',
      'https://chatgpt.com:8443/cb', 'https://user@chatgpt.com/cb', 'https://google.com/cb', 'https://docs.google.com/cb',
      'https://www.cursor.com/agents/mcp/oauth/callback']) {
      expect(O.isAllowedRedirect(bad), bad).toBe(false);
    }
  });

  it('matches a registered redirect exactly, loopback ports excepted (RFC 8252)', () => {
    const reg = ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:1234/callback'];
    expect(O.redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(O.redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback?x=1')).toBe(false);
    expect(O.redirectMatches(reg, 'http://127.0.0.1:5555/callback')).toBe(true);
    expect(O.redirectMatches(reg, 'http://127.0.0.1:5555/other')).toBe(false);
    expect(O.redirectMatches(reg, 'http://localhost:5555/callback')).toBe(false);
  });

  it('registration: public clients with allowed redirects only', () => {
    expect(O.validateRegistration({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }).client.client_name).toBe('An AI app');
    expect(O.validateRegistration({ redirect_uris: [] }).error).toBe('invalid_redirect_uri');
    expect(O.validateRegistration({ redirect_uris: ['https://evil.example'] }).error).toBe('invalid_redirect_uri');
    expect(O.validateRegistration({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_post' }).error).toBe('invalid_client_metadata');
    expect(O.validateRegistration({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], grant_types: ['client_credentials'] }).error).toBe('invalid_client_metadata');
    // A client name can't carry markup onto the consent page.
    expect(O.validateRegistration({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], client_name: '<b>Claude</b>' }).client.client_name).toBe('bClaude/b');
  });

  it('admits a hosted HTTPS callback with its exact configured port and path', () => {
    const callback = 'https://executor.example:4788/api/oauth/callback';
    const body = { client_name: 'Executor', redirect_uris: [callback] };
    const env = { CONNECTOR_EXTRA_REDIRECTS: `https://partner.example/cb, ${callback}` };
    expect(O.validateRegistration(body, {}).error).toBe('invalid_redirect_uri');
    expect(O.validateRegistration(body, env).client).toEqual({
      client_name: 'Executor', redirect_uris: [callback],
    });
    expect(O.redirectMatches([callback], callback)).toBe(true);
    for (const other of [
      'http://executor.example:4788/api/oauth/callback',
      'https://executor.example/api/oauth/callback',
      'https://executor.example:4789/api/oauth/callback',
      'https://executor.example:4788/api/oauth/callback/',
      'https://executor.example:4788/api/oauth/callback?other=1',
      'https://other.executor.example:4788/api/oauth/callback',
    ]) {
      expect(O.validateRegistration({ redirect_uris: [other] }, env).error, other).toBe('invalid_redirect_uri');
      expect(O.redirectMatches([callback], other), other).toBe(false);
    }
  });
});

describe('PKCE (S256 only) and secrets', () => {
  it('verifies RFC 7636\u2019s own example', () => {
    // RFC 7636 Appendix B.
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(O.s256(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(O.verifyPkce(verifier, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true);
    expect(O.verifyPkce(verifier.slice(0, -1) + 'x', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(false);
    expect(O.verifyPkce('short', O.s256('short'))).toBe(false);   // under 43 chars is not a verifier
  });

  it('plain is refused', () => {
    expect(O.isValidChallenge('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'S256')).toBe(true);
    expect(O.isValidChallenge('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'plain')).toBe(false);
    expect(O.isValidChallenge('too-short', 'S256')).toBe(false);
  });

  it('tokens are prefixed, random, and only ever stored hashed', () => {
    const a = O.newSecret('access'), b = O.newSecret('access');
    expect(a).toMatch(/^qmca_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(O.newSecret('refresh')).toMatch(/^qmcr_/);
    expect(O.hashSecret(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the signed authorize request', () => {
  const key = crypto.randomBytes(32);
  it('round-trips, and any change breaks it', () => {
    const t = O.signRequest({ client_id: 'c', redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }, key);
    expect(O.verifyRequest(t, key)).toMatchObject({ client_id: 'c' });
    const [body, mac] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ client_id: 'c', redirect_uri: 'https://evil.example', exp: 9e9 })).toString('base64url');
    expect(O.verifyRequest(`${forged}.${mac}`, key)).toBe(null);
    expect(O.verifyRequest(`${body}.${mac}x`, key)).toBe(null);
    expect(O.verifyRequest(t, crypto.randomBytes(32))).toBe(null);
  });

  it('expires', () => {
    const t = O.signRequest({ a: 1 }, key, Date.now() - (O.REQUEST_TTL_S + 5) * 1000);
    expect(O.verifyRequest(t, key)).toBe(null);
  });

  it('no key, no sign-in (fail closed)', () => {
    expect(O.signingKey({})).toBe(null);
    expect(O.verifyRequest('a.b', null)).toBe(null);
  });
});

describe('discovery documents', () => {
  const base = 'https://api.tryquickmind.com';
  it('RFC 9728 + RFC 8414 say what Claude needs', () => {
    const pr = O.protectedResourceMetadata(base);
    expect(pr.resource).toBe('https://api.tryquickmind.com/mcp');
    expect(pr.authorization_servers).toEqual([base]);
    const as = O.authorizationServerMetadata(base);
    expect(as.issuer).toBe(base);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.token_endpoint_auth_methods_supported).toEqual(['none']);
    expect(as.registration_endpoint).toBe(`${base}/connector/register`);
    expect(as.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(O.wwwAuthenticate(base)).toBe(`Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="quickmind.read"`);
  });
});

// RFC 9728: metadata for a resource lives at the well-known URL derived from
// that resource (§3.1: the well-known segment goes between host and path), and
// its `resource` must be the URL it was derived from (§3.3), or a client must
// reject it. The bare /.well-known/oauth-protected-resource answered with the
// /mcp document, and that URL stands for the whole API — which the connector's
// tokens never cover. Reported on PR #13 (2026-10-26). The real router is
// loaded and its routes read, so this is what the API serves, not a copy.
describe('RFC 9728: the protected-resource document is only where its resource says', () => {
  const { router } = require_(path.resolve(SERVER, 'routes/connectorAuth.js'));
  const routes = router.stack.filter((l) => l.route);
  const paths = routes.flatMap((l) => [].concat(l.route.path));
  const WK = '/.well-known/oauth-protected-resource';

  it('the /mcp document is served, and nothing else under that prefix', () => {
    expect(paths.filter((p) => String(p).startsWith(WK))).toEqual([`${WK}/mcp`]);
    expect(paths).not.toContain(WK);
  });

  it('its resource is the URL it is found from, and the 401 names that same URL', () => {
    const layer = routes.find((l) => [].concat(l.route.path).includes(`${WK}/mcp`));
    let body = null;
    const res = { set() { return this; }, json(b) { body = b; return this; } };
    layer.route.stack[0].handle({}, res);
    const r = new URL(body.resource);
    // §3.1: derive the metadata URL from the resource; §3.3: it must be this route.
    expect(`${WK}${r.pathname}`).toBe(`${WK}/mcp`);
    expect(O.wwwAuthenticate(r.origin)).toContain(`resource_metadata="${r.origin}${WK}/mcp"`);
  });
});

describe('the sign-in page', () => {
  it('data reaches the page as inert JSON — no way out of the script element', () => {
    const html = PAGE.render({ nonce: 'N', state: { step: 'signin', req: 'r', client: '</script><img src=x onerror=alert(1)>' } });
    const block = html.slice(html.indexOf('id="qm-state">'), html.indexOf('</script>', html.indexOf('id="qm-state">')));
    expect(block).not.toContain('<img');
    expect(block).toContain('\\u003c/script\\u003e');
  });

  it('runs only its own nonce\u2019d script, cannot be framed, posts only to itself', () => {
    const c = PAGE.csp('N');
    expect(c).toContain("script-src 'nonce-N'");
    expect(c).toContain("default-src 'none'");
    expect(c).toContain("frame-ancestors 'none'");
    expect(c).toContain("connect-src 'self'");
    expect(c).not.toMatch(/unsafe-inline|unsafe-eval/);
    const html = PAGE.render({ nonce: 'N', state: {} });
    expect(html).toContain('<script nonce="N">');
    // Data is written with textContent, never innerHTML.
    expect(html).not.toMatch(/innerHTML/);
  });
});

describe('wiring', () => {
  const IDX = read('index.js');
  const AUTH = read('routes', 'connectorAuth.js');
  const MCP = read('routes', 'connectorMcp.js');

  it('mounted before CORS, and the management API behind a QuickMind session', () => {
    expect(IDX.indexOf("app.use(connectorAuth.router);")).toBeGreaterThan(-1);
    expect(IDX.indexOf("app.use(connectorAuth.router);")).toBeLessThan(IDX.indexOf('app.use(cors({'));
    expect(IDX.indexOf("app.use(require('./routes/connectorMcp').router);")).toBeLessThan(IDX.indexOf('app.use(cors({'));
    expect(IDX).toContain("app.use('/api/connector',     apiLimiter,  connectorAuth.api);");
    expect(AUTH).toMatch(/const api = express\.Router\(\);\s*api\.use\(require\('\.\.\/middleware\/authenticate'\)\);/);
  });

  it('the plan is checked at code issue, code exchange, refresh, and every tool call', () => {
    const consent = AUTH.slice(AUTH.indexOf("router.post('/connector/authorize/consent'"), AUTH.indexOf('// ── token'));
    expect(consent).toContain('await _allowedPlan(s.userId)');
    const token = AUTH.slice(AUTH.indexOf("router.post('/connector/token'"), AUTH.indexOf('// ── revoke'));
    expect(token.match(/await _allowedPlan\(/g).length).toBe(2);
    expect(MCP).toMatch(/callTool: async \(name, args\) => \{\s*if \(!\(await _allowedPlan\(grant\.user_id\)\)\)/);
    for (const src of [AUTH, MCP]) expect(src).toMatch(/catch \{ return false; \}\s*\/\/ fail closed/);
  });

  it('an enrolled account cannot skip the second step', () => {
    const fn = AUTH.slice(AUTH.indexOf('async function _afterSignIn'), AUTH.indexOf('async function _identified'));
    expect(fn).toContain('mfaRequired({ aal: sessionAal(session.access_token), enrolled: hasVerifiedFactor(user) })');
    expect(fn).toContain("return { step: 'mfa', ticket };");
  });

  it('codes are claimed atomically, and a reused refresh token revokes the grant', () => {
    expect(AUTH).toMatch(/UPDATE connector_codes SET used_at = NOW\(\)\s+WHERE code_hash = \$1 AND used_at IS NULL AND expires_at > NOW\(\)/);
    const reuse = AUTH.slice(AUTH.indexOf('if (t.used_at) {'), AUTH.indexOf('if (new Date(t.expires_at)'));
    expect(reuse).toContain("UPDATE connector_grants SET revoked_at = NOW() WHERE id = $1");
  });

  it('an unvalidated redirect is never followed — errors render a page instead', () => {
    const a = AUTH.slice(AUTH.indexOf("router.get('/connector/authorize'"), AUTH.indexOf('// ── authorize: sign in with email'));
    expect(a.indexOf('O.redirectMatches(client.redirect_uris, redirectUri)')).toBeLessThan(a.indexOf('const fail ='));
  });

  it('/mcp accepts only connector access tokens, and says where to sign in', () => {
    const g = MCP.slice(MCP.indexOf('async function grantForToken'), MCP.indexOf('async function _allowedPlan'));
    expect(g).toContain("token.startsWith('qmca_')");
    expect(g).toContain("t.kind = 'access' AND t.expires_at > NOW() AND g.revoked_at IS NULL");
    expect(MCP).toContain("res.set('WWW-Authenticate', O.wwwAuthenticate(BASE, error));");
  });

  it('secrets are stored hashed; sign-in state is encrypted', () => {
    const MIG = read('migrations.js');
    for (const t of ['connector_clients', 'connector_grants', 'connector_codes', 'connector_tokens', 'connector_pending']) expect(MIG).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
    expect(MIG).toContain('code_hash      TEXT PRIMARY KEY');
    expect(MIG).toContain('token_hash TEXT PRIMARY KEY');
    expect(AUTH).toContain("encrypt(JSON.stringify(data))");
  });

  it('the server ships the icon it advertises', () => {
    for (const px of [64, 128]) expect(() => read('assets', `connector-icon-${px}.png`)).not.toThrow();
  });
});
