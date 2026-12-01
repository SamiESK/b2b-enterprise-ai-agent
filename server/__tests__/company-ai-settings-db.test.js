import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// AI models & keys (ADR 0037, addendum 2026-11-06, phase 2) against a REAL
// Postgres: the primary key that moves from one key per company to one per
// provider, the settings table, the read every AI request makes, and the
// budget sweep over real spend. CI has no database, so this runs when
// QM_TEST_DATABASE_URL names one, e.g.
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/company-ai-settings-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

const OR_KEY = 'sk-or-v1-company-' + 'c'.repeat(40);
const ANT_KEY = 'sk-ant-api03-company-' + 'a'.repeat(40);
const PER_TASK = { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' };

describe.skipIf(!URL_)('AI models & keys against a real database', () => {
  let pool, C, K, CM, B, keys, A, M, endTurn;
  let seq = 0;
  const saved = {};
  const sub = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const nextYear = () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);

  async function user(email) {
    seq += 1;
    const { rows } = await pool.query(
      "INSERT INTO users (supabase_id, email, name, plan) VALUES ($1, $2, $3, 'free') RETURNING id",
      [sub(seq), email, email.split('@')[0]]
    );
    return { id: rows[0].id, sub: sub(seq), email };
  }
  async function member(companyId, u, role = 'member') {
    await pool.query('INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)', [companyId, u.id, role]);
  }
  async function company(name) {
    const { company: c } = await C.createCompany({ name, seats: 10, endsOn: nextYear() });
    const admin = await user(`admin@${name.toLowerCase()}.com`);
    await member(c.id, admin, 'admin');
    const person = await user(`person@${name.toLowerCase()}.com`);
    await member(c.id, person);
    return { c, admin, person };
  }
  const spend = (u, usd, paidBy = 'company') => pool.query(
    "INSERT INTO usage_events (user_id, kind, paid_by, user_cost_usd) VALUES ($1, 'llm', $2, $3)", [u.id, paidBy, usd]
  );
  const pkey = async () => (await pool.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'company_ai_keys'::regclass AND contype = 'p'"
  )).rows.map((r) => r.def);

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'INTEGRATION_ENCRYPTION_KEY']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32);
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s)
      || /ALTER TABLE users ADD COLUMN IF NOT EXISTS plan /.test(s)
      || /\b(usage|usage_events|user_llm_keys|companies|company_members|company_invites|company_ai_keys|company_ai_settings)\b/.test(s);
    for (const s of STATEMENTS.filter(wanted)) await pool.query(s);
    C = require('../companies');
    K = require('../companyAiKey');
    CM = require('../companyModels');
    B = require('../companyBudget');
    keys = require('../llmKeys');
    A = require('../llmAuth');
    M = require('../config').OPENROUTER.models;
  }, WAIT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('a database from before keeps its one key and moves to one key per provider; running it again changes nothing', async () => {
    expect(await pkey()).toEqual(['PRIMARY KEY (company_id, provider)']);   // a fresh database ends there too
    const { c } = await company('Before');
    // As production is today: one key per company.
    await pool.query('ALTER TABLE company_ai_keys DROP CONSTRAINT company_ai_keys_pkey');
    await pool.query('ALTER TABLE company_ai_keys ADD CONSTRAINT company_ai_keys_pkey PRIMARY KEY (company_id)');
    await pool.query("INSERT INTO company_ai_keys (company_id, provider, key_enc, key_hint, status) VALUES ($1, 'openrouter', 'enc', '…cccc', 'ok')", [c.id]);
    const { STATEMENTS } = require('../migrations');
    const ours = STATEMENTS.filter((s) => /company_ai_keys|company_ai_settings/.test(s));
    for (let i = 0; i < 2; i++) for (const s of ours) await pool.query(s);
    expect(await pkey()).toEqual(['PRIMARY KEY (company_id, provider)']);
    expect((await K.getKeys(c.id)).map((k) => [k.provider, k.hint])).toEqual([['openrouter', '…cccc']]);
    await K.saveKey(c.id, 'anthropic', ANT_KEY, 'ok', { trainingAck: true });
    expect((await K.getKeys(c.id)).map((k) => k.provider)).toEqual(['openrouter', 'anthropic']);
  });

  it('the settings table refuses what the code never writes', async () => {
    const { c } = await company('Checks');
    await expect(pool.query("INSERT INTO company_ai_settings (company_id, models_mode) VALUES ($1, 'sometimes')", [c.id])).rejects.toThrow(/check/i);
    await expect(pool.query('INSERT INTO company_ai_settings (company_id, budget_usd) VALUES ($1, 0)', [c.id])).rejects.toThrow(/check/i);
    await expect(pool.query('INSERT INTO company_ai_settings (company_id, budget_warn_pct) VALUES ($1, 70)', [c.id])).rejects.toThrow(/check/i);
  });

  it('models and budget share a row without undoing each other; every request reads the admins\' choice', async () => {
    const { c, admin, person } = await company('Choosy');
    await K.saveKey(c.id, 'anthropic', ANT_KEY, 'ok', { trainingAck: true });
    await expect(CM.setModels(c.id, PER_TASK, { present: await K.providersOf(c.id) })).rejects.toMatchObject({ code: 'unreachable' });
    await K.saveKey(c.id, 'openrouter', OR_KEY, 'ok', { setBy: admin.id });
    await B.set(c.id, { limitUsd: 40, warnPct: 50 }, { by: admin.id });
    await CM.setModels(c.id, PER_TASK, { present: await K.providersOf(c.id), by: admin.id });
    expect(await CM.getSettings(c.id)).toEqual(PER_TASK);
    expect(await B.get(c.id)).toMatchObject({ limitUsd: 40, warnPct: 50, spentUsd: 0 });
    await B.set(c.id, { limitUsd: 60 }, { by: admin.id });
    expect(await CM.getSettings(c.id)).toEqual(PER_TASK);           // the budget left the models alone
    expect((await B.get(c.id)).limitUsd).toBe(60);

    const row = await keys.activeKeyForSubject(person.sub);
    expect(row.keys.map((k) => k.provider)).toEqual(['openrouter', 'anthropic']);
    expect(row.models).toEqual(PER_TASK);
    const auth = await A.resolveLlmAuth(person.sub);
    expect(auth.models).toEqual(PER_TASK);
    expect(A.routeFor(auth, M['claude-opus'])).toMatchObject({ direct: 'anthropic', auth: { provider: 'anthropic' } });
    expect(A.routeFor(auth, M.gemini)).toMatchObject({ direct: null, auth: { provider: 'openrouter' } });
    expect(A.openRouterKey(A.routeFor(auth, M.gemini).auth)).toBe(OR_KEY);

    // The key a chosen model runs only on stays until the choice changes.
    await expect(K.remove(c.id, 'openrouter')).rejects.toMatchObject({ status: 409, code: 'key_in_use' });
    await K.remove(c.id, 'anthropic');                                // OpenRouter reaches Claude too
    expect((await K.getKeys(c.id)).map((k) => k.provider)).toEqual(['openrouter']);

    // A deleted company takes its settings with it.
    await pool.query('DELETE FROM companies WHERE id = $1', [c.id]);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM company_ai_settings WHERE company_id = $1', [c.id])).rows[0].n).toBe(0);
  });

  it('the sweep over real spend: admins emailed at the line and at the limit, once each; members never; a new limit starts again', async () => {
    const { c, admin, person } = await company('Spendy');
    const other = await company('Elsewhere');
    await B.set(c.id, { limitUsd: 10, warnPct: 80 }, { by: admin.id });
    const mail = [];
    const sendMail = async (m) => { mail.push(m); return { ok: true }; };
    const run = () => B.sweep({ sendMail, apiBase: 'https://api.example.com' });

    await spend(person, 7.5);
    await spend(other.person, 50);                 // another company's spend is not this one's
    await spend(person, 99, 'quickmind');          // nor the AI included with the license
    expect(await run()).toBe(0);
    await spend(admin, 1.0);                       // 8.50 of 10: past 80%
    expect(await run()).toBe(1);
    expect(mail.map((m) => [m.to, m.subject, m.fromName])).toEqual([[admin.email, "Spendy has used 80% of this month's AI spending limit", 'Spendy']]);
    const { rows: [s] } = await pool.query('SELECT budget_notified_month, budget_notified_pct FROM company_ai_settings WHERE company_id = $1', [c.id]);
    expect(s).toEqual({ budget_notified_month: B.monthKey(), budget_notified_pct: 80 });
    expect(await run()).toBe(0);                   // the next hour: nothing new

    await spend(person, 2.0);                      // 10.50: the limit
    expect(await run()).toBe(1);
    expect(mail.at(-1).subject).toBe("Spendy has reached this month's AI spending limit");
    expect(mail.at(-1).text).toContain('$10.50');
    expect(mail.every((m) => m.to !== person.email)).toBe(true);

    // A new line starts this month's emails afresh: 10.50 of 20 is past 50%.
    await B.set(c.id, { limitUsd: 20, warnPct: 50 }, { by: admin.id });
    expect(await run()).toBe(1);
    expect(mail.at(-1).subject).toBe("Spendy has used 50% of this month's AI spending limit");
    expect(await B.get(c.id)).toMatchObject({ limitUsd: 20, spentUsd: 10.5, warned: true, reached: false, notifiedPct: 50 });
  });
});
