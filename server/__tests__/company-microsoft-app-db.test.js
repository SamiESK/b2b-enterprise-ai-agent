import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// A company's own Microsoft app (ADR 0043, addendum 2026-11-08) against a REAL
// Postgres: the secret stored encrypted and shown as four characters, what a
// replaced secret keeps (every connection) and what a different app costs
// (every connection, in that company only), a status written only on a
// change, removal, and the renewal of a person's token on their company's app.
// CI has no database, so this runs when QM_TEST_DATABASE_URL names one, e.g.
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/company-microsoft-app-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

const CID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const CID2 = '3c7f2d4e-9b5e-4f2f-8d3c-8e6f7a9b0c1d';
const TID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const SECRET = 'Abc8Q~' + 'x'.repeat(30) + 'wxyz';
const SECRET2 = 'Def9R~' + 'y'.repeat(30) + 'abcd';
const ok = async () => ({ ok: true });

describe.skipIf(!URL_)('a company’s own Microsoft app against a real database', () => {
  let pool, C, M, cryptoMod, endTurn;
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
    return { id: rows[0].id, email };
  }
  async function company(name) {
    const { company: c } = await C.createCompany({ name, seats: 10, endsOn: nextYear() });
    const admin = await user(`admin@${name.toLowerCase()}.com`);
    const person = await user(`person@${name.toLowerCase()}.com`);
    await pool.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [c.id, admin.id, person.id]);
    return { c, admin, person };
  }
  /** A person's Microsoft 365 connection, made with `app` (null: one from before, bound to nothing). */
  async function connect(u, app, { expiresIn = 3600 } = {}) {
    await pool.query(
      `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, expires_at, scope, metadata)
       VALUES ($1, 'microsoft', $2, $3, NOW() + ($4 || ' seconds')::interval, '', $5)
       ON CONFLICT (user_id, provider) DO UPDATE SET access_token = EXCLUDED.access_token, refresh_token = EXCLUDED.refresh_token,
         expires_at = EXCLUDED.expires_at, metadata = EXCLUDED.metadata`,
      [u.id, cryptoMod.encrypt('old-access'), cryptoMod.encrypt('the-refresh-token'), String(expiresIn), JSON.stringify(app ? { app } : {})]
    );
  }
  const connections = async (u) => (await pool.query("SELECT COUNT(*)::int AS n FROM user_integrations WHERE user_id = $1 AND provider = 'microsoft'", [u.id])).rows[0].n;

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
      || /\b(companies|company_members|company_invites|user_integrations|company_ms365_apps)\b/.test(s);
    for (const s of STATEMENTS.filter(wanted)) await pool.query(s);
    C = require('../companies');
    M = require('../companyMicrosoftApp');
    cryptoMod = require('../integrations/crypto');
  }, WAIT_MS + 60000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { /* closed */ }
    if (endTurn) await endTurn();
  });

  it('saved after Microsoft accepts it: the secret encrypted, four characters shown, who set it', async () => {
    const { c, admin } = await company('Modhs');
    const r = await M.saveApp(c.id, { clientId: CID.toUpperCase(), tenantId: TID, secret: SECRET }, { setBy: admin.id, check: ok });
    expect(r.changed).toBe('set_up');
    expect(r.app).toMatchObject({ clientId: CID, tenantId: TID, secretHint: '…wxyz', status: 'ok', ready: true, setBy: { email: 'admin@modhs.com' } });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    const row = (await pool.query('SELECT * FROM company_ms365_apps WHERE company_id = $1', [c.id])).rows[0];
    expect(row.secret_enc).not.toContain(SECRET);
    expect(cryptoMod.decrypt(row.secret_enc)).toBe(SECRET);
    expect(await M.readApp(c.id)).toEqual({ companyId: c.id, clientId: CID, tenantId: TID, secret: SECRET, status: 'ok', usable: true });
    expect(await M.ready(c.id)).toBe(true);
  });

  it('a new secret for the same app keeps every connection; a different app signs that company out, and only it', async () => {
    const a = await company('Acme');
    const b = await company('Beta');
    await M.saveApp(a.c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
    await M.saveApp(b.c.id, { clientId: CID2, tenantId: TID, secret: SECRET }, { check: ok });
    for (const u of [a.admin, a.person]) await connect(u, { clientId: CID, tenantId: TID });
    await connect(b.person, { clientId: CID2, tenantId: TID });
    expect((await M.getApp(a.c.id)).connected).toBe(2);

    let r = await M.saveApp(a.c.id, { secret: SECRET2 }, { check: ok });   // IDs left out: the saved ones
    expect([r.changed, r.signedOut, r.app.secretHint]).toEqual(['secret', 0, '…abcd']);
    expect(await connections(a.person)).toBe(1);

    r = await M.saveApp(a.c.id, { clientId: CID2, tenantId: TID, secret: SECRET2 }, { check: ok });
    expect([r.changed, r.signedOut, r.connected]).toEqual(['app', 2, 0]);
    expect(await connections(a.admin)).toBe(0);
    expect(await connections(b.person)).toBe(1);   // another company's people are untouched
  });

  it('“Check again” uses the saved secret; Microsoft’s refusal lands on the card', async () => {
    const { c } = await company('Gamma');
    await M.saveApp(c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
    let asked = null;
    let r = await M.saveApp(c.id, {}, { check: async (v) => { asked = v; return { ok: true }; } });
    expect(asked).toEqual({ clientId: CID, tenantId: TID, secret: SECRET });
    expect(r.changed).toBe('checked');
    const e = await M.saveApp(c.id, {}, { check: async () => ({ ok: false, code: 'secret_expired', aadsts: 'AADSTS7000222' }) }).catch((x) => x);
    expect(e.code).toBe('secret_expired');
    r = await M.getApp(c.id);
    expect([r.app.status, r.app.ready]).toEqual(['secret_expired', false]);
    expect(await M.ready(c.id)).toBe(false);
    expect((await M.readApp(c.id)).usable).toBe(false);
    // A different app needs its own secret: the saved one is the old app's.
    expect(await M.saveApp(c.id, { clientId: CID2 }, { check: ok }).catch((x) => x.code)).toBe('secret_missing');
    // A new secret that works puts it back.
    r = await M.saveApp(c.id, { secret: SECRET2 }, { check: ok });
    expect(r.app.status).toBe('ok');
  });

  it('what live traffic learns is written only when it changes', async () => {
    const { c } = await company('Delta');
    await M.saveApp(c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
    expect(await M.markStatus(c.id, 'secret_rejected')).toBe(true);
    expect(await M.markStatus(c.id, 'secret_rejected')).toBe(false);
    expect(await M.markStatus(c.id, 'not-a-status')).toBe(false);
    expect((await M.getApp(c.id)).app.status).toBe('secret_rejected');
  });

  it('removing it removes everyone’s connection with it', async () => {
    const { c, person } = await company('Epsilon');
    await M.saveApp(c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
    await connect(person, { clientId: CID, tenantId: TID });
    expect(await M.removeApp(c.id)).toEqual({ removed: true, signedOut: 1 });
    expect(await M.readApp(c.id)).toBe(null);
    expect(await connections(person)).toBe(0);
    expect(await M.removeApp(c.id)).toEqual({ removed: false, signedOut: 0 });
  });

  it('the table refuses what is not an ID, and a status it does not know', async () => {
    const { c } = await company('Zeta');
    await expect(pool.query("INSERT INTO company_ms365_apps (company_id, client_id, tenant_id, secret_enc) VALUES ($1, 'my app', $2, 'x')", [c.id, TID])).rejects.toThrow(/check constraint/);
    await expect(pool.query("INSERT INTO company_ms365_apps (company_id, client_id, tenant_id, secret_enc, status) VALUES ($1, $2, $3, 'x', 'maybe')", [c.id, CID, TID])).rejects.toThrow(/check constraint/);
  });

  describe('renewing a person’s token (dataFetchers.getToken)', () => {
    const realFetch = globalThis.fetch;
    let seen, answer;
    beforeAll(() => {
      globalThis.fetch = async (url, opts = {}) => {
        if (String(url).startsWith('https://login.microsoftonline.com/')) {
          seen.push({ url: String(url), form: Object.fromEntries(new URLSearchParams(String(opts.body))) });
          const [status, json] = answer();
          return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
        }
        return realFetch(url, opts);
      };
    });
    afterAll(() => { globalThis.fetch = realFetch; });

    it('on the company’s app and tenant, keeping the rotated refresh token', async () => {
      const { getToken } = require('../integrations/dataFetchers');
      const { c, person } = await company('Eta');
      await M.saveApp(c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
      await connect(person, { clientId: CID, tenantId: TID }, { expiresIn: 60 });   // due for renewal
      seen = [];
      answer = () => [200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }];
      expect(await getToken(person.id, 'microsoft')).toBe('new-access');
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
      expect(seen[0].form).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'the-refresh-token', client_id: CID, client_secret: SECRET });
      const row = (await pool.query("SELECT refresh_token FROM user_integrations WHERE user_id = $1 AND provider = 'microsoft'", [person.id])).rows[0];
      expect(cryptoMod.decrypt(row.refresh_token)).toBe('new-refresh');
    });

    it('never on another app: a connection from before the company’s app changed, or bound to none', async () => {
      const { getToken } = require('../integrations/dataFetchers');
      const { c, admin, person } = await company('Theta');
      await M.saveApp(c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
      await connect(person, { clientId: CID2, tenantId: TID }, { expiresIn: 60 });
      await connect(admin, null, { expiresIn: 60 });
      seen = [];
      answer = () => [200, { access_token: 'should-not', expires_in: 3600 }];
      expect(await getToken(person.id, 'microsoft')).toBe(null);
      expect(await getToken(admin.id, 'microsoft')).toBe(null);
      expect(seen).toEqual([]);
    });

    it('a secret Microsoft refuses stops it for everyone, and its admins’ card says so', async () => {
      const { getToken } = require('../integrations/dataFetchers');
      const { c, person } = await company('Iota');
      await M.saveApp(c.id, { clientId: CID, tenantId: TID, secret: SECRET }, { check: ok });
      await connect(person, { clientId: CID, tenantId: TID }, { expiresIn: 60 });
      seen = [];
      answer = () => [401, { error: 'invalid_client', error_description: 'AADSTS7000222: The provided client secret keys are expired.' }];
      expect(await getToken(person.id, 'microsoft')).toBe(null);
      expect((await M.getApp(c.id)).app.status).toBe('secret_expired');
      // Nobody is asked again while it is refused.
      seen = [];
      expect(await getToken(person.id, 'microsoft')).toBe(null);
      expect(seen).toEqual([]);
    });
  });
});
