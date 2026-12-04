import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('the prompt library, against a real database', () => {
  let pool, P, L, endTurn;
  const saved = {};
  let co, other, admin, member, outsider;

  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;

  async function user(k, email) {
    const { rows } = await pool.query('INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id', [uuid(k), email, email.split('@')[0]]);
    return rows[0].id;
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
    P = require('../companyPrompts');
    L = require('../usageLedger');
    L._reset(pool);
    const c = await pool.query("INSERT INTO companies (name, seats) VALUES ('Company A', 10), ('Company B', 5) RETURNING id");
    [co, other] = c.rows.map((r) => r.id);
    admin = await user(1, 'admin@example.com');
    member = await user(2, 'member@example.com');
    outsider = await user(3, 'outsider@example.com');
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($4, $5, 'member')", [co, admin, member, other, outsider]);
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('the migrations run again on a database that already has prompts, and drop an audience column an earlier build made', async () => {
    await pool.query(`ALTER TABLE company_prompts ADD COLUMN IF NOT EXISTS audience JSONB NOT NULL DEFAULT '{"all": true}'::jsonb`);
    await P.add(co, admin, { title: 'Kept', prompt: 'Still here' });
    await require('../migrations').runMigrations();
    expect((await P.listAll(co)).map((r) => r.title)).toEqual(['Kept']);
    expect((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'company_prompts' AND column_name = 'audience'")).rows).toEqual([]);
    await pool.query('DELETE FROM company_prompts');
  }, 120000);

  it('adds, changes, orders and removes prompts, per organization', async () => {
    const a = await P.add(co, admin, { title: 'Board report', prompt: 'Write the board report for last month.', attachmentHint: 'Attach the sales export' });
    const b = await P.add(co, admin, { title: 'Supplier email', prompt: 'Draft a supplier email.' });
    const x = await P.add(other, null, { title: 'Elsewhere', prompt: 'Other company' });
    expect(a.position).toBe(0);
    expect(b.position).toBe(1);
    expect(x.position).toBe(0);

    expect((await P.listForUser(co)).map((r) => r.title)).toEqual(['Board report', 'Supplier email']);
    expect((await P.listForUser(other)).map((r) => r.title)).toEqual(['Elsewhere']);

    await expect(P.update(co, x.id, admin, { title: 'Taken' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(P.remove(co, x.id)).rejects.toMatchObject({ code: 'not_found' });

    const changed = await P.update(co, a.id, admin, { enabled: false, title: 'Board report (old)' });
    expect(changed).toMatchObject({ title: 'Board report (old)', enabled: false, attachmentHint: 'Attach the sales export' });
    expect((await P.listForUser(co)).map((r) => r.title)).toEqual(['Supplier email']);

    const ordered = await P.reorder(co, [b.id, a.id]);
    expect(ordered.map((r) => r.id)).toEqual([b.id, a.id]);
    await expect(P.reorder(co, [b.id])).rejects.toMatchObject({ code: 'bad_order' });
    await expect(P.reorder(co, [b.id, x.id])).rejects.toMatchObject({ code: 'bad_order' });

    expect(await P.remove(co, a.id)).toEqual({ title: 'Board report (old)' });
    expect((await P.listAll(co)).map((r) => r.id)).toEqual([b.id]);
    await pool.query('DELETE FROM company_prompts');
  });

  it('stops at the limit per organization', async () => {
    await pool.query(
      `INSERT INTO company_prompts (company_id, title, prompt, position) SELECT $1, 'p' || g, 'x', g FROM generate_series(1, $2) g`,
      [co, P.PER_COMPANY]);
    await expect(P.add(co, admin, { title: 'One more', prompt: 'x' })).rejects.toMatchObject({ code: 'too_many', status: 409 });
    expect((await P.add(other, null, { title: 'Fine', prompt: 'x' })).title).toBe('Fine');
    await pool.query('DELETE FROM company_prompts');
  });

  it('counts each use from the ledger, the last 30 days and in all, including rolled-up months', async () => {
    const a = await P.add(co, admin, { title: 'Counted', prompt: 'x' });
    const x = await P.add(other, null, { title: 'Other', prompt: 'x' });
    expect(await P.recordUse(co, member, a.id)).toBe(false);
    await pool.query("INSERT INTO company_features (company_id, feature, enabled) VALUES ($1, 'promptLibrary', true)", [co]);
    require('../companyFeatures').bust();

    expect(await P.recordUse(co, member, a.id)).toBe(true);
    expect(await P.recordUse(co, member, a.id)).toBe(true);
    expect(await P.recordUse(co, member, x.id)).toBe(false);
    await L.flush();
    await pool.query(
      `INSERT INTO usage_tool_calls (created_at, company_id, tool_kind, source, tool) VALUES (NOW() - interval '40 days', $1, 'tool', 'prompt-library', $2)`,
      [co, a.id]);
    await pool.query(
      `INSERT INTO usage_monthly (month, company_id, kind, label, provider, tool, rows) VALUES ('2025-01-01', $1, 'tool', 'tool', 'prompt-library', $2, 5)`,
      [co, a.id]);

    const { rows } = await pool.query('SELECT company_id, user_id, tool_kind, source, tool FROM usage_tool_calls WHERE created_at > NOW() - interval \'1 day\'');
    expect(rows).toEqual([
      { company_id: co, user_id: member, tool_kind: 'tool', source: 'prompt-library', tool: a.id },
      { company_id: co, user_id: member, tool_kind: 'tool', source: 'prompt-library', tool: a.id },
    ]);
    const [row] = await P.listAll(co);
    expect(row).toMatchObject({ id: a.id, uses30d: 2, usesTotal: 8 });
    expect((await P.listAll(other))[0]).toMatchObject({ uses30d: 0, usesTotal: 0 });
  });

  it('prompts go with their organization', async () => {
    await pool.query('DELETE FROM companies WHERE id = $1', [other]);
    expect(Number((await pool.query('SELECT count(*) AS n FROM company_prompts WHERE company_id = $1', [other])).rows[0].n)).toBe(0);
  });
});
