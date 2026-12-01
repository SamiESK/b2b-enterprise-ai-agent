import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A person's own MCP server (ADR 0011), through the REAL MCP SDK and the real
 * client code, against a stand-in that follows the connection sheet of
 * Compass, an enterprise customer's server (fixtures/fakeCompassMcp.js). Only
 * the database (one row in memory) and the SSRF guard (the stand-in is on
 * 127.0.0.1, which safeFetch rightly refuses) are stubbed.
 *
 * Two faults, found 2026-11-05 while adding Compass, each red here first:
 *   · SDK 1.30 CALLS provider.state(); it was a string property, so auth()
 *     threw "provider.state is not a function" and no server could be added.
 *   · A tool call's provider had no redirect URL, which the SDK reads as a
 *     client-credentials client: on a 401 it never tried the refresh token,
 *     so a connection died with its first access token (an hour, on Compass).
 */

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { startFakeCompass } = require('./fixtures/fakeCompassMcp.js');

const ROW_ID = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

let fake, mcp, row;
const saved = {};

function fakePool() {
  return {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ');
      if (/^SELECT \* FROM user_mcp_servers WHERE id = \$1 AND user_id = \$2/.test(s)) {
        return { rows: params[0] === row.id && params[1] === row.user_id ? [{ ...row }] : [] };
      }
      if (/SET oauth_client_id = \$3, oauth_client_secret = \$4/.test(s)) { row.oauth_client_id = params[2]; row.oauth_client_secret = params[3]; return { rows: [] }; }
      if (/SET access_token = \$3, refresh_token = COALESCE\(\$4, refresh_token\)/.test(s)) {
        row.access_token = params[2]; if (params[3]) row.refresh_token = params[3]; row.expires_at = params[4]; row.scope = params[5]; row.status = 'connected';
        return { rows: [] };
      }
      if (/SET authorization_endpoint = \$3, token_endpoint = \$4, registration_endpoint = \$5/.test(s)) {
        row.authorization_endpoint = params[2]; row.token_endpoint = params[3]; row.registration_endpoint = params[4]; return { rows: [] };
      }
      if (/SET tools_cache = \$2/.test(s)) { row.tools_cache = JSON.parse(params[1]); row.status = 'connected'; return { rows: [] }; }
      if (/SET status = 'error', last_error = \$2/.test(s)) { row.status = 'error'; row.last_error = params[1]; return { rows: [] }; }
      throw new Error(`unexpected query: ${s.slice(0, 120)}`);
    },
  };
}

beforeAll(async () => {
  process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32);
  fake = await startFakeCompass();
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(SERVER, rel));
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('db', { pool: fakePool() });
  // The stand-in is on 127.0.0.1, which the real guard refuses (SSRF): here,
  // fetch as it is. mcpFetch's own part (the User-Agent) still runs.
  stub('safeFetch', { safeFetch: (u, i) => fetch(u, i), checkUrl: (u) => new URL(u) });
  delete require.cache[require.resolve(path.join(SERVER, 'integrations/mcpClient'))];
  delete require.cache[require.resolve(path.join(SERVER, 'integrations/mcpAuth'))];
  mcp = require(path.join(SERVER, 'integrations/mcpClient'));
  row = { id: ROW_ID, user_id: USER, server_url: fake.mcpUrl, status: 'pending', tools_cache: [] };
});

afterAll(async () => {
  for (const [p, m] of Object.entries(saved)) { if (m) require.cache[p] = m; else delete require.cache[p]; }
  delete require.cache[require.resolve(path.join(SERVER, 'integrations/mcpClient'))];
  await fake.close();
});

describe('a person adds Compass as their own MCP server', () => {
  let started;

  it('starts the sign-in: the authorization URL carries our state, PKCE S256, the resource and the scope', async () => {
    started = await mcp.startMcpOAuth({ serverId: ROW_ID, userId: USER, serverUrl: fake.mcpUrl, redirectUri: 'http://127.0.0.1:43110/oauth-callback' });
    expect(started.authorizeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/oauth\/authorize\?/);
    const q = new URL(started.authorizeUrl).searchParams;
    expect(q.get('state')).toBe(started.state);           // the desktop's loopback matches on it
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('resource')).toBe(fake.mcpUrl);
    expect(q.get('scope')).toBe('compass.read');
    expect(q.get('redirect_uri')).toBe('http://127.0.0.1:43110/oauth-callback');
    expect(fake.state.counts.register).toBe(1);
  });

  it('finishes it: the code becomes tokens, stored encrypted', async () => {
    const back = await fake.approve(started.authorizeUrl);
    expect(back.state).toBe(started.state);
    const { consumeMcpState } = require(path.join(SERVER, 'integrations/mcpAuth'));
    const entry = await consumeMcpState(back.state);
    await mcp.completeMcpOAuth({ serverId: ROW_ID, userId: USER, serverUrl: fake.mcpUrl, code: back.code, codeVerifier: entry.codeVerifier, redirectUri: entry.redirectUri });
    expect(row.status).toBe('connected');
    expect(row.access_token).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);   // iv:tag:ciphertext, never the token
  });

  it('lists its tools and calls one, naming itself (Cloudflare refuses fetch\'s default User-Agent)', async () => {
    const tools = await mcp.refreshMcpTools(row);
    expect(tools.map((t) => t.name)).toEqual(['describe', 'find', 'get', 'count']);
    const r = await mcp.callMcpTool(row, 'count', {});
    expect(r.ok).toBe(true);
    expect(r.result.content[0].text).toBe('183 facilities');
    expect(fake.state.counts.uaRefused).toBe(0);
    expect(new Set(fake.state.userAgents)).toContain(mcp.USER_AGENT);
  });

  it('keeps working when the hour is up: the refresh token renews it', async () => {
    fake.expireAll();
    const before = fake.state.counts.refresh;
    const r = await mcp.callMcpTool(row, 'count', {});
    expect(r.ok, r.error).toBe(true);
    expect(fake.state.counts.refresh).toBe(before + 1);
  });
});
