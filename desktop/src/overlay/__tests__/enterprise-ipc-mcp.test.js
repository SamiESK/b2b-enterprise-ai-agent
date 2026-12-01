import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

// The main process's side of an organization's data sources (ADR 0040,
// ipc/enterprise.js): the real handlers, with the brand, the API client and
// the browser sign-in stood in for. Pins: only a company's app answers; an
// admin's form reaches the server as four plain fields, who signs in being
// one shared sign-in unless it says "each"; an id that is not one never reaches the
// server; and a sign-in that cannot start says so in a sentence.

const require_ = createRequire(import.meta.url);
const brandPath = require_.resolve('../../../lib/brand.js');
let enterprise = true;
require_.cache[brandPath] = {
  id: brandPath, filename: brandPath, loaded: true,
  exports: { isEnterprise: () => enterprise, get: () => ({ enterprise, name: enterprise ? 'MODHS' : 'QuickMind' }) },
};
const { register } = require_('../../../ipc/enterprise.js');

const ID = '11111111-1111-4111-8111-111111111111';
let handlers, calls, signInAnswer;
const invoke = (ch, ...args) => handlers[ch]({}, ...args);

function setup({ auth = true } = {}) {
  handlers = {};
  calls = [];
  const api = new Proxy({}, { get: (_t, name) => async (...args) => { calls.push([name, ...args]); return { servers: [], admin: true }; } });
  const authApi = auth ? { connectCompanyMcpAppBound: async (args) => { calls.push(['auth', args]); return signInAnswer; } } : null;
  register({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, api, auth: authApi });
}

beforeAll(() => { enterprise = true; });
beforeEach(() => { enterprise = true; signInAnswer = { ok: true, id: ID }; setup(); });

describe('ipc/enterprise.js — an organization\'s data sources', () => {
  it('registers every channel the pages call', () => {
    for (const ch of ['list', 'add', 'sign-in', 'update', 'refresh', 'remove', 'disconnect']) expect(handlers[`enterprise:mcp-${ch}`], ch).toBeTypeOf('function');
  });

  it('QuickMind\'s own app answers "not part of an organization" and calls nothing', async () => {
    enterprise = false;
    expect(await invoke('enterprise:mcp-list')).toEqual({ ok: false, error: "You're not part of an organization." });
    expect(await invoke('enterprise:mcp-add', { name: 'x', serverUrl: 'https://x.example/mcp' })).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it('an admin\'s form goes to the browser sign-in as four plain fields', async () => {
    const r = await invoke('enterprise:mcp-add', { name: 'Compass', serverUrl: 'https://compass.ewpdc.com/api/mcp', description: 'MODHS facilities', signIn: 'shared', companyId: 'someone-else', extra: { x: 1 } });
    expect(r).toEqual({ ok: true, id: ID });
    expect(calls).toEqual([['auth', { add: { name: 'Compass', serverUrl: 'https://compass.ewpdc.com/api/mcp', description: 'MODHS facilities', signIn: 'shared' } }]]);
  });

  it('who signs in is one shared sign-in unless the form says "each"', async () => {
    for (const signIn of [undefined, 'shared', 'EACH', 'everyone', 1]) {
      calls = [];
      await invoke('enterprise:mcp-add', { name: 'x', serverUrl: 'https://x.example/mcp', signIn });
      expect(calls[0][1].add.signIn, String(signIn)).toBe('shared');
    }
    calls = [];
    await invoke('enterprise:mcp-add', { name: 'x', serverUrl: 'https://x.example/mcp', signIn: 'each' });
    expect(calls[0][1].add.signIn).toBe('each');
  });

  it('a sign-in that cannot start says why', async () => {
    signInAnswer = { error: 'Couldn’t open the sign-in. Close any other sign-in in progress and try again.' };
    expect(await invoke('enterprise:mcp-sign-in', ID)).toEqual({ ok: false, error: 'Couldn’t open the sign-in. Close any other sign-in in progress and try again.', code: undefined });
    setup({ auth: false });
    expect(await invoke('enterprise:mcp-sign-in', ID)).toMatchObject({ ok: false, error: 'Signing in is not available right now.' });
  });

  it('an id that is not one never reaches the server', async () => {
    for (const ch of ['sign-in', 'update', 'refresh', 'remove', 'disconnect']) {
      for (const bad of ['', '../admin', `${ID}/../../x`, null, 42]) {
        expect(await invoke(`enterprise:mcp-${ch}`, bad, {}), `${ch} ${bad}`).toEqual({ ok: false, error: 'That data source is gone.', code: undefined });
      }
    }
    expect(calls).toEqual([]);
  });

  it('a change carries only a name, a description and the tools that are on', async () => {
    await invoke('enterprise:mcp-update', ID, { enabledTools: ['find', 7], status: 'connected', serverUrl: 'https://evil.example' });
    expect(calls).toEqual([['enterpriseUpdateMcpServer', ID, { enabledTools: ['find', '7'] }]]);
    calls = [];
    await invoke('enterprise:mcp-update', ID, { name: 'Compass', description: '' });
    expect(calls).toEqual([['enterpriseUpdateMcpServer', ID, { name: 'Compass', description: '' }]]);
  });

  it('list, refresh, remove and disconnect reach their own API calls', async () => {
    await invoke('enterprise:mcp-list');
    await invoke('enterprise:mcp-refresh', ID);
    await invoke('enterprise:mcp-remove', ID);
    await invoke('enterprise:mcp-disconnect', ID);
    expect(calls.map((c) => c[0])).toEqual(['enterpriseMcpServers', 'enterpriseRefreshMcpTools', 'enterpriseRemoveMcpServer', 'enterpriseDisconnectMcpServer']);
  });
});
