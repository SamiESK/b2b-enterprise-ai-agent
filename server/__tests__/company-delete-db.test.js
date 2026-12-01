import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// Staff delete a company for good, from the License Manager (2026-11-12:
// "delete the other companies and their licenses … delete those accounts").
// On a REAL Postgres, built by the boot migrations: the company and everything
// of it goes (license, members, invitations, policies, activity, the admin
// log), the accounts staff chose go with all their data, and a member staff
// kept stays as an ordinary account with theirs. A billing refusal keeps that
// account and still deletes the company. Nothing happens on a wrong name or
// for someone who is not the company's.
//
// CI has no database, so this runs when QM_TEST_DATABASE_URL names one with
// pgvector (the deploy workflow's test job has one):
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run --root server __tests__/company-delete-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('deleting a company, against a real database', () => {
  let pool, C, endTurn;
  const saved = {};
  let seq = 0;

  async function user(email, { customer = null } = {}) {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name, stripe_customer_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [`00000000-0000-4000-9000-${String(seq).padStart(12, '0')}`, email, email.split('@')[0], customer]);
    const id = rows[0].id;
    await pool.query("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 'a chat')", [`conv-${seq}`, id]);
    await pool.query("INSERT INTO messages (conversation_id, role, content, position) VALUES ($1, 'user', 'hello', 0)", [`conv-${seq}`]);
    return id;
  }
  const count = async (sql, params) => (await pool.query(sql, params)).rows[0].n;

  // The account deletion staff's delete goes through, with no Redis, no auth
  // server and Stripe answering as asked.
  const accountDeps = (stripe) => ({ redisClient: null, serviceKey: '', stripeModule: () => stripe });
  const noStripe = { stripe: {}, isConfigured: () => false };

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
    C = require('../companies');
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { /* closed */ }
    if (endTurn) await endTurn();
  });

  async function companyWith(people) {
    const { company } = await C.createCompany({ name: `Acme ${seq}`, seats: 10 });
    for (const [id, role] of people) {
      await pool.query('INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)', [company.id, id, role]);
    }
    await C.createInvites(company.id, [`pending${seq}@acme.test`], 'member');
    await pool.query("INSERT INTO company_policies (company_id, screen_context) VALUES ($1, 'on')", [company.id]);
    await pool.query("INSERT INTO company_requests (company_id, user_id, feature, status) VALUES ($1, $2, 'command', 'ok')", [company.id, people[0][0]]);
    await pool.query("INSERT INTO company_audit (company_id, actor_id, action, summary) VALUES ($1, $2, 'policy', 'turned screen context on')", [company.id, people[0][0]]);
    return company;
  }
  const companyRows = async (id) => ({
    company: await count('SELECT count(*)::int AS n FROM companies WHERE id = $1', [id]),
    members: await count('SELECT count(*)::int AS n FROM company_members WHERE company_id = $1', [id]),
    invites: await count('SELECT count(*)::int AS n FROM company_invites WHERE company_id = $1', [id]),
    policies: await count('SELECT count(*)::int AS n FROM company_policies WHERE company_id = $1', [id]),
    requests: await count('SELECT count(*)::int AS n FROM company_requests WHERE company_id = $1', [id]),
    audit: await count('SELECT count(*)::int AS n FROM company_audit WHERE company_id = $1', [id]),
  });
  const accountRows = async (id) => ({
    user: await count('SELECT count(*)::int AS n FROM users WHERE id = $1', [id]),
    chats: await count('SELECT count(*)::int AS n FROM conversations WHERE user_id = $1', [id]),
  });

  it('a wrong name, or someone not in the company, deletes nothing', async () => {
    const admin = await user('admin1@acme.test');
    const outsider = await user('someone@else.test');
    const co = await companyWith([[admin, 'admin']]);
    await expect(C.deleteCompany(co.id, { confirmName: 'acme', deleteUserIds: [admin] }, { accountDeps: accountDeps(noStripe) }))
      .rejects.toMatchObject({ status: 400, code: 'confirm_mismatch' });
    await expect(C.deleteCompany(co.id, { confirmName: co.name, deleteUserIds: [outsider] }, { accountDeps: accountDeps(noStripe) }))
      .rejects.toMatchObject({ status: 400, code: 'not_a_member' });
    expect(await companyRows(co.id)).toEqual({ company: 1, members: 1, invites: 1, policies: 1, requests: 1, audit: 1 });
    expect(await accountRows(admin)).toEqual({ user: 1, chats: 1 });
    expect(await accountRows(outsider)).toEqual({ user: 1, chats: 1 });
  });

  it('the company and everything of it goes; the chosen accounts go with their data; the one kept stays, out of the company', async () => {
    const admin = await user('admin2@acme.test');
    const member = await user('member2@acme.test');
    const kept = await user('keep2@acme.test');
    const co = await companyWith([[admin, 'admin'], [member, 'member'], [kept, 'member']]);

    const r = await C.deleteCompany(co.id, { confirmName: co.name, deleteUserIds: [admin, member] }, { accountDeps: accountDeps(noStripe) });

    expect(r.company).toEqual({ id: co.id, name: co.name });
    expect(r.deleted.map((d) => d.email).sort()).toEqual(['admin2@acme.test', 'member2@acme.test']);
    expect(r.kept).toEqual([{ userId: kept, email: 'keep2@acme.test' }]);
    expect(r.refused).toEqual([]);
    expect(await companyRows(co.id)).toEqual({ company: 0, members: 0, invites: 0, policies: 0, requests: 0, audit: 0 });
    expect(await accountRows(admin)).toEqual({ user: 0, chats: 0 });
    expect(await accountRows(member)).toEqual({ user: 0, chats: 0 });
    expect(await accountRows(kept)).toEqual({ user: 1, chats: 1 });   // an ordinary account now
    expect(await count('SELECT count(*)::int AS n FROM company_members WHERE user_id = $1', [kept])).toBe(0);
  });

  it('an account whose billing cannot be ended is kept and said so; the company is still deleted', async () => {
    const admin = await user('admin3@acme.test');
    const paying = await user('paying3@acme.test', { customer: 'cus_live_3' });
    const co = await companyWith([[admin, 'admin'], [paying, 'member']]);

    const r = await C.deleteCompany(co.id, { confirmName: co.name, deleteUserIds: [admin, paying] }, { accountDeps: accountDeps(noStripe) });

    expect(r.deleted.map((d) => d.email)).toEqual(['admin3@acme.test']);
    expect(r.refused).toEqual([expect.objectContaining({ email: 'paying3@acme.test', code: 'billing_unavailable' })]);
    expect(r.kept).toEqual([{ userId: paying, email: 'paying3@acme.test' }]);
    expect(await companyRows(co.id)).toMatchObject({ company: 0, members: 0 });
    expect(await accountRows(paying)).toEqual({ user: 1, chats: 1 });
  });
});
