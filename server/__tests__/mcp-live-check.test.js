import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * scripts/mcp-live-check.js is how Compass (ADR 0040) gets checked from a
 * machine that can reach it: the cloud sessions that built the feature could
 * not. This runs the script itself against the Compass stand-in
 * (fixtures/fakeCompassMcp.js), with the browser step automatic, so the script
 * is known to work before anyone runs it on the real server: every step
 * passes, describe is called first, the renewal rotates the refresh token,
 * and no token is ever printed.
 */

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { startFakeCompass } = require('./fixtures/fakeCompassMcp.js');

let fake, S;
const saved = {};

beforeAll(async () => {
  fake = await startFakeCompass();
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(SERVER, rel));
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('db', { pool: { query: async () => { throw new Error('no database in the live check'); } } });
  // The stand-in is on 127.0.0.1, which the real guard refuses (SSRF).
  stub('safeFetch', { safeFetch: (u, i) => fetch(u, i), checkUrl: (u) => new URL(u) });
  for (const m of ['integrations/mcpClient', 'integrations/mcpAuth', 'scripts/mcp-live-check']) delete require.cache[require.resolve(path.join(SERVER, m))];
  S = require(path.join(SERVER, 'scripts/mcp-live-check'));
});

afterAll(async () => {
  for (const [p, m] of Object.entries(saved)) { if (m) require.cache[p] = m; else delete require.cache[p]; }
  for (const m of ['integrations/mcpClient', 'scripts/mcp-live-check']) delete require.cache[require.resolve(path.join(SERVER, m))];
  await fake.close();
});

// A person signing in: the browser follows the sign-in address and lands on
// the script's loopback with the code.
const browser = async (url) => { const back = await fake.approve(url); await fetch(back.url.toString()); };

describe('the live check, run against the Compass stand-in', () => {
  it('passes every step: discovery, registration, PKCE, sign-in, tools, describe first, a renewal', async () => {
    const lines = [];
    const r = await S.run({ url: fake.mcpUrl, refresh: true, port: 0, openBrowser: browser, log: (l) => lines.push(l) });
    const out = lines.join('\n');
    expect(r.ok, out).toBe(true);
    expect(r.steps.map((s) => s.name)).toEqual([
      'discovery', 'registered as a client of its own', 'a sign-in address, with PKCE', 'signed in, tokens received',
      'tools listed', 'call describe', 'renewed with the refresh token, and the new token works',
    ]);
    expect(out).toContain('scope compass.read');
    expect(out).toContain(`resource ${fake.mcpUrl}`);
    expect(out).toContain('the refresh token rotated');
    expect(out).toMatch(/describe {2}\[read-only: on from the start\]/);
    // What Compass's sheet asks: its own User-Agent on every request, a
    // loopback redirect, and nothing else registered.
    expect(fake.state.counts.uaRefused).toBe(0);
    expect(fake.state.lastRegistration.redirect_uris.every((u) => /^http:\/\/127\.0\.0\.1:\d+\/oauth-callback$/.test(u))).toBe(true);
    expect(fake.state.counts.refresh).toBe(1);
  });

  it('never prints a token', async () => {
    const lines = [];
    await S.run({ url: fake.mcpUrl, refresh: true, port: 0, openBrowser: browser, log: (l) => lines.push(l) });
    const out = lines.join('\n');
    for (const t of [...fake.state.access.keys(), ...fake.state.refresh.keys()]) expect(out).not.toContain(t);
  });

  it('runs the calls it is given, in order, with JSON arguments', async () => {
    const lines = [];
    const before = fake.state.counts.calls.length;
    const r = await S.run({ url: fake.mcpUrl, calls: ['describe', 'count {"status":"open"}'], port: 0, openBrowser: browser, log: (l) => lines.push(l) });
    expect(r.ok, lines.join('\n')).toBe(true);
    expect(fake.state.counts.calls.slice(before).map((c) => c.name || c)).toEqual(['describe', 'count']);
  });

  it('a sign-in nobody finishes fails the step, not the run', async () => {
    const lines = [];
    const r = await S.run({ url: fake.mcpUrl, port: 0, openBrowser: () => {}, log: (l) => lines.push(l), signInWaitMs: 50 });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/FAIL {2}signed in {2}\(sign-in: nothing after 0 s\)/);
  });

  it('an address with no server says so', async () => {
    const lines = [];
    // Port 9 (discard): nothing listens there.
    const r = await S.run({ url: 'http://127.0.0.1:9/api/mcp', port: 0, openBrowser: () => {}, log: (l) => lines.push(l), signInWaitMs: 50 });
    expect(r.ok).toBe(false);
    expect(lines[0]).toMatch(/^FAIL {2}discovery and registration/);
  });
});

describe('its arguments', () => {
  it('a call is a tool name, then JSON arguments if any', () => {
    expect(S.parseCall('describe')).toEqual({ name: 'describe', args: {} });
    expect(S.parseCall('count {"status":"open"}')).toEqual({ name: 'count', args: { status: 'open' } });
    expect(() => S.parseCall('find {status: open}')).toThrow(/not JSON/);
    expect(() => S.parseCall('find [1]')).toThrow(/JSON object/);
  });

  it('the address, the calls, the renewal, the port', () => {
    expect(S.parseArgs(['https://compass.example.com/api/mcp', '--call', 'describe', '--refresh', '--port', '43111', '--no-open']))
      .toEqual({ url: 'https://compass.example.com/api/mcp', calls: ['describe'], refresh: true, port: 43111, open: false });
    expect(S.parseArgs([]).port).toBe(43110);
  });
});
