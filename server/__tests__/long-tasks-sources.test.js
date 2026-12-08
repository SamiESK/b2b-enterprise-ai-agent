import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const SERVER_ID = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';

const saved = {};
const fresh = ['companyMcp', 'integrations/mcpClient', 'integrations/mcpLimits', 'integrations/mcpAuth', 'dataSourceJobs'];
let child, M, DJ, D, row;

function fakePool() {
  return {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ');
      if (/FROM company_mcp_servers WHERE id = \$1/.test(s)) return { rows: [row] };
      if (/FROM company_members/.test(s)) return { rows: [{ ok: 1 }] };
      return { rows: [], rowCount: 0 };
    },
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; },
    on() {},
  };
}

beforeAll(async () => {
  process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32);
  child = await new Promise((resolve, reject) => {
    const p = fork(path.join(HERE, 'fixtures/fakeJobMcp.js'), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    p.once('message', (m) => resolve({ p, url: `http://127.0.0.1:${m.port}/mcp` }));
    p.once('error', reject);
  });
  row = {
    id: SERVER_ID, company_id: 'c1', name: 'Sales', server_url: child.url, enabled_tools: ['start_export', 'get_result'], sign_in: 'shared', status: 'connected', access_token: null,
    tools_cache: [{ name: 'start_export', annotations: { readOnlyHint: true } }, { name: 'get_result', annotations: { readOnlyHint: true } }],
  };
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(SERVER, rel));
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('db', { pool: fakePool(), query: (...a) => fakePool().query(...a) });
  stub('safeFetch', { safeFetch: (u, init) => fetch(u, init), checkUrl: (u) => new URL(u) });
  for (const rel of fresh) { try { delete require.cache[require.resolve(path.join(SERVER, rel))]; } catch { } }
  M = require(path.join(SERVER, 'companyMcp'));
  DJ = require(path.join(SERVER, 'dataSourceJobs'));
  D = DJ.create({ callTool: M.callTool, taskCall: M.taskCall, resultText: M.resultText });
}, 30000);

afterAll(() => {
  for (const [p, m] of Object.entries(saved)) { if (m) require.cache[p] = m; else delete require.cache[p]; }
  for (const rel of fresh) { try { delete require.cache[require.resolve(path.join(SERVER, rel))]; } catch { } }
  child && child.p.kill();
});

afterEach(() => {
  delete process.env.LONG_TASK_POLL_TIMEOUT_MS;
  delete process.env.LONG_TASK_POLL_WAIT_MS;
  delete process.env.MCP_MAX_PARALLEL_SOURCE;
});

const job = (id) => ({ kind: 'convention', id, pollTool: 'get_result', cancelTool: null, afterSeconds: 5 });

describe('background polls go through the data source limits, with their own timeout', () => {
  it('a turn sees the job object of a real source, through the existing callTool', async () => {
    const r = await M.callTool(SERVER_ID, USER, 'start_export', { year: 2026 }, { jobs: true });
    expect(r.job).toEqual({ kind: 'convention', id: 'big:30000', pollTool: 'get_result', cancelTool: null, afterSeconds: 5 });
  });

  it('a 30,000-character result completes', async () => {
    const r = await D.poll(SERVER_ID, USER, job('big:30000'));
    expect(r.status).toBe('done');
    expect(r.text).toHaveLength(30000);
    expect(r.cut).toBeUndefined();
  });

  it('a 300,000-character result is cut while read, still completes, and keeps its true size for the note', async () => {
    const r = await D.poll(SERVER_ID, USER, job('big:300000'));
    expect(r.status).toBe('done');
    expect(r.cut).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(200000);
    expect(r.chars).toBeGreaterThan(200000);
  });

  it('a source that never answers a poll fails within the poll\'s own timeout', async () => {
    process.env.LONG_TASK_POLL_TIMEOUT_MS = '1500';
    const t0 = Date.now();
    await expect(D.poll(SERVER_ID, USER, job('slow'))).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('a poll waits only briefly for a free slot and says busy, so jobs never hold up lookups', async () => {
    process.env.MCP_MAX_PARALLEL_SOURCE = '1';
    process.env.LONG_TASK_POLL_WAIT_MS = '1000';
    const hold = M.callTool(SERVER_ID, USER, 'get_result', { job_id: 'slow' }, { timeoutMs: 3000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    await expect(D.poll(SERVER_ID, USER, job('running'))).rejects.toMatchObject({ code: 'busy' });
    await hold;
    expect(await D.poll(SERVER_ID, USER, job('running'))).toEqual({ status: 'running', progress: 'half' });
  }, 15000);
});
