import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const P = require_('../usagePrices');
const L = require_('../usageLedger');
const UM = require_('../usageMeter');
const A = require_('../llmAuth');
const F = require_('../llmProviders/anthropicFormat');
const M = require_('../companyMcp');
const AN = require_('../agent/analysisLoop');
const DB = require_('../db');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER = '99999999-8888-4777-8666-555555555555';
const SECRET_TEXT = 'PATIENT RECORD 4471 confidential question';

function fakeDb(rows = []) {
  const seen = [];
  return {
    seen,
    async query(sql, params) {
      seen.push({ sql, params: params || [] });
      if (/SELECT secret FROM usage_ledger_secret/.test(sql)) return { rows: [{ secret: 'k'.repeat(64) }] };
      if (/^(SELECT|FETCH) /.test(sql)) return { rows };
      return { rows: [], rowCount: 0 };
    },
  };
}

function inserted(db, table, cols) {
  const out = [];
  for (const q of db.seen) {
    if (!q.sql.startsWith(`INSERT INTO ${table} `)) continue;
    for (let i = 0; i < q.params.length; i += cols.length) {
      out.push(Object.fromEntries(cols.map((c, j) => [c, q.params[i + j]])));
    }
  }
  return out;
}

const companyAuth = () => A.userAuth({ userId: USER, provider: 'anthropic', status: 'ok', apiKey: 'sk-ant-api03-test-' + 'x'.repeat(30), companyId: COMPANY, role: 'member' });

const savedQuery = DB.pool.query;
let db;
beforeEach(() => {
  db = fakeDb();
  L._reset(db);
  DB.pool.query = async () => ({ rows: [], rowCount: 0 });
});
afterAll(() => { DB.pool.query = savedQuery; });

describe('the price table', () => {
  it('prices Sonnet 5.5 at the list price, with cache reads and writes', () => {
    const usd = P.costOf({ provider: 'anthropic', model: 'claude-sonnet-5-5', input: 1000000, output: 100000, cacheRead: 1000000, cacheWrite: 1000000 });
    expect(usd).toBeCloseTo(2 + 1 + 0.10 + 2.50, 6);
  });

  it('prices Haiku 5.5 at $0.10 / $0.50 up to 100K prompt tokens, and the higher rate above', () => {
    expect(P.costOf({ provider: 'anthropic', model: 'claude-haiku-5-5', input: 100000, output: 1000 })).toBeCloseTo(0.01 + 0.0005, 8);
    expect(P.costOf({ provider: 'anthropic', model: 'claude-haiku-5-5', input: 200000, output: 1000 })).toBeCloseTo(0.1 + 0.0025, 8);
  });

  it('adds web searches at $10 per 1,000', () => {
    const base = P.costOf({ provider: 'anthropic', model: 'claude-opus-5-5', input: 0, output: 0 });
    expect(P.costOf({ provider: 'anthropic', model: 'claude-opus-5-5', webSearches: 3 })).toBeCloseTo(base + 0.03, 8);
  });

  it('gives no cost for a model it has no confirmed price for, never a guess', () => {
    expect(P.costOf({ provider: 'openai', model: 'gpt-6.1-terra', input: 10, output: 10 })).toBeNull();
    expect(P.costOf({ provider: 'anthropic', model: 'claude-haiku-4-5', input: 10 })).toBeNull();
  });

  it('local embeddings cost nothing', () => {
    expect(P.costOf({ provider: 'local', model: 'embedding', input: 5000 })).toBe(0);
  });

  it('every version is dated and an old row keeps the price of its version', () => {
    for (const v of P.VERSIONS) expect(v.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(P.byVersion('2026-12-04')).toBe(P.VERSIONS[0]);
    expect(P.current(new Date('2027-06-01')).version >= '2026-12-04').toBe(true);
  });
});

describe('Anthropic usage keeps cache writes and web searches', () => {
  it('normalizeUsage carries both as extra fields', () => {
    const u = F.normalizeUsage({ input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, server_tool_use: { web_search_requests: 2 } });
    expect(u).toEqual({ prompt_tokens: 1050, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 50 }, web_search_requests: 2 });
    expect(L.tokensOf(u)).toEqual({ input: 100, output: 40, cacheRead: 900, cacheWrite: 50, webSearches: 2, source: 'provider' });
  });

  it('addUsage sums web searches across paused turns', () => {
    const a = F.addUsage(null, { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 1 } });
    const b = F.addUsage(a, { input_tokens: 2, output_tokens: 2, server_tool_use: { web_search_requests: 2 } });
    expect(b.server_tool_use.web_search_requests).toBe(3);
    expect(b.input_tokens).toBe(3);
  });
});

describe('a normal chat request', () => {
  it('writes one call row with the request, chat, company, route, tokens and cost, and no text', async () => {
    await A.runWithLlmAuth(companyAuth(), async () => {
      const txn = UM.startTxn({ label: 'command', userId: USER, kind: 'command', conversationId: 'qm_1_abc' });
      UM.meterLLM(USER, {
        model: 'anthropic/claude-sonnet-5.5', endpoint: 'command', durationMs: 4200,
        usage: F.normalizeUsage({ input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 20000 }),
        inputText: SECRET_TEXT, outputText: SECRET_TEXT,
      });
      await L.flush();
      const rows = inserted(db, 'usage_calls', L.CALL_COLS);
      expect(rows).toHaveLength(1);
      const r = rows[0];
      expect(r.request_id).toBe(txn.id);
      expect(r.conversation_id).toBe('qm_1_abc');
      expect(r.company_id).toBe(COMPANY);
      expect(r.user_id).toBe(USER);
      expect(r.feature).toBe('command');
      expect(r.label).toBe('command');
      expect(r.provider).toBe('anthropic');
      expect(r.route).toBe('company_key');
      expect(r.model_asked).toBe('anthropic/claude-sonnet-5.5');
      expect(r.model_used).toBe('claude-sonnet-5-5');
      expect([r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens]).toEqual([1000, 200, 20000, 0]);
      expect(r.token_source).toBe('provider');
      expect(r.duration_ms).toBe(4200);
      expect(r.price_version).toBe('2026-12-04');
      expect(r.cost_usd).toBeCloseTo((1000 * 2 + 200 * 10 + 20000 * 0.10) / 1e6, 10);
    });
    expect(JSON.stringify(db.seen)).not.toContain('PATIENT');
  });

  it('a chat id given after the first call is added to that request\'s rows', async () => {
    await A.runWithLlmAuth(companyAuth(), async () => {
      const txn = UM.startTxn({ label: 'command', userId: USER, kind: 'command' });
      UM.meterLLM(USER, { model: 'anthropic/claude-haiku-5.5', endpoint: 'title', usage: { prompt_tokens: 10, completion_tokens: 2 } });
      L.setConversation(txn, 'qm_2_new');
      await L.flush();
      expect(inserted(db, 'usage_calls', L.CALL_COLS)[0].conversation_id).toBe('qm_2_new');
    });
  });

  it('a call with no usage from the provider is marked as an estimate', async () => {
    await A.runWithLlmAuth(companyAuth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      UM.meterLLM(USER, { model: 'anthropic/claude-haiku-5.5', endpoint: 'memory-extract', inputText: 'abcd'.repeat(10), outputText: 'ab' });
      await L.flush();
      const r = inserted(db, 'usage_calls', L.CALL_COLS)[0];
      expect(r.token_source).toBe('estimate');
      expect(r.label).toBe('memory-extract');
    });
    expect(JSON.stringify(db.seen)).not.toContain('abcdabcd');
  });
});

describe('a web search turn', () => {
  it('counts the searches on the call and adds a web search tool row', async () => {
    await A.runWithLlmAuth(companyAuth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      UM.meterLLM(USER, { model: 'anthropic/claude-sonnet-5.5', endpoint: 'command', usage: F.normalizeUsage({ input_tokens: 500, output_tokens: 100, server_tool_use: { web_search_requests: 4 } }) });
      await L.flush();
      const call = inserted(db, 'usage_calls', L.CALL_COLS)[0];
      expect(call.web_searches).toBe(4);
      expect(call.cost_usd).toBeCloseTo((500 * 2 + 100 * 10) / 1e6 + 0.04, 10);
      const tool = inserted(db, 'usage_tool_calls', L.TOOL_COLS)[0];
      expect([tool.tool_kind, tool.tool, tool.count]).toEqual(['web_search', 'web_search', 4]);
    });
  });
});

describe('a lookup with data source tools', () => {
  it('records the source and tool name, time and size, never the arguments or the result', async () => {
    const sources = [{ id: 's1', name: 'datafabric', ready: true, tools: [{ name: 'find_records', description: 'Find', inputSchema: { type: 'object', properties: {} } }] }];
    const extra = M.stepTools(sources, USER, { call: async () => ({ text: SECRET_TEXT, isError: false, cut: false }) });
    await A.runWithLlmAuth(companyAuth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      await extra.run('datafabric__find_records', { filters: [{ field: 'name', value: SECRET_TEXT }] });
      const bad = M.stepTools(sources, USER, { call: async () => { throw new Error('signed out'); } });
      await expect(bad.run('datafabric__find_records', {})).rejects.toThrow();
      await L.flush();
    });
    const rows = inserted(db, 'usage_tool_calls', L.TOOL_COLS);
    expect(rows.map((r) => [r.tool_kind, r.source, r.tool, r.ok])).toEqual([
      ['data_source', 'datafabric', 'find_records', true],
      ['data_source', 'datafabric', 'find_records', false],
    ]);
    expect(rows[0].bytes).toBeGreaterThan(0);
    expect(rows[0].company_id).toBe(COMPANY);
    expect(JSON.stringify(db.seen)).not.toContain('PATIENT');
  });
});

describe('a code task run', () => {
  it('is recorded under its own kind, apart from data analysis', async () => {
    const CT = require_('../agent/codeTasks');
    const call = { id: 'c1', type: 'function', function: { name: 'run_python', arguments: JSON.stringify({ code: `print("${SECRET_TEXT}")` }) } };
    const turns = [{ choices: [{ message: { content: '', tool_calls: [call] } }] }, { choices: [{ message: { content: 'Made it.' } }] }];
    await A.runWithLlmAuth(companyAuth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      await AN.runAnalysis({
        userId: USER, task: 'a QR code', files: [], profile: CT.PROFILE,
        deps: { complete: async () => turns.shift(), run: async () => ({ ok: true, stdout: SECRET_TEXT, stderr: '', charts: [], tables: [], files: [], refused: [], timedOut: false, stopped: null }) },
      });
      await L.flush();
    });
    const rows = inserted(db, 'usage_tool_calls', L.TOOL_COLS);
    expect(rows.map((r) => [r.tool_kind, r.source, r.tool, r.ok])).toEqual([['code_task', 'sandbox', 'run_python', true]]);
    expect(L.TOOL_KINDS).toContain('code_task');
    expect(L.TOOL_KINDS).toContain('sandbox');
    expect(JSON.stringify(db.seen)).not.toContain('PATIENT');
    const migrations = readFileSync(path.join(HERE, '..', 'migrations.js'), 'utf8');
    expect(migrations).toContain("CHECK (tool_kind IN ('data_source', 'tool', 'web_search', 'sandbox', 'file', 'code_task'))");
  });
});

describe('an analysis run', () => {
  it('records each sandbox run, and not the code or its output', async () => {
    const call = { id: 'c1', type: 'function', function: { name: 'run_python', arguments: JSON.stringify({ code: `print("${SECRET_TEXT}")` }) } };
    const turns = [{ choices: [{ message: { content: '', tool_calls: [call] } }] }, { choices: [{ message: { content: 'Total 355.' } }] }];
    await A.runWithLlmAuth(companyAuth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      await AN.runAnalysis({
        userId: USER, task: 'total', files: [],
        deps: { complete: async () => turns.shift(), run: async () => ({ ok: true, stdout: SECRET_TEXT, stderr: '', charts: [], tables: [], timedOut: false, stopped: null }) },
      });
      await L.flush();
    });
    const rows = inserted(db, 'usage_tool_calls', L.TOOL_COLS);
    expect(rows.map((r) => [r.tool_kind, r.tool, r.ok])).toEqual([['sandbox', 'run_python', true]]);
    expect(JSON.stringify(db.seen)).not.toContain('PATIENT');
  });
});

describe('writing never gets in the way of a request', () => {
  it('a failing database only logs', async () => {
    L._reset({ async query() { throw new Error('db down'); } });
    L.recordTool({ kind: 'file', tool: 'pptx', bytes: 10 });
    await expect(L.flush()).resolves.toBeUndefined();
  });

  it('a full queue drops rows instead of growing', () => {
    L._reset(db);
    L._state.enabled = true;
    for (let i = 0; i < L.QUEUE_MAX + 50; i++) L._state.tools.length < L.QUEUE_MAX ? L._state.tools.push({}) : L.recordTool({ kind: 'tool' });
    expect(L._state.tools.length).toBe(L.QUEUE_MAX);
    expect(L._state.dropped).toBeGreaterThan(0);
    L._reset(db);
  });
});

describe('the roll-up after 13 months', () => {
  it('moves old rows into monthly totals and deletes them, in one transaction', async () => {
    const seen = [];
    const client = {
      async query(sql, params) { seen.push(sql.trim().split(/\s+/).slice(0, 3).join(' ')); if (/date_trunc\('month', NOW\(\)/.test(sql)) return { rows: [{ at: new Date('2025-11-01') }] }; return { rows: [], rowCount: 2 }; },
      release() { seen.push('release'); },
    };
    const r = await L.rollUp({ db: { connect: async () => client } });
    expect(seen).toEqual(['BEGIN', 'SELECT date_trunc(\'month\', NOW()', 'INSERT INTO usage_monthly', 'INSERT INTO usage_monthly', 'DELETE FROM usage_calls', 'DELETE FROM usage_tool_calls', 'DELETE FROM usage_unmet', 'COMMIT', 'release']);
    expect(r).toEqual({ calls: 2, tools: 2 });
  });

  it('a failure rolls back and deletes nothing', async () => {
    const seen = [];
    const client = {
      async query(sql) { seen.push(sql.trim().split(/\s+/)[0]); if (/^INSERT/.test(sql.trim())) throw new Error('x'); return { rows: [{ at: new Date() }] }; },
      release() {},
    };
    await expect(L.rollUp({ db: { connect: async () => client } })).rejects.toThrow('x');
    expect(seen).toContain('ROLLBACK');
    expect(seen).not.toContain('DELETE');
  });
});

describe('deleting a person, a chat or a company', () => {
  const OTHER = '77777777-8888-4777-8666-555555555555';

  it('deletes the person\'s rows, and their rows still waiting in the queue', async () => {
    await A.runWithLlmAuth(companyAuth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      L.recordTool({ kind: 'tool', tool: 'mine' });
    });
    L.recordTool({ kind: 'tool', tool: 'theirs', userId: OTHER });
    const r = await L.forgetUser(USER, { db });
    expect(r).toEqual({ calls: 0, tools: 0 });
    expect(L._state.tools.map((t) => t.tool)).toEqual(['theirs']);
    const dels = db.seen.filter((q) => /^DELETE/.test(q.sql));
    expect(dels.map((q) => [q.sql, q.params])).toEqual([
      ['DELETE FROM usage_calls WHERE user_id = $1', [USER]],
      ['DELETE FROM usage_tool_calls WHERE user_id = $1', [USER]],
      ['DELETE FROM usage_unmet WHERE user_id = $1', [USER]],
    ]);
  });

  it('deleting one chat unlinks that chat from the person\'s rows and keeps the costs, queued rows too', async () => {
    L.recordTool({ kind: 'tool', tool: 'a', userId: USER });
    L._state.tools[0].conversation_id = 'chat-1';
    L.recordTool({ kind: 'tool', tool: 'b', userId: USER });
    L._state.tools[1].conversation_id = 'chat-2';
    await L.unlinkUser(USER, { conversationId: 'chat-1', db });
    expect(L._state.tools.map((t) => [t.tool, t.user_id, t.conversation_id])).toEqual([['a', USER, null], ['b', USER, 'chat-2']]);
    const ups = db.seen.filter((q) => /^(UPDATE|DELETE)/.test(q.sql));
    expect(ups.map((q) => [q.sql, q.params])).toEqual([
      ['UPDATE usage_calls SET conversation_id = NULL WHERE user_id = $1 AND conversation_id = $2', [USER, 'chat-1']],
      ['UPDATE usage_tool_calls SET conversation_id = NULL WHERE user_id = $1 AND conversation_id = $2', [USER, 'chat-1']],
    ]);
  });

  it('clearing all chats unlinks every chat and keeps the person; wiping all data unlinks the person too', async () => {
    L.recordTool({ kind: 'tool', tool: 'a', userId: USER });
    L._state.tools[0].conversation_id = 'chat-1';
    await L.unlinkUser(USER, { db });
    expect(L._state.tools.map((t) => [t.user_id, t.conversation_id])).toEqual([[USER, null]]);
    await L.unlinkUser(USER, { person: true, db });
    expect(L._state.tools.map((t) => [t.user_id, t.conversation_id])).toEqual([[null, null]]);
    const ups = db.seen.filter((q) => /^(UPDATE|DELETE)/.test(q.sql)).map((q) => q.sql);
    expect(ups).toEqual([
      'UPDATE usage_calls SET conversation_id = NULL WHERE user_id = $1 AND conversation_id IS NOT NULL',
      'UPDATE usage_tool_calls SET conversation_id = NULL WHERE user_id = $1 AND conversation_id IS NOT NULL',
      'UPDATE usage_calls SET conversation_id = NULL, user_id = NULL WHERE user_id = $1',
      'UPDATE usage_tool_calls SET conversation_id = NULL, user_id = NULL WHERE user_id = $1',
      'UPDATE usage_unmet SET user_id = NULL WHERE user_id = $1',
    ]);
  });

  it('"Wipe all data" asks the server to unlink the person; "Clear all chats" does not', () => {
    const route = readFileSync(path.resolve(HERE, '..', 'routes/conversations.js'), 'utf8');
    expect(route).toMatch(/clearConversations\(userId, \{ allData: req\.query && req\.query\.scope === 'all' \}\)/);
    const api = readFileSync(path.resolve(HERE, '..', 'apiClient.js'), 'utf8');
    expect(api).toMatch(/allData \? '\/api\/conversations\?scope=all' : '\/api\/conversations'/);
    const ipc = readFileSync(path.resolve(HERE, '..', '..', 'desktop/ipc/conversations.js'), 'utf8');
    const wipe = ipc.slice(ipc.indexOf('ipcMain.handle("wipe-all-data"'));
    expect(wipe).toMatch(/await clearConversations\(userId, \{ allData: true \}\)/);
    const clear = ipc.slice(ipc.indexOf('ipcMain.handle("clear-chat-history"'), ipc.indexOf('ipcMain.handle("wipe-all-data"'));
    expect(clear).not.toMatch(/allData/);
  });

  it('deleting a company deletes its detail rows and keeps the monthly totals, which hold no person', async () => {
    await L.forgetCompany(COMPANY, { db });
    const dels = db.seen.filter((q) => /^DELETE/.test(q.sql)).map((q) => q.sql);
    expect(dels).toEqual(['DELETE FROM usage_calls WHERE company_id = $1', 'DELETE FROM usage_tool_calls WHERE company_id = $1', 'DELETE FROM usage_unmet WHERE company_id = $1']);
    const mig = readFileSync(path.resolve(HERE, '..', 'migrations.js'), 'utf8');
    const monthly = mig.slice(mig.indexOf('CREATE TABLE IF NOT EXISTS usage_monthly'), mig.indexOf('ALTER TABLE usage_monthly ENABLE ROW LEVEL SECURITY'));
    expect(monthly).not.toMatch(/user_id|conversation_id|request_id/);
  });

  it('account and company deletion delete; chat deletion unlinks', () => {
    const read = (f) => readFileSync(path.resolve(HERE, '..', f), 'utf8');
    const acct = read('accountDeletion.js');
    expect(acct.indexOf("forgetUser(userId, { db: pool })")).toBeGreaterThan(0);
    expect(acct.indexOf("forgetUser(userId, { db: pool })")).toBeLessThan(acct.indexOf('DELETE FROM users WHERE id = $1'));
    const co = read('companies.js');
    expect(co.indexOf('forgetCompany(company.id, { db: pool })')).toBeGreaterThan(0);
    expect(co.indexOf('forgetCompany(company.id, { db: pool })')).toBeLessThan(co.indexOf("DELETE FROM companies WHERE id = $1"));
    const conv = read('db/conversations.js');
    expect(conv).toMatch(/unlinkUser\(userId, \{ conversationId: convId, db: pool \}\);\s*await pool\.query\(\s*'DELETE FROM conversations WHERE id = \$1 AND user_id = \$2'/);
    expect(conv).toMatch(/unlinkUser\(userId, \{ person: allData === true, db: pool \}\);\s*await pool\.query\('DELETE FROM conversations WHERE user_id = \$1'/);
    expect(conv).not.toMatch(/forgetUser/);
  });
});

describe('shutdown and sizes', () => {
  it('shutdown writes the queued rows before the database pool closes', () => {
    const idx = readFileSync(path.resolve(HERE, '..', 'index.js'), 'utf8');
    const fn = idx.slice(idx.indexOf('async function shutdown('));
    expect(fn.indexOf("require('./usageLedger').drain(")).toBeGreaterThan(0);
    expect(fn.indexOf("require('./usageLedger').drain(")).toBeLessThan(fn.indexOf('await pool.end()'));
  });

  it('drain writes what is queued', async () => {
    L.recordTool({ kind: 'file', tool: 'pptx', bytes: 10 });
    await L.drain(1000);
    expect(L._state.tools.length).toBe(0);
    expect(inserted(db, 'usage_tool_calls', L.TOOL_COLS).length).toBe(1);
  });

  it('drain keeps writing until the queue is empty, even when a flush is already running', async () => {
    const slow = fakeDb();
    const q0 = slow.query;
    slow.query = async (sql, params) => { await new Promise((r) => setTimeout(r, 20)); return q0(sql, params); };
    L._reset(slow);
    for (let i = 0; i < 300; i++) { L.recordTool({ kind: 'tool', tool: `t${i}` }); L.recordCall({ label: 'x', model: 'anthropic/claude-sonnet-5.5', inputTokens: 1, outputTokens: 1 }); }
    L.recordTool({ kind: 'tool', tool: 'late' });
    expect(L._state.flushing).toBeTruthy();
    expect(await L.drain(5000)).toBe(true);
    expect(L._state.calls.length + L._state.tools.length).toBe(0);
    expect(inserted(slow, 'usage_tool_calls', L.TOOL_COLS).length).toBe(301);
    expect(inserted(slow, 'usage_calls', L.CALL_COLS).length).toBe(300);
  });

  it('drain gives up when the time is up', async () => {
    L._reset({ query: () => new Promise(() => {}) });
    for (let i = 0; i < 10; i++) L.recordTool({ kind: 'tool' });
    const t0 = Date.now();
    expect(await L.drain(100)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
    L._reset(db);
  });

  it('counts a result\'s size without turning it into one JSON string', () => {
    const big = { rows: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `row ${i}`, ok: true })) };
    const saved = JSON.stringify;
    let calls = 0;
    JSON.stringify = (...a) => { calls += 1; return saved(...a); };
    let n;
    try { n = L.sizeOf(big); } finally { JSON.stringify = saved; }
    expect(calls).toBe(0);
    const exact = Buffer.byteLength(JSON.stringify(big));
    expect(n).toBeGreaterThan(exact * 0.8);
    expect(n).toBeLessThan(exact * 1.2);
    expect(L.sizeOf('héllo')).toBe(8);
    const loop = { a: 1 }; loop.self = loop;
    expect(L.sizeOf(loop)).toBeGreaterThan(0);
  });

  it('a data source result is measured by its text', () => {
    const src = readFileSync(path.resolve(HERE, '..', 'companyMcp.js'), 'utf8');
    expect(src).toMatch(/sizeOf\(r && typeof r\.text === 'string' \? r\.text : r\)/);
  });
});

describe('the roll-up keeps failures apart from unpriced rows', () => {
  it('tool failures go in failed_rows, and unpriced_rows is only for calls with no price', () => {
    const src = readFileSync(path.resolve(HERE, '..', 'usageLedger.js'), 'utf8');
    const tools = src.slice(src.indexOf("'tool', COALESCE(feature, '')"), src.indexOf('DELETE FROM usage_calls WHERE created_at < $1'));
    expect(tools).toMatch(/0, 0, 0, 0, 0, 0, 0, COUNT\(\*\) FILTER \(WHERE NOT ok\)/);
    expect(tools).not.toMatch(/unpriced_rows = m\.unpriced_rows/);
    expect(tools).toMatch(/failed_rows = m\.failed_rows \+ EXCLUDED\.failed_rows/);
  });
});

describe('the export', () => {
  const row = (over = {}) => Object.fromEntries(L.CALL_COLS.map((c) => [c, null]).concat(Object.entries({ created_at: new Date('2026-12-04T10:00:00Z'), user_id: USER, label: 'command', ...over })));

  it('replaces user ids with a stable anonymous code', async () => {
    const d = fakeDb([row(), row()]);
    const a = await L.exportCsv('calls', { month: '2026-12' }, { db: d });
    const lines = a.csv.trim().split('\n');
    expect(lines[0].split(',')).toContain('user_code');
    expect(lines[0].split(',')).not.toContain('user_id');
    expect(a.csv).not.toContain(USER);
    const code = L.anonymous(USER, 'k'.repeat(64));
    expect(code).toMatch(/^u_[0-9a-f]{16}$/);
    expect(lines[1]).toContain(code);
    expect(lines[2]).toContain(code);
    expect(L.anonymous(USER, 'k'.repeat(64))).toBe(code);
    expect(L.anonymous(USER, 'j'.repeat(64))).not.toBe(code);
  });

  it('asks only for the period and never for names or emails', async () => {
    const d = fakeDb([]);
    await L.exportCsv('tools', { from: '2026-12-01', to: '2026-12-15' }, { db: d });
    const q = d.seen.find((x) => /FROM usage_tool_calls/.test(x.sql));
    expect(q.sql).not.toMatch(/users|companies|email|name\b/);
    expect(q.params.map((p) => p.toISOString())).toEqual(['2026-12-01T00:00:00.000Z', '2026-12-16T00:00:00.000Z']);
  });

  it('refuses a bad period or kind', async () => {
    await expect(L.exportCsv('calls', { month: '2026-13' }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
    await expect(L.exportCsv('calls', {}, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
    await expect(L.exportCsv('people', { month: '2026-12' }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a period longer than the 13 months kept, or a day that does not exist', async () => {
    await expect(L.exportCsv('calls', { from: '1970-01-01', to: '2100-01-01' }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
    await expect(L.exportCsv('calls', { from: '2025-11-01', to: '2026-12-01' }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
    await expect(L.exportCsv('calls', { from: '2026-02-31', to: '2026-03-02' }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
    await expect(L.exportCsv('calls', { month: '2026-12', from: '2026-12-01', to: '2026-12-02' }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
    await expect(L.exportCsv('calls', { from: '2025-11-01', to: '2026-11-30' }, { db: fakeDb() })).resolves.toMatchObject({ rows: 0 });
  });

  it('filters by company when one is given, and refuses one that is not a company id', async () => {
    const d = fakeDb([]);
    await L.exportCsv('calls', { month: '2026-12', company: COMPANY }, { db: d });
    const q = d.seen.find((x) => /FROM usage_calls/.test(x.sql));
    expect(q.sql).toMatch(/company_id = \$3/);
    expect(q.params[2]).toBe(COMPANY);
    await expect(L.exportCsv('calls', { month: '2026-12', company: "x' OR 1=1" }, { db: fakeDb() })).rejects.toMatchObject({ status: 400 });
  });

  it('streams the rows through a cursor in pages instead of one query and one string', async () => {
    const rows = Array.from({ length: 1000 }, () => row());
    let fetches = 0;
    const seen = [];
    const client = {
      async query(sql) {
        seen.push(sql.split(' ')[0]);
        if (/SELECT secret FROM usage_ledger_secret/.test(sql)) return { rows: [{ secret: 'k'.repeat(64) }] };
        if (/^FETCH /.test(sql)) { fetches += 1; return { rows: fetches <= 2 ? rows : [] }; }
        return { rows: [], rowCount: 0 };
      },
      release() { seen.push('release'); },
    };
    const ex = await L.openExport('calls', { month: '2026-12' }, { db: { query: client.query, connect: async () => client } });
    const chunks = [];
    for await (const c of ex.chunks()) chunks.push(c);
    expect(chunks.length).toBe(3);
    expect(ex.rows).toBe(2000);
    expect(seen.filter((x) => x !== 'INSERT' && x !== 'SELECT')).toEqual(['BEGIN', 'DECLARE', 'FETCH', 'FETCH', 'FETCH', 'COMMIT', 'release']);
  });

  it('a caller that stops reading is cut off after the idle time: the transaction ends, the connection goes back, the response ends', async () => {
    const { EventEmitter } = require_('node:events');
    const rows = Array.from({ length: 1000 }, () => row());
    const seen = [];
    const client = {
      async query(sql) {
        seen.push(sql.split(' ')[0]);
        if (/SELECT secret FROM usage_ledger_secret/.test(sql)) return { rows: [{ secret: 'k'.repeat(64) }] };
        if (/^FETCH /.test(sql)) return { rows };
        return { rows: [], rowCount: 0 };
      },
      release() { seen.push('release'); },
    };
    const ex = await L.openExport('calls', { month: '2026-12' }, { db: { query: client.query, connect: async () => client } });
    const res = new EventEmitter();
    res.writes = 0; res.ended = false; res.destroyed = false;
    res.write = () => { res.writes += 1; return res.writes === 1; };
    res.end = () => { res.ended = true; };
    res.destroy = () => { res.destroyed = true; };
    const t0 = Date.now();
    const r = await L.pipeExport(ex, res, { idleMs: 50 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.outcome).toBe('idle');
    expect(res.writes).toBe(2);
    expect(res.destroyed).toBe(true);
    expect(res.ended).toBe(false);
    expect(seen.slice(-2)).toEqual(['COMMIT', 'release']);
    expect(res.listenerCount('close') + res.listenerCount('drain')).toBe(0);
  });

  it('a caller that keeps reading gets the whole export', async () => {
    const { EventEmitter } = require_('node:events');
    const d = fakeDb([row(), row()]);
    const ex = await L.openExport('calls', { month: '2026-12' }, { db: d });
    const res = new EventEmitter();
    let body = ''; let ended = false;
    res.write = (c) => { body += c; setImmediate(() => res.emit('drain')); return false; };
    res.end = () => { ended = true; };
    const r = await L.pipeExport(ex, res, { idleMs: 1000 });
    expect(r).toEqual({ outcome: 'done', rows: 2 });
    expect(ended).toBe(true);
    expect(body.trim().split('\n').length).toBe(3);
  });

  it('the staff route writes the export as it is read, not as one string', () => {
    const src = readFileSync(path.resolve(HERE, '..', 'routes/admin.js'), 'utf8');
    const route = src.slice(src.indexOf("router.get('/usage/export'"));
    expect(route).toMatch(/openExport\(/);
    expect(route).toMatch(/pipeExport\(ex, res\)/);
    expect(route).toMatch(/company: str\(q\.company\)/);
    expect(route).not.toMatch(/res\.send\(/);
  });

  it('a cell that a spreadsheet would run as a formula is made safe', () => {
    expect(L.csvCell('=1+1')).toBe("'=1+1");
    expect(L.csvCell('-5')).toBe('-5');
    expect(L.csvCell('a,b')).toBe('"a,b"');
  });
});

describe('wiring', () => {
  const read = (f) => readFileSync(path.resolve(HERE, '..', f), 'utf8');

  it('the ledger tables hold no text columns for questions, answers, arguments or results', () => {
    const mig = read('migrations.js');
    const at = mig.indexOf('CREATE TABLE IF NOT EXISTS usage_calls');
    const block = mig.slice(at, mig.indexOf('usage_ledger_secret ENABLE ROW LEVEL SECURITY'));
    expect(block).not.toMatch(/\b(prompt|answer|question|arguments|args|result|content|text)\b\s+TEXT/i);
    for (const t of ['usage_calls', 'usage_tool_calls', 'usage_monthly', 'usage_ledger_secret']) {
      expect(mig).toContain(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
    }
  });

  it('every model call, embedding, file and tool is recorded where it happens', () => {
    expect(read('usageMeter.js')).toMatch(/L\.recordCall\(\{/);
    expect(read('usageMeter.js')).toMatch(/L\.recordEmbedding\(/);
    expect(read('routes/ai.js')).toMatch(/recordTool\(\{ kind: 'file'/);
    expect(read('routes/ai.js')).toMatch(/_costTxn\.meta\.conversationId = conversationId \|\| null;/);
    expect(read('agent/stepLoop.js')).toMatch(/recordTool\(\{ kind: 'tool', source: 'built-in'/);
    expect(read('jobs.js')).toMatch(/setInterval\(rollUpUsageLedger, LEDGER_ROLLUP_MS\)/);
    expect(read('routes/admin.js')).toMatch(/router\.get\('\/usage\/export'/);
  });
});
