import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('requests the agent could not do, against a real database', () => {
  let pool, L, page, endTurn;
  const saved = {};
  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;
  const CO = uuid(1);
  const OTHER_CO = uuid(2);
  const ME = uuid(11);
  const n = async (sql, params) => (await pool.query(sql, params)).rows[0].n;
  const period = () => ({ from: new Date(Date.now() - 86400000), to: new Date(Date.now() + 86400000), db: pool });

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
    page = require('../companyAdminPage');
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('the migrations run again on a database that already has the table and its rows', async () => {
    L.recordUnmet({ kind: 'diagram', companyId: CO, userId: ME });
    await L.flush();
    await require('../migrations').runMigrations();
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet')).toBe(1);
    await pool.query('TRUNCATE usage_unmet');
  }, 120000);

  it('the table holds only these columns, and refuses a kind that is not a short label', async () => {
    const { rows } = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'usage_unmet' ORDER BY ordinal_position`);
    expect(rows.map((r) => r.column_name)).toEqual(['id', 'created_at', 'request_id', 'company_id', 'user_id', 'feature', 'kind']);
    await expect(pool.query(`INSERT INTO usage_unmet (kind) VALUES ('please draw a map of the site')`)).rejects.toThrow(/check/i);
  });

  it('counts per kind for one organization and period, with the tools used in those answers', async () => {
    const req = uuid(101);
    for (const [kind, company, requestId] of [['diagram', CO, req], ['diagram', CO, null], ['image', CO, null], ['teleport', CO, null], ['none', CO, null], ['image', OTHER_CO, null]]) {
      L.recordUnmet({ kind, companyId: company, userId: ME });
      if (requestId) L._state.unmet[L._state.unmet.length - 1].request_id = requestId;
    }
    await L.flush();
    await pool.query(`INSERT INTO usage_unmet (created_at, company_id, kind) VALUES (NOW() - interval '40 days', $1, 'image')`, [CO]);
    await pool.query(`INSERT INTO usage_tool_calls (request_id, company_id, tool_kind, source, tool) VALUES ($1, $2, 'web_search', 'anthropic', 'web_search'), ($1, $2, 'web_search', 'anthropic', 'web_search'), ($1, $2, 'file', 'file', 'pdf')`, [req, CO]);

    expect(await page.unmetView(CO, period())).toEqual([
      { kind: 'diagram', count: 2, tools: [{ tool: 'file', count: 1 }, { tool: 'web_search', count: 1 }] },
      { kind: 'image', count: 1, tools: [] },
      { kind: 'other', count: 1, tools: [] },
    ]);
    expect(await page.unmetView(OTHER_CO, period())).toEqual([{ kind: 'image', count: 1, tools: [] }]);
    expect(await page.unmetView(uuid(3), period())).toEqual([]);
  });

  it('wiping all data unlinks the person, deleting the person or the organization deletes, and old rows go with the roll-up', async () => {
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet WHERE user_id = $1', [ME])).toBe(5);
    await L.unlinkUser(ME, { conversationId: 'chat-a', db: pool });
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet WHERE user_id = $1', [ME])).toBe(5);
    await L.unlinkUser(ME, { person: true, db: pool });
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet WHERE user_id = $1', [ME])).toBe(0);
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet')).toBe(6);

    L.recordUnmet({ kind: 'image', companyId: OTHER_CO, userId: ME });
    await L.flush();
    await L.forgetUser(ME, { db: pool });
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet')).toBe(6);

    await L.forgetCompany(CO, { db: pool });
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet')).toBe(1);

    await pool.query(`INSERT INTO usage_unmet (created_at, company_id, kind) VALUES (date_trunc('month', NOW() - interval '15 months') + interval '3 days', $1, 'image')`, [OTHER_CO]);
    await L.rollUp({ db: pool });
    expect(await n('SELECT count(*)::int AS n FROM usage_unmet')).toBe(1);
  }, 60000);
});
