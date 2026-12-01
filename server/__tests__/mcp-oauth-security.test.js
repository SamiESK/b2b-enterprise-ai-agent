import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// MCP client OAuth flow (ADR 0011) — pins the same ownership-binding property
// the fixed-provider app-bound flow already closed (see oauth-app-bound.test.js):
// a code can only ever be turned into stored tokens by the user who started
// the flow. routes/mcp.js and integrations/mcpClient.js need a live DB / MCP
// server at call time, so — like oauth-app-bound — these are source-SHAPE
// assertions, each pinning one part of the design so it can't silently regress.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const routesSrc = read('routes', 'mcp.js');
const clientSrc = read('integrations', 'mcpClient.js');
const migrationsSrc = read('migrations.js');

describe('POST /servers/:id/complete — authenticated finalize with ownership binding', () => {
  it('is registered WITH the authenticate middleware', () => {
    expect(routesSrc).toMatch(/router\.post\('\/servers\/:id\/complete', authenticate,/);
  });

  it('consumes the state and 400s on an invalid/expired state or a serverId mismatch', () => {
    expect(routesSrc).toMatch(/const stateEntry = await consumeMcpState\(state\)/);
    expect(routesSrc).toMatch(/stateEntry\.serverId !== id/);
    expect(routesSrc).toMatch(/status\(400\)[\s\S]*?Invalid or expired state/);
  });

  it('REJECTS with 403 when the authenticated caller does not own the state', () => {
    expect(routesSrc).toMatch(/const userId = await resolveUserId\(req\)/);
    expect(routesSrc).toMatch(/userId !== stateEntry\.userId/);
    expect(routesSrc).toMatch(/status\(403\)/);
    // The 403 branch sits BEFORE completeMcpOAuth (the token exchange) runs.
    const idx403 = routesSrc.indexOf('userId !== stateEntry.userId');
    const idxExchange = routesSrc.indexOf('await completeMcpOAuth(', idx403);
    expect(idx403).toBeGreaterThan(0);
    expect(idxExchange).toBeGreaterThan(idx403);
  });

  it('passes the state-pinned redirectUri and codeVerifier through to completeMcpOAuth (must byte-match the original authorization request)', () => {
    expect(routesSrc).toMatch(/code, codeVerifier: stateEntry\.codeVerifier, redirectUri: stateEntry\.redirectUri/);
  });
});

describe('POST /servers/:id/tools/call — confirm-first execution, never auto-invoked', () => {
  it('is registered WITH the authenticate middleware and requires a connected server', () => {
    expect(routesSrc).toMatch(/router\.post\('\/servers\/:id\/tools\/call', authenticate,/);
    expect(routesSrc).toMatch(/rows\[0\]\.status !== 'connected'/);
    expect(routesSrc).toMatch(/status\(409\)/);
  });

  it('scopes the row lookup to the authenticated caller (id AND user_id)', () => {
    const fn = routesSrc.slice(routesSrc.indexOf("router.post('/servers/:id/tools/call'"));
    expect(fn).toMatch(/WHERE id = \$1 AND user_id = \$2/);
  });
});

describe('POST /servers — redirect_uri is allowlisted, not trusted from the client', () => {
  it('validates against APP_REDIRECT_URIS, same allowlist the fixed-provider flow uses', () => {
    expect(routesSrc).toMatch(/APP_REDIRECT_URIS\.includes\(redirect_uri\)/);
    expect(routesSrc).toMatch(/: APP_REDIRECT_URIS\[0\]/);
  });

  it('rejects a non-https or non-public server_url (checkUrl; loopback is the API itself, never allowed)', () => {
    expect(routesSrc).toMatch(/function isValidServerUrl/);
    expect(routesSrc).toMatch(/checkUrl\(u\)/);
  });
});

describe('mcpClient.js — secrets are encrypted at rest via the existing crypto.js, never a second scheme', () => {
  it('imports encrypt/decrypt from integrations/crypto (not a bespoke implementation)', () => {
    expect(clientSrc).toMatch(/require\('\.\/crypto'\)/);
    expect(clientSrc).toContain('encrypt, decrypt, isConfigured');
  });

  it('refuses to store tokens in plaintext when INTEGRATION_ENCRYPTION_KEY is unset (fail closed)', () => {
    expect(clientSrc).toMatch(/if \(!isConfigured\(\)\)[\s\S]*?throw new Error/);
  });

  it('client_secret is only ever persisted encrypted', () => {
    const fn = clientSrc.slice(clientSrc.indexOf('async saveClientInformation'), clientSrc.indexOf('async saveClientInformation') + 400);
    expect(fn).toMatch(/info\.client_secret \? encrypt\(info\.client_secret\) : null/);
  });
});

describe('user_mcp_servers — own table, RLS, per-user + per-server uniqueness', () => {
  it('is not folded into user_integrations (a server is a dynamic per-user row, not a fixed provider key)', () => {
    expect(migrationsSrc).toMatch(/CREATE TABLE IF NOT EXISTS user_mcp_servers/);
    expect(migrationsSrc).toMatch(/UNIQUE\(user_id, server_url\)/);
  });

  it('has row-level security with an owner policy, same pattern as user_integrations', () => {
    const idx = migrationsSrc.indexOf('CREATE TABLE IF NOT EXISTS user_mcp_servers');
    const block = migrationsSrc.slice(idx, idx + 2000);
    expect(block).toMatch(/ALTER TABLE user_mcp_servers ENABLE ROW LEVEL SECURITY/);
    expect(block).toMatch(/CREATE POLICY mcp_servers_owner ON user_mcp_servers/);
    expect(block).toMatch(/current_setting\('app\.current_user_id', true\)::uuid/);
  });
});
