import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// A company's own AI key (ADR 0037, addendum 2026-11-02) against a REAL
// Postgres: the lookup every AI request makes (llmKeys.activeKeyForSubject),
// the License Manager's store, the spend it shows and the widened paid_by
// check are SQL, and only worth trusting once a database has run them. CI has
// no database, so this runs when QM_TEST_DATABASE_URL names one, e.g.
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/company-ai-key-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The other -db tests do the same; they take turns
// (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

const OR_KEY = 'sk-or-v1-company-' + 'c'.repeat(40);
const OWN_KEY = 'sk-or-v1-person-' + 'p'.repeat(40);

describe.skipIf(!URL_)('a company\'s AI key against a real database', () => {
  let pool, C, K, keys, A, U, endTurn;
  let seq = 0;
  const saved = {};
  const sub = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  async function user(email, plan = 'free') {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name, plan) VALUES ($1, $2, $3, $4) RETURNING id',
      [sub(seq), email, email.split('@')[0], plan]
    );
    return { id: rows[0].id, sub: sub(seq), email };
  }
  const nextYear = () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  async function member(companyId, u, role = 'member') {
    await pool.query('INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)', [companyId, u.id, role]);
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);   // the other -db tests rebuild the same schema
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'INTEGRATION_ENCRYPTION_KEY']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32);
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    // The tables this touches, as production builds them, in production's order.
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s)
      || /ALTER TABLE users ADD COLUMN IF NOT EXISTS plan /.test(s)
      || /\b(usage|usage_events|user_llm_keys|companies|company_members|company_invites|company_ai_keys|company_ai_settings)\b/.test(s);
    const run = STATEMENTS.filter(wanted);
    expect(run.some((s) => /CREATE TABLE IF NOT EXISTS company_ai_keys/.test(s))).toBe(true);
    for (const s of run) await pool.query(s);
    C = require('../companies');
    K = require('../companyAiKey');
    keys = require('../llmKeys');
    A = require('../llmAuth');
    U = require('../usageMeter');
  }, WAIT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('migrations run twice without change, and paid_by now takes company', async () => {
    const { STATEMENTS } = require('../migrations');
    for (const s of STATEMENTS.filter((x) => /company_ai_keys|usage_events_paid_by_check/.test(x))) await pool.query(s);
    const { rows } = await pool.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'usage_events_paid_by_check'"
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].def).toMatch(/'company'/);
    await pool.query("INSERT INTO usage_events (kind, paid_by) VALUES ('llm', 'company')");
    await expect(pool.query("INSERT INTO usage_events (kind, paid_by) VALUES ('llm', 'someone')")).rejects.toThrow(/paid_by_check/);
  });

  it('a member runs on the company key; a personal key saved before they joined is not even read', async () => {
    const { company } = await C.createCompany({ name: 'Keyco', seats: 5, endsOn: nextYear() });
    const p = await user('p@keyco.com', 'pro');
    // Their own key, switched on while they were a Pro customer.
    await keys.saveKey(p.id, 'openrouter', OWN_KEY, 'ok');
    await keys.setActive(p.id, 'openrouter');
    expect((await keys.activeKeyForSubject(p.sub)).apiKey).toBe(OWN_KEY);

    await member(company.id, p);
    // In the company, no key yet: QuickMind's AI (provider null), never their own.
    expect(await keys.activeKeyForSubject(p.sub)).toEqual({ userId: p.id, plan: 'enterprise', companyId: company.id, role: 'member', provider: null });
    expect(await A.resolveLlmAuth(p.sub)).toBe(A.PLATFORM);

    // Their admin sets the organization's key in the app: who set it is kept.
    const admin = await user('admin@keyco.com');
    await member(company.id, admin, 'admin');
    const view = await K.saveKey(company.id, 'openrouter', OR_KEY, 'ok', { setBy: admin.id });
    expect(view).toMatchObject({ provider: 'openrouter', label: 'OpenRouter', hint: '…' + OR_KEY.slice(-4), status: 'ok', trainingAcknowledged: false, setBy: { name: 'admin', email: 'admin@keyco.com' } });
    expect(JSON.stringify(view)).not.toContain(OR_KEY);
    const row = await keys.activeKeyForSubject(p.sub);
    expect(row).toMatchObject({ owner: 'company', companyId: company.id, role: 'member', provider: 'openrouter', plan: 'enterprise', apiKey: OR_KEY });
    expect(await keys.activeKeyForSubject(admin.sub)).toMatchObject({ owner: 'company', role: 'admin', apiKey: OR_KEY });
    const auth = await A.resolveLlmAuth(p.sub);
    expect(auth).toMatchObject({ source: 'user', owner: 'company', companyId: company.id, provider: 'openrouter' });
    expect(A.openRouterKey(auth)).toBe(OR_KEY);
    expect(A.payerOf(auth)).toBe('company');

    // Stored encrypted: the ciphertext is not the key.
    const { rows } = await pool.query('SELECT key_enc FROM company_ai_keys WHERE company_id = $1', [company.id]);
    expect(rows[0].key_enc).not.toContain(OR_KEY);

    // Someone in no company is untouched: their own key, as before.
    const q = await user('q@else.com', 'pro');
    await keys.saveKey(q.id, 'openrouter', OWN_KEY, 'ok');
    await keys.setActive(q.id, 'openrouter');
    expect(await keys.activeKeyForSubject(q.sub)).toMatchObject({ provider: 'openrouter', apiKey: OWN_KEY, plan: 'pro' });
    expect((await keys.activeKeyForSubject(q.sub)).owner).toBeUndefined();
  });

  it('a refused key stops the organization\'s AI: a member is told to tell an admin, an admin where to fix it; a check that works lets it run again', async () => {
    const { company } = await C.createCompany({ name: 'Refused Inc', seats: 5, endsOn: nextYear() });
    const p = await user('p@refused.com');
    await member(company.id, p);
    const a = await user('a@refused.com');
    await member(company.id, a, 'admin');
    await K.saveKey(company.id, 'openrouter', OR_KEY, 'ok');

    // Live traffic says the key is refused: written once, on the company's row.
    await K.markStatus(company.id, 'openrouter', 'invalid');
    expect((await K.getKey(company.id)).status).toBe('invalid');
    const err = await A.resolveLlmAuth(p.sub).then(() => null, (e) => e);
    expect(err).toMatchObject({ byok: true, code: 'byok_invalid_key', company: true, status: 409 });
    expect(err.message).toMatch(/^Your organization's AI key was refused\. Let your admin know/);
    expect(err.message).not.toMatch(/OpenRouter|Settings|QuickMind/);
    const adminErr = await A.resolveLlmAuth(a.sub).then(() => null, (e) => e);
    expect(adminErr).toMatchObject({ code: 'byok_invalid_key', company: true, admin: true });
    expect(adminErr.message).toMatch(/Replace it in Admin › AI models & keys/);

    await K.recordCheck(company.id, 'openrouter', 'ok');
    expect((await A.resolveLlmAuth(p.sub)).owner).toBe('company');
  });

  it('a key that can no longer be read stops the request; it never falls back to QuickMind\'s key', async () => {
    const { company } = await C.createCompany({ name: 'Rotated', seats: 5, endsOn: nextYear() });
    const p = await user('p@rotated.com');
    await member(company.id, p);
    await K.saveKey(company.id, 'anthropic', 'sk-ant-api03-' + 'a'.repeat(40), 'ok', { trainingAck: true });
    expect((await K.getKey(company.id)).trainingAcknowledged).toBe(true);
    await pool.query("UPDATE company_ai_keys SET key_enc = 'not:a:ciphertext' WHERE company_id = $1", [company.id]);
    await expect(keys.activeKeyForSubject(p.sub)).rejects.toMatchObject({ code: 'byok_unavailable', company: true });
    await expect(K.readKey(company.id)).rejects.toMatchObject({ status: 409, code: 'key_unreadable' });
  });

  it('one key per provider: replacing one asks for the training confirmation again; removing the last puts its people back on QuickMind\'s AI', async () => {
    const { company } = await C.createCompany({ name: 'Swap Co', seats: 5, endsOn: nextYear() });
    const p = await user('p@swap.co');
    await member(company.id, p);
    await K.saveKey(company.id, 'openai', 'sk-proj-' + 'o'.repeat(40), 'no_credit', { trainingAck: true });
    expect(await K.getKey(company.id)).toMatchObject({ provider: 'openai', status: 'no_credit', trainingAcknowledged: true });
    // A second provider is a second key (ADR 0037 addendum 2026-11-06, phase 2), not a replacement.
    await K.saveKey(company.id, 'openrouter', OR_KEY, 'ok');
    expect((await K.getKeys(company.id)).map((k) => k.provider)).toEqual(['openrouter', 'openai']);
    expect(await K.getKey(company.id)).toMatchObject({ provider: 'openrouter', status: 'ok', trainingAcknowledged: false });
    expect(await K.getKey(company.id, 'openai')).toMatchObject({ status: 'no_credit', trainingAcknowledged: true });
    // Replacing the same provider's key asks for the confirmation again.
    await K.saveKey(company.id, 'openai', 'sk-proj-' + 'p'.repeat(40), 'ok');
    expect(await K.getKey(company.id, 'openai')).toMatchObject({ status: 'ok', trainingAcknowledged: false });
    const listed = (await C.listCompanies()).find((c) => c.id === company.id);
    expect(listed.aiKey).toEqual({ provider: 'openrouter', label: 'OpenRouter', status: 'ok' });
    expect(listed.aiKeys).toBe(2);
    expect(await K.providersOf(company.id)).toEqual(new Set(['openrouter', 'openai']));
    // Each request reads every key, and the settings the admins chose.
    const row = await keys.activeKeyForSubject(p.sub);
    expect(row.keys.map((k) => k.provider)).toEqual(['openrouter', 'openai']);
    expect(row.keys[1].apiKey).toBe('sk-proj-' + 'p'.repeat(40));
    expect(row.models).toEqual({ mode: 'auto', commands: null, quick: null, long: null, web: null });
    expect(await K.removeKey(company.id)).toBe(true);                 // the first in ORDER: OpenRouter
    expect((await K.getKeys(company.id)).map((k) => k.provider)).toEqual(['openai']);
    expect(await K.removeKey(company.id, 'openai')).toBe(true);
    expect(await K.getKey(company.id)).toBe(null);
    expect(await A.resolveLlmAuth(p.sub)).toBe(A.PLATFORM);
    expect((await C.listCompanies()).find((c) => c.id === company.id).aiKey).toBe(null);
  });

  it('metering on the company key: nothing of QuickMind\'s spent, paid_by company, and the License Manager\'s month adds it up', async () => {
    const { company } = await C.createCompany({ name: 'Spend Ltd', seats: 5, endsOn: nextYear() });
    const p = await user('p@spend.ltd');
    await member(company.id, p);
    await K.saveKey(company.id, 'openrouter', OR_KEY, 'ok');
    const auth = await A.resolveLlmAuth(p.sub);
    A.runWithLlmAuth(auth, () => U.meterLLM(p.id, { model: 'openai/gpt-4o-mini', endpoint: 'command', usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.03 } }));
    A.runWithLlmAuth(auth, () => U.meterLLM(p.id, { model: 'openai/gpt-4o-mini', endpoint: 'chat', usage: { prompt_tokens: 10, completion_tokens: 10, cost: 0.01 } }));
    // recordEvent is fire-and-forget; wait for both rows.
    for (let i = 0; i < 50; i++) {
      const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM usage_events WHERE user_id = $1', [p.id]);
      if (rows[0].n >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const { rows } = await pool.query('SELECT paid_by, est_cost_usd, credits, is_premium, user_cost_usd FROM usage_events WHERE user_id = $1 ORDER BY user_cost_usd DESC', [p.id]);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.paid_by).toBe('company');
      expect(Number(r.est_cost_usd)).toBe(0);
      expect(Number(r.credits)).toBe(0);
      expect(r.is_premium).toBe(false);
    }
    expect(await K.spendThisMonth(company.id)).toEqual({ costUsd: 0.04, calls: 2 });
    // Another company's spend is not this one's.
    const { company: other } = await C.createCompany({ name: 'Other', seats: 5, endsOn: nextYear() });
    expect(await K.spendThisMonth(other.id)).toEqual({ costUsd: 0, calls: 0 });
  });

  it('an admin who set the key and later leaves: the key stays, without a name on it', async () => {
    const { company } = await C.createCompany({ name: 'Leaver', seats: 5, endsOn: nextYear() });
    const a = await user('gone@leaver.co');
    await member(company.id, a, 'admin');
    await K.saveKey(company.id, 'openrouter', OR_KEY, 'ok', { setBy: a.id });
    await pool.query('DELETE FROM users WHERE id = $1', [a.id]);
    expect(await K.getKey(company.id)).toMatchObject({ hint: '…' + OR_KEY.slice(-4), setBy: null });
  });

  it('only the company it belongs to can hold it, and a deleted company takes its key with it', async () => {
    await expect(K.saveKey('11111111-1111-4111-8111-111111111111', 'openrouter', OR_KEY, 'ok')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(K.getKey('../x')).rejects.toMatchObject({ status: 404 });
    const { company } = await C.createCompany({ name: 'Gone', seats: 1, endsOn: nextYear() });
    await K.saveKey(company.id, 'openrouter', OR_KEY, 'ok');
    await pool.query('DELETE FROM companies WHERE id = $1', [company.id]);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM company_ai_keys WHERE company_id = $1', [company.id]);
    expect(rows[0].n).toBe(0);
  });
});
