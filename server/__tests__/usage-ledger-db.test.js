import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('the usage ledger, against a real database', () => {
  let pool, L, endTurn;
  const saved = {};
  let seq = 0;

  const n = async (sql, params) => (await pool.query(sql, params)).rows[0].n;
  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;

  async function user(email) {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id', [uuid(500 + seq), email, email.split('@')[0]]);
    return rows[0].id;
  }

  async function call({ at = 'NOW()', company = null, userId = null, conv = null, cost = 0.01, status = 'ok', label = 'command' } = {}) {
    await pool.query(
      `INSERT INTO usage_calls (created_at, company_id, user_id, conversation_id, label, provider, route, model_used, input_tokens, output_tokens, cost_usd, status, duration_ms)
       VALUES (${at}, $1, $2, $3, $4, 'anthropic', 'company_key', 'claude-sonnet', 100, 20, $5, $6, 50)`,
      [company, userId, conv, label, cost, status]);
  }

  async function tool({ at = 'NOW()', company = null, userId = null, conv = null, ok = true, bytes = 10 } = {}) {
    await pool.query(
      `INSERT INTO usage_tool_calls (created_at, company_id, user_id, conversation_id, tool_kind, source, tool, count, duration_ms, ok, bytes)
       VALUES (${at}, $1, $2, $3, 'data_source', 'erp', 'find', 1, 30, $4, $5)`,
      [company, userId, conv, ok, bytes]);
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    L = require('../usageLedger');
    L._reset(pool);
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('the migrations run again on a database that already has the ledger and its rows, and move tool failures out of unpriced_rows', async () => {
    await pool.query('ALTER TABLE usage_monthly DROP COLUMN failed_rows');
    await pool.query(`INSERT INTO usage_monthly (month, company_id, kind, label, tool, rows, unpriced_rows) VALUES ('2025-01-01', '', 'tool', 'data_source', 'find', 9, 3)`);
    await pool.query(`INSERT INTO usage_monthly (month, company_id, kind, label, rows, unpriced_rows) VALUES ('2025-01-01', '', 'call', 'command', 5, 2)`);
    await call();
    await tool();

    await require('../migrations').runMigrations();
    await require('../migrations').runMigrations();

    const { rows } = await pool.query('SELECT kind, rows, unpriced_rows, failed_rows FROM usage_monthly ORDER BY kind');
    expect(rows.map((r) => [r.kind, Number(r.rows), Number(r.unpriced_rows), Number(r.failed_rows)])).toEqual([['call', 5, 2, 0], ['tool', 9, 0, 3]]);
    expect(await n('SELECT count(*)::int AS n FROM usage_calls')).toBe(1);
    expect(await n('SELECT count(*)::int AS n FROM usage_tool_calls')).toBe(1);
    await pool.query('TRUNCATE usage_calls, usage_tool_calls, usage_monthly');
  }, 120000);

  it('the roll-up folds rows older than 13 months into monthly totals and deletes them, adding to totals already there', async () => {
    const co = uuid(1);
    const old = "date_trunc('month', NOW() - interval '15 months') + interval '3 days'";
    await call({ at: old, company: co });
    await call({ at: old, company: co, cost: null });
    await call({ at: old, company: co, status: 'error' });
    await tool({ at: old, company: co });
    await tool({ at: old, company: co, ok: false });
    await call({ company: co });
    await tool({ company: co });
    const month = (await pool.query(`SELECT date_trunc('month', NOW() - interval '15 months')::date AS m`)).rows[0].m;
    await pool.query(
      `INSERT INTO usage_monthly (month, company_id, kind, feature, label, provider, route, model, tool, rows, input_tokens, cost_usd, unpriced_rows, failed_rows)
       VALUES ($1, $2, 'call', '', 'command', 'anthropic', 'company_key', 'claude-sonnet', '', 4, 400, 1, 0, 1)`, [month, co]);

    const r = await L.rollUp({ db: pool });
    expect(r).toEqual({ calls: 3, tools: 2 });

    const { rows } = await pool.query('SELECT kind, rows, input_tokens, cost_usd, unpriced_rows, failed_rows, bytes FROM usage_monthly WHERE company_id = $1 ORDER BY kind', [co]);
    expect(rows.map((x) => [x.kind, Number(x.rows), Number(x.input_tokens), Number(x.cost_usd), Number(x.unpriced_rows), Number(x.failed_rows), Number(x.bytes)]))
      .toEqual([['call', 7, 700, 1.02, 1, 2, 0], ['tool', 2, 0, 0, 0, 1, 20]]);
    expect(await n('SELECT count(*)::int AS n FROM usage_calls')).toBe(1);
    expect(await n('SELECT count(*)::int AS n FROM usage_tool_calls')).toBe(1);

    expect(await L.rollUp({ db: pool })).toEqual({ calls: 0, tools: 0 });
    expect(await n('SELECT count(*)::int AS n FROM usage_monthly WHERE company_id = $1', [co])).toBe(2);
    await pool.query('TRUNCATE usage_calls, usage_tool_calls, usage_monthly');
  }, 60000);

  it('the monthly totals hold no person or chat', async () => {
    const { rows } = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'usage_monthly'`);
    const cols = rows.map((r) => r.column_name);
    expect(cols).toContain('company_id');
    expect(cols.filter((c) => /user|conversation|request/.test(c))).toEqual([]);
  });

  it('deleting a chat or all chats unlinks, wiping all data unlinks the person, deleting the account deletes; no one else is touched', async () => {
    const conv = require('../db/conversations');
    const { deleteAccount } = require('../accountDeletion');
    const me = await user('me@acme.test');
    const other = await user('other@acme.test');
    for (const c of ['chat-a', 'chat-b']) {
      await pool.query("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 'a chat')", [c, me]);
    }
    await call({ userId: me, conv: 'chat-a' }); await tool({ userId: me, conv: 'chat-a' });
    await call({ userId: me, conv: 'chat-b' }); await tool({ userId: me, conv: 'chat-b' });
    await call({ userId: me });
    await call({ userId: other, conv: 'chat-a' }); await tool({ userId: other });
    const mine = async () => [
      await n('SELECT count(*)::int AS n FROM usage_calls WHERE user_id = $1', [me]),
      await n('SELECT count(*)::int AS n FROM usage_tool_calls WHERE user_id = $1', [me]),
    ];

    const linked = async () => [
      await n('SELECT count(*)::int AS n FROM usage_calls WHERE user_id = $1 AND conversation_id IS NOT NULL', [me]),
      await n('SELECT count(*)::int AS n FROM usage_tool_calls WHERE user_id = $1 AND conversation_id IS NOT NULL', [me]),
    ];

    await conv.deleteConversation('chat-a', me);
    expect(await mine()).toEqual([3, 2]);
    expect(await linked()).toEqual([1, 1]);

    await conv.clearConversations(me);
    expect(await mine()).toEqual([3, 2]);
    expect(await linked()).toEqual([0, 0]);

    await conv.clearConversations(me, { allData: true });
    expect(await mine()).toEqual([0, 0]);
    expect(await n('SELECT count(*)::int AS n FROM usage_calls WHERE user_id IS NULL')).toBe(3);
    expect(await n('SELECT count(*)::int AS n FROM usage_calls WHERE conversation_id = $1', ['chat-a'])).toBe(1);

    await call({ userId: me });
    L.recordCall({ userId: me, label: 'command', model: 'anthropic/claude-sonnet-4.5', inputTokens: 1, outputTokens: 1 });
    expect(L._state.calls.length).toBe(1);
    await deleteAccount({ userId: me, sub: null }, { pool, redisClient: null, serviceKey: '', stripeModule: () => ({ stripe: {}, isConfigured: () => false }) });
    expect(L._state.calls.length).toBe(0);
    await L.flush();
    expect(await mine()).toEqual([0, 0]);
    expect(await n('SELECT count(*)::int AS n FROM users WHERE id = $1', [me])).toBe(0);

    expect(await n('SELECT count(*)::int AS n FROM usage_calls WHERE user_id = $1', [other])).toBe(1);
    expect(await n('SELECT count(*)::int AS n FROM usage_tool_calls WHERE user_id = $1', [other])).toBe(1);
    await pool.query('TRUNCATE usage_calls, usage_tool_calls, usage_monthly');
  }, 60000);

  it('deleting a company deletes its ledger rows and keeps its monthly totals', async () => {
    const C = require('../companies');
    const admin = await user('admin@acme.test');
    const { company } = await C.createCompany({ name: `Acme ${seq}`, seats: 5 });
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin')", [company.id, admin]);
    const elsewhere = uuid(2);
    await call({ company: company.id, userId: admin }); await tool({ company: company.id, userId: admin });
    await call({ company: company.id });
    await call({ company: elsewhere }); await tool({ company: elsewhere });
    await pool.query(`INSERT INTO usage_monthly (month, company_id, kind, label, rows) VALUES ('2025-01-01', $1, 'call', 'command', 3)`, [company.id]);

    await C.deleteCompany(company.id, { confirmName: company.name, deleteUserIds: [] });

    expect(await n('SELECT count(*)::int AS n FROM usage_calls WHERE company_id = $1', [company.id])).toBe(0);
    expect(await n('SELECT count(*)::int AS n FROM usage_tool_calls WHERE company_id = $1', [company.id])).toBe(0);
    expect(await n('SELECT count(*)::int AS n FROM usage_calls WHERE company_id = $1', [elsewhere])).toBe(1);
    expect(await n('SELECT count(*)::int AS n FROM usage_tool_calls WHERE company_id = $1', [elsewhere])).toBe(1);
    expect(await n('SELECT count(*)::int AS n FROM usage_monthly WHERE company_id = $1', [company.id])).toBe(1);
    await pool.query('TRUNCATE usage_calls, usage_tool_calls, usage_monthly');
  }, 60000);

  it('the export reads through a cursor in pages, for one company when asked', async () => {
    const a = uuid(3); const b = uuid(4);
    await pool.query(
      `INSERT INTO usage_calls (created_at, company_id, label, input_tokens)
       SELECT NOW() - (g || ' seconds')::interval, CASE WHEN g % 3 = 0 THEN $2::uuid ELSE $1::uuid END, 'command', g FROM generate_series(1, 2500) g`, [a, b]);
    const day = new Date().toISOString().slice(0, 10);
    const before = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    const ex = await L.openExport('calls', { from: before, to: day, company: a }, { db: pool });
    const chunks = [];
    for await (const c of ex.chunks()) chunks.push(c);
    expect(chunks.length).toBeGreaterThan(2);
    expect(ex.rows).toBe(1667);
    const lines = chunks.join('').trim().split('\n');
    expect(lines.length).toBe(1668);
    expect(lines.slice(1).every((l) => l.includes(a))).toBe(true);

    const all = await L.exportCsv('calls', { from: before, to: day }, { db: pool });
    expect(all.rows).toBe(2500);

    const { EventEmitter } = require('node:events');
    const stalled = new EventEmitter();
    stalled.writes = 0; stalled.write = () => { stalled.writes += 1; return stalled.writes === 1; }; stalled.end = () => {}; stalled.destroyed = false; stalled.destroy = () => { stalled.destroyed = true; };
    const before0 = pool.idleCount + pool.waitingCount;
    const r = await L.pipeExport(await L.openExport('calls', { from: before, to: day }, { db: pool }), stalled, { idleMs: 200 });
    expect(r.outcome).toBe('idle');
    expect(stalled.destroyed).toBe(true);
    expect(await n("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).toBe(0);
    expect(pool.idleCount + pool.waitingCount).toBeGreaterThanOrEqual(before0);
  }, 60000);
});
