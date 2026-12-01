import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// Mobile OAuth Option B — HTTPS App Links / Universal Links. A confidential Web
// OAuth client rejects the quickmind:// custom scheme, so the mobile redirect is
// an https URL on the server's OWN host (https://<host>/oauth/callback) that the
// OS routes into the app via the platform association files the SAME Express
// server hosts. These touch live-DB/Express modules, so — like the sibling
// oauth-app-bound suite — they are static source-SHAPE assertions, each pinning
// one part of the wiring so it can't silently regress.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const configSrc = read('integrations', 'config.js');
const indexSrc  = read('index.js');

describe('config — app-link redirect is derived from API_BASE_URL and allowlisted', () => {
  it('derives the redirect from BASE (the server host) as https://<host>/oauth/callback', () => {
    // BASE = API_BASE_URL (stripped). The app-link redirect reuses it so the
    // mobile client, deriving from the same base, byte-matches at exchange.
    expect(configSrc).toMatch(/const APP_LINK_REDIRECT = `\$\{BASE\}\/oauth\/callback`/);
  });

  it('includes APP_LINK_REDIRECT in APP_REDIRECT_URIS (so /auth-url accepts it) and keeps the web + loopback entries', () => {
    expect(configSrc).toMatch(/APP_REDIRECT_URIS = \[[\s\S]*APP_LINK_REDIRECT[\s\S]*\]/);
    // Existing entries preserved.
    expect(configSrc).toContain("'quickmind://oauth-callback'");
    expect(configSrc).toMatch(/http:\/\/127\.0\.0\.1:\$\{APP_LOOPBACK_PORT\}\/oauth-callback/);
    expect(configSrc).toMatch(/http:\/\/localhost:\$\{APP_LOOPBACK_PORT\}\/oauth-callback/);
  });

  it('exports APP_LINK_REDIRECT', () => {
    expect(configSrc).toMatch(/module\.exports\s*=\s*\{[^}]*APP_LINK_REDIRECT/);
  });
});

describe('index.js — association files + fallback are PUBLIC and registered before the /api routers', () => {
  const assetlinksIdx = indexSrc.indexOf("app.get('/.well-known/assetlinks.json'");
  const aasaIdx       = indexSrc.indexOf("app.get('/.well-known/apple-app-site-association'");
  const fallbackIdx   = indexSrc.indexOf("app.get('/oauth/callback'");
  const firstApiMount = indexSrc.indexOf("app.use('/api/auth'");
  const errorHandler  = indexSrc.indexOf('app.use((err, req, res, _next)');

  it('registers all three routes', () => {
    expect(assetlinksIdx).toBeGreaterThan(0);
    expect(aasaIdx).toBeGreaterThan(0);
    expect(fallbackIdx).toBeGreaterThan(0);
  });

  it('registers them BEFORE the /api routers and the error handler (reachable, not shadowed)', () => {
    expect(firstApiMount).toBeGreaterThan(0);
    expect(assetlinksIdx).toBeLessThan(firstApiMount);
    expect(aasaIdx).toBeLessThan(firstApiMount);
    expect(fallbackIdx).toBeLessThan(firstApiMount);
    expect(fallbackIdx).toBeLessThan(errorHandler);
  });

  it('does NOT wedge authenticate middleware into any of the three (they must be public)', () => {
    expect(indexSrc).not.toMatch(/app\.get\('\/\.well-known\/assetlinks\.json',\s*authenticate/);
    expect(indexSrc).not.toMatch(/app\.get\('\/\.well-known\/apple-app-site-association',\s*authenticate/);
    expect(indexSrc).not.toMatch(/app\.get\('\/oauth\/callback',\s*authenticate/);
  });
});

describe('index.js — assetlinks.json is env-driven JSON with the Android relation', () => {
  it('reads ANDROID_PACKAGE + ANDROID_CERT_SHA256, serves application/json, warns when the fingerprint is unset', () => {
    const src = indexSrc.slice(indexSrc.indexOf("app.get('/.well-known/assetlinks.json'"));
    expect(src).toMatch(/process\.env\.ANDROID_PACKAGE \|\| 'com\.quickmind\.app'/);
    expect(src).toMatch(/process\.env\.ANDROID_CERT_SHA256/);
    expect(src).toMatch(/delegate_permission\/common\.handle_all_urls/);
    expect(src).toMatch(/namespace: 'android_app'/);
    expect(src).toMatch(/sha256_cert_fingerprints/);
    expect(src).toMatch(/type\('application\/json'\)/);
    expect(src).toMatch(/fingerprints\.length === 0/); // warn branch when unset
  });
});

describe('index.js — apple-app-site-association is env-driven JSON with no extension', () => {
  it('reads IOS_TEAM_ID + IOS_BUNDLE_ID, builds appIDs, matches /oauth/callback*, served as application/json', () => {
    const src = indexSrc.slice(indexSrc.indexOf("app.get('/.well-known/apple-app-site-association'"));
    // Extension-less path (Apple requirement).
    expect(indexSrc).not.toContain('apple-app-site-association.json');
    expect(src).toMatch(/process\.env\.IOS_TEAM_ID/);
    expect(src).toMatch(/process\.env\.IOS_BUNDLE_ID \|\| 'com\.quickmind\.ios'/);
    expect(src).toMatch(/appIDs = teamId \? \[`\$\{teamId\}\.\$\{bundleId\}`\] : \[\]/);
    expect(src).toMatch(/'\/oauth\/callback\*'/);
    expect(src).toMatch(/type\('application\/json'\)/);
    expect(src).toMatch(/!teamId/); // warn branch when unset
  });
});

describe('index.js — /oauth/callback fallback does NOT complete OAuth itself', () => {
  it('serves HTML and only best-effort deep-links the custom scheme (no token handling)', () => {
    const src = indexSrc.slice(
      indexSrc.indexOf("app.get('/oauth/callback'"),
      indexSrc.indexOf("app.use('/api/auth'"),
    );
    expect(src).toMatch(/type\('html'\)/);
    expect(src).toMatch(/Return to QuickMind to finish connecting/);
    expect(src).toMatch(/quickmind:\/\/oauth-callback/);
    // It must not exchange or save tokens (that's the authenticated /complete).
    expect(src).not.toMatch(/exchangeCode|saveIntegration|access_token/);
  });
});
