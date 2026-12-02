import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const routesSrc = read('routes', 'integrations.js');
const configSrc = read('integrations', 'config.js');

describe('config — app-bound redirect allowlist', () => {
  it('exports APP_REDIRECT_URIS with the mobile deep link + loopback (both hosts)', () => {
    expect(configSrc).toContain('APP_REDIRECT_URIS');
    expect(configSrc).toContain("'quickmind://oauth-callback'");
    expect(configSrc).toContain('APP_LOOPBACK_PORT = 43110');
    expect(configSrc).toMatch(/http:\/\/127\.0\.0\.1:\$\{APP_LOOPBACK_PORT\}\/oauth-callback/);
    expect(configSrc).toMatch(/http:\/\/localhost:\$\{APP_LOOPBACK_PORT\}\/oauth-callback/);
    expect(configSrc).toMatch(/module\.exports\s*=\s*\{[^}]*APP_REDIRECT_URIS/);
  });
});

describe('auth-url — strict redirect_uri validation', () => {
  it('validates a client-supplied redirect_uri against the allowlist and rejects with 400', () => {
    expect(routesSrc).toMatch(/function isAllowedRedirectUri/);
    expect(routesSrc).toMatch(/\[cfg\.callbackUrl, \.\.\.APP_REDIRECT_URIS\]/);
    expect(routesSrc).toMatch(/req\.query\.redirect_uri/);
    expect(routesSrc).toMatch(/isAllowedRedirectUri\(cfg, redirectUri\) \|\| redirectUri === cfg\.callbackUrl/);
    expect(routesSrc).toMatch(/status\(400\)[\s\S]*?redirect_uri is not allowed/);
  });

  it('REQUIRES an app-bound redirect_uri: none → 400, the web callback → 400; the choice is pinned into state', () => {
    expect(routesSrc).toMatch(/if \(req\.query\.redirect_uri === undefined\) \{\s*return res\.status\(400\)\.json\(\{ error: 'Start connecting from the QuickMind app\.', code: 'app_bound_required' \}\);/);
    expect(routesSrc).not.toMatch(/let redirectUri = cfg\.callbackUrl/);
    expect(routesSrc).toMatch(/redirect_uri:\s*redirectUri/);
    expect(routesSrc).toMatch(/stateExtra\s*=\s*\{ redirectUri \}/);
    expect(routesSrc).toMatch(/generateState\(userId, provider, stateExtra\)/);
  });
});

describe('exchangeCode — exchange redirect_uri matches the auth request', () => {
  it('accepts a redirectUri param and uses it (falling back to cfg.callbackUrl)', () => {
    expect(routesSrc).toMatch(/async function exchangeCode\(cfg, code, codeVerifier, redirectUri\)/);
    expect(routesSrc).toMatch(/redirect_uri:\s*redirectUri \|\| cfg\.callbackUrl/);
    const passes = routesSrc.match(/exchangeCode\(exCfg, code, stateEntry\.codeVerifier, stateEntry\.redirectUri\)/g) || [];
    expect(passes.length).toBe(1);
  });
});

describe('POST /complete/:provider — authenticated finalize with ownership binding', () => {
  it('is registered WITH the authenticate middleware', () => {
    expect(routesSrc).toMatch(/router\.post\('\/complete\/:provider', authenticate,/);
  });

  it('consumes the state, checks provider match, and 400s on an invalid/expired state', () => {
    expect(routesSrc).toMatch(/const stateEntry = await consumeState\(state\)/);
    expect(routesSrc).toMatch(/stateEntry\.provider !== provider/);
    expect(routesSrc).toMatch(/status\(400\)[\s\S]*?Invalid or expired state/);
  });

  it('REJECTS with 403 when the authenticated caller does not own the state (the core fix)', () => {
    expect(routesSrc).toMatch(/const userId = await resolveUserId\(req\)/);
    expect(routesSrc).toMatch(/userId !== stateEntry\.userId/);
    expect(routesSrc).toMatch(/status\(403\)/);
    const idx403 = routesSrc.indexOf('userId !== stateEntry.userId');
    const idxSave = routesSrc.indexOf('saveIntegration(stateEntry.userId, provider, tokenData, extraMeta)', idx403);
    const completeExchange = routesSrc.indexOf('exchangeCode(exCfg, code, stateEntry.codeVerifier, stateEntry.redirectUri)', idx403);
    const companyApp = routesSrc.indexOf('const r = await companyMicrosoftApp.forRequest(req);', idx403);
    expect(idx403).toBeGreaterThan(0);
    expect(completeExchange).toBeGreaterThan(idx403);
    expect(idxSave).toBeGreaterThan(idx403);
    expect(companyApp).toBeGreaterThan(idx403);
    expect(companyApp).toBeLessThan(completeExchange);
  });

  it('saves under the state owner and wraps exchange failures as 502', () => {
    expect(routesSrc).toMatch(/saveIntegration\(stateEntry\.userId, provider, tokenData, extraMeta\)/);
    expect(routesSrc).toMatch(/invalidateCache\(stateEntry\.userId\)/);
    expect(routesSrc).toMatch(/res\.json\(\{ ok: true, provider \}\)/);
    expect(routesSrc).toMatch(/status\(502\)[\s\S]*?ok: false/);
  });
});

describe('GET /callback/:provider — never finishes a connection', () => {
  it('exists without authenticate, burns the state, exchanges nothing, saves nothing', () => {
    expect(routesSrc).toMatch(/router\.get\('\/callback\/:provider', async \(req, res\)/);
    const cb = routesSrc.slice(routesSrc.indexOf("router.get('/callback/:provider'"), routesSrc.indexOf("router.post('/complete/:provider'"));
    expect(cb).not.toMatch(/exchangeCode\(/);
    expect(cb).not.toMatch(/saveIntegration\(/);
    expect(cb).toMatch(/await consumeState\(state\)/);
    expect(cb).toMatch(/res\.status\(400\)\.send\(errorHtml\(/);
  });
});
