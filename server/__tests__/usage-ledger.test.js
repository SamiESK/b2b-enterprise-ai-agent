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
      if (/^SELECT /.test(sql)) return { rows };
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
    expect(seen).toEqual(['BEGIN', 'SELECT date_trunc(\'month\', NOW()', 'INSERT INTO usage_monthly', 'INSERT INTO usage_monthly', 'DELETE FROM usage_calls', 'DELETE FROM usage_tool_calls', 'COMMIT', 'release']);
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
