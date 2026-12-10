import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('the tool_kind check on usage_tool_calls, against a real database', () => {
  let pool, endTurn, M, widen;
  const saved = {};
  const OLD = "CHECK (tool_kind IN ('data_source', 'tool', 'web_search', 'sandbox', 'file'))";

  const check = async () => (await pool.query(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS valid FROM pg_constraint
      WHERE conname = 'usage_tool_calls_tool_kind_check' AND conrelid = 'usage_tool_calls'::regclass`)).rows;
  const insert = (kind) => pool.query(
    `INSERT INTO usage_tool_calls (tool_kind, source, tool, count, duration_ms, ok, bytes) VALUES ($1, 'sandbox', 'run_python', 1, 5, true, 0)`, [kind]);
  const asBefore = async () => {
    await pool.query('ALTER TABLE usage_tool_calls DROP CONSTRAINT IF EXISTS usage_tool_calls_tool_kind_check');
    await pool.query(`DELETE FROM usage_tool_calls`);
    await pool.query(`ALTER TABLE usage_tool_calls ADD CONSTRAINT usage_tool_calls_tool_kind_check ${OLD}`);
  };

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    M = require('../migrations');
    await M.runMigrations();
    widen = M.STATEMENTS.find((s) => s.includes('usage_tool_calls_tool_kind_check'));
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('a new database gets the wide check, and a second boot leaves it as it is', async () => {
    const [first] = await check();
    expect(first.def).toContain("'code_task'");
    await M.runMigrations();
    expect(await check()).toEqual([first]);
  }, 60000);

  it('an older database keeps its rows, takes code_task and still refuses other kinds, without a scan', async () => {
    await asBefore();
    await insert('sandbox');
    await insert('data_source');
    await expect(insert('code_task')).rejects.toThrow(/tool_kind_check/);
    await pool.query(widen);
    const [after] = await check();
    expect(after.def).toContain("'code_task'");
    expect(after.valid).toBe(false);
    await insert('code_task');
    await expect(insert('other')).rejects.toThrow(/tool_kind_check/);
    expect((await pool.query('SELECT tool_kind FROM usage_tool_calls ORDER BY tool_kind')).rows.map((r) => r.tool_kind)).toEqual(['code_task', 'data_source', 'sandbox']);
    await pool.query(widen);
    expect(await check()).toEqual([after]);
  }, 60000);

  it('a busy table does not hold up the boot: the check is widened on the next start', async () => {
    await asBefore();
    const { Client } = require('pg');
    const other = new Client({ connectionString: URL_ });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT count(*) FROM usage_tool_calls');
      const t = Date.now();
      await pool.query(widen);
      expect(Date.now() - t).toBeLessThan(15000);
      expect((await check())[0].def).not.toContain('code_task');
    } finally {
      await other.query('ROLLBACK').catch(() => {});
      await other.end();
    }
    await pool.query(widen);
    expect((await check())[0].def).toContain("'code_task'");
  }, 60000);
});
