import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// A company's policies (ADR 0037, addendum 2026-11-06) against a REAL
// Postgres: the upsert decides which choice CHANGED and moves only that one's
// `since`, which is SQL and only worth trusting once a database has run it.
// CI has no database, so this runs when QM_TEST_DATABASE_URL names one, e.g.
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/company-policies-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('a company\'s policies against a real database', () => {
  let pool, P, endTurn, co, other, admin;
  const saved = {};

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s)
      || /\b(companies|company_policies)\b/.test(s);
    const run = STATEMENTS.filter(wanted);
    expect(run.some((s) => /CREATE TABLE IF NOT EXISTS company_policies/.test(s))).toBe(true);
    for (const s of run) await pool.query(s);
    P = require('../companyPolicies');
    const c = await pool.query("INSERT INTO companies (name, seats) VALUES ('GOFSCO', 10), ('MODHS', 5) RETURNING id");
    co = c.rows[0].id; other = c.rows[1].id;
    const u = await pool.query("INSERT INTO users (supabase_id, email, name) VALUES ('00000000-0000-4000-8000-000000000001', 'jordan@gofsco.com', 'Jordan') RETURNING id");
    admin = u.rows[0].id;
  }, WAIT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const since = async (id) => (await pool.query('SELECT screen_context_at, magic_dot_at, running_apps_at FROM company_policies WHERE company_id = $1', [id])).rows[0];

  it('migrations run twice without change', async () => {
    const { STATEMENTS } = require('../migrations');
    for (const s of STATEMENTS.filter((x) => /company_policies/.test(x))) await pool.query(s);
    const { rows } = await pool.query("SELECT relrowsecurity FROM pg_class WHERE relname = 'company_policies'");
    expect(rows[0].relrowsecurity).toBe(true);
  });

  it('a company that never set one reads the defaults, never changed', async () => {
    const v = await P.forCompany(co);
    expect(v.screenContext).toEqual({ choice: 'off', on: false, locked: false, since: null });
    expect(v.magicDot).toEqual({ choice: 'off', on: false, locked: false, since: null });
    expect(v.runningApps).toEqual({ choice: 'on', on: true, locked: false, since: null });
    expect(v.updatedAt).toBeNull();
  });

  it('the first save moves only what differs from the defaults', async () => {
    const v = await P.set(co, { screenContext: 'off', runningApps: 'off-locked' }, { by: admin });
    expect(v.screenContext).toMatchObject({ choice: 'off', since: null });          // the default again: nothing moved
    expect(v.runningApps).toMatchObject({ choice: 'off-locked', locked: true });
    expect(v.runningApps.since).not.toBeNull();
    expect(v.magicDot).toMatchObject({ choice: 'off', since: null });
    expect(v.updatedBy).toEqual({ name: 'Jordan', email: 'jordan@gofsco.com' });
  });

  it('a later change moves only its own since; saving the same choice moves nothing', async () => {
    const before = await since(co);
    await new Promise((r) => setTimeout(r, 20));
    await P.set(co, { magicDot: 'on', runningApps: 'off-locked' }, { by: admin });
    const after = await since(co);
    expect(after.running_apps_at.getTime()).toBe(before.running_apps_at.getTime());   // same choice: untouched
    expect(after.magic_dot_at).not.toBeNull();                                        // changed: moved
    expect(after.screen_context_at).toBeNull();                                       // not sent: untouched
  });

  it('unlocking keeps the value but is a change, so it applies to everyone again', async () => {
    const before = await since(co);
    await new Promise((r) => setTimeout(r, 20));
    const v = await P.set(co, { runningApps: 'off' }, { by: admin });
    expect(v.runningApps).toMatchObject({ choice: 'off', on: false, locked: false });
    expect(new Date(v.runningApps.since).getTime()).toBeGreaterThan(before.running_apps_at.getTime());
  });

  it('one company\'s policy is never another\'s', async () => {
    const v = await P.forCompany(other);
    expect(v.magicDot.choice).toBe('off');
    expect(v.runningApps.choice).toBe('on');
  });

  it('the table refuses a value that is not one of the four, whoever writes it', async () => {
    await expect(pool.query("UPDATE company_policies SET magic_dot = 'sometimes' WHERE company_id = $1", [co])).rejects.toThrow(/check constraint/);
  });

  it('a removed admin leaves the policy, without a name; a removed company takes it along', async () => {
    await pool.query('DELETE FROM users WHERE id = $1', [admin]);
    expect((await P.forAdmin(co)).updatedBy).toBeNull();
    await pool.query('DELETE FROM companies WHERE id = $1', [co]);
    const { rows } = await pool.query('SELECT 1 FROM company_policies WHERE company_id = $1', [co]);
    expect(rows).toHaveLength(0);
  });
});
