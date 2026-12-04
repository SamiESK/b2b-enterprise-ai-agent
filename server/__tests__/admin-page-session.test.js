import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CO = '11111111-1111-4111-8111-111111111111';
const CO2 = '22222222-2222-4222-8222-222222222222';
const ADMIN = 'admin@test.org';
const MEMBER = 'member@test.org';
const INVITED = 'invited@test.org';

describe('admin page sign-in is its own read-only session', () => {
  const saved = {};
  const R = (p) => require.resolve(p);
  const paths = {
    db: R('../db'),
    logger: R('../logger'),
    rate: R('../rateLimit'),
    redis: R('../redis'),
    mailer: R('../mailer'),
    onprem: R('../onpremLicense'),
    activity: R('../companyActivity'),
  };
  const fresh = [
    '../companyAuth', '../adminPageSession', '../companyGate', '../companyAdminPage',
    '../middleware/authenticate', '../routes/adminPage', '../routes/enterprise',
  ].flatMap((p) => { try { return [R(p)]; } catch { return []; } });
  let state, server, base, mail, writes;
  const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

  const users = {
    [ADMIN]: { id: 'u-admin', sub: 'sub-admin', role: 'admin' },
    [MEMBER]: { id: 'u-member', sub: 'sub-member', role: 'member' },
  };

  const query = async (sql, params = []) => {
    if (/INSERT|UPDATE|DELETE/i.test(sql) && !/company_members SET last_seen_at/.test(sql)) writes.push(sql);
    if (/SELECT DISTINCT c\.id, c\.name/.test(sql)) return { rows: state.companies };
    if (/FROM users u\s+JOIN company_members cm/.test(sql) && /cm\.role = 'admin'/.test(sql)) {
      const u = users[params[0]];
      return { rows: u && u.role === 'admin' && state.pageOn ? [{ company_id: CO, name: 'Test Org', user_id: u.id, supabase_id: u.sub }] : [] };
    }
    if (/WHERE u\.supabase_id = \$1/.test(sql)) {
      const u = Object.values(users).find((x) => x.sub === params[0]);
      return { rows: u ? [{ company_id: CO, role: u.role, user_id: u.id, name: 'Test Org', agent_name: null, status: 'active', seats: 5, starts_at: null, ends_at: null }] : [] };
    }
    if (/^SELECT feature, enabled, updated_at FROM company_features/.test(sql)) {
      return { rows: state.pageOn ? [{ feature: 'adminPagePeople', enabled: true, updated_at: '2026-12-04T10:00:00Z' }] : [] };
    }
    return { rows: [] };
  };

  async function call(method, p, { token, body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { }
    return { status: r.status, body: json, text };
  }

  async function signIn(email) {
    const s = await call('POST', '/api/enterprise/admin-page/sign-in/start', { body: { email } });
    expect(s.status).toBe(200);
    const code = mail.length ? mail[mail.length - 1].text.match(/\b(\d{6})\b/)[1] : '000000';
    return call('POST', '/api/enterprise/admin-page/sign-in/verify', { body: { email, code } });
  }

  beforeAll(async () => {
    fake(paths.db, { pool: { query, connect: async () => ({ query, release() {} }) } });
    fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
    fake(paths.rate, { hit: async () => ({ ok: true }) });
    fake(paths.redis, { client: null });
    fake(paths.mailer, { sendMail: async (m) => { mail.push(m); return { ok: true }; } });
    fake(paths.onprem, { current: () => null, status: () => null });
    fake(paths.activity, { seen() {}, cleanTz: (t) => t || 'UTC' });
    for (const p of fresh) { saved[p] = require.cache[p]; delete require.cache[p]; }
    const page = require('../routes/adminPage');
    const enterprise = require('../routes/enterprise');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/enterprise/admin-page', page.api);
    app.use('/api/enterprise', enterprise);
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
  });

  beforeEach(() => {
    mail = [];
    writes = [];
    state = { pageOn: true, companies: [{ id: CO, name: 'Test Org' }] };
  });

  it('without sign-in, the server never lists more than one organization', async () => {
    state.companies = [{ id: CO, name: 'Test Org' }, { id: CO2, name: 'Other Customer' }];
    const r = await call('GET', '/api/enterprise/admin-page/companies');
    expect(r.status).toBe(200);
    expect(r.body.companies).toEqual([]);
    expect(r.body.askEmail).toBe(true);
    expect(r.text).not.toContain('Other Customer');
    expect(r.text).not.toContain(CO2);
    state.companies = [{ id: CO, name: 'Test Org' }];
    expect((await call('GET', '/api/enterprise/admin-page/companies')).body).toEqual({ companies: [{ id: CO, name: 'Test Org' }] });
  });

  it('an admin signs in by email alone and gets a page session that opens the page', async () => {
    const v = await signIn(ADMIN);
    expect(v.status).toBe(200);
    expect(v.body.company).toEqual({ id: CO, name: 'Test Org' });
    expect(v.body.access_token).toBeUndefined();
    expect(v.body.refresh_token).toBeUndefined();
    expect(v.body.token).toMatch(/^qmap_/);
    expect((await call('GET', '/api/enterprise/admin-page/sections', { token: v.body.token })).status).toBe(200);
  });

  it('the page session is refused by write routes under /api/enterprise', async () => {
    const { body } = await signIn(ADMIN);
    for (const [m, p, b] of [
      ['POST', '/api/enterprise/invites', { emails: ['x@test.org'] }],
      ['GET', '/api/enterprise/people'],
      ['GET', '/api/enterprise/me'],
    ]) {
      const r = await call(m, p, { token: body.token, body: b });
      expect(r.status, `${m} ${p}`).toBe(401);
      expect(r.body.code, `${m} ${p}`).toBe('page_session');
    }
    expect(writes).toEqual([]);
  });

  it('a non-admin who tries the page gets no code, no session, no membership and no seat', async () => {
    for (const email of [MEMBER, INVITED]) {
      mail = [];
      const v = await signIn(email);
      expect(mail, email).toEqual([]);
      expect(v.status, email).toBe(400);
      expect(v.body.token, email).toBeUndefined();
      expect(v.body.access_token, email).toBeUndefined();
    }
    expect(writes).toEqual([]);
  });

  it('a code from the app sign-in does not open the page', async () => {
    const companyAuth = require('../companyAuth');
    const code = await companyAuth.issueCode(CO, ADMIN);
    const v = await call('POST', '/api/enterprise/admin-page/sign-in/verify', { body: { email: ADMIN, code } });
    expect(v.status).toBe(400);
    expect(v.body.token).toBeUndefined();
  });

  it('sign-out ends the session on the server', async () => {
    const { body } = await signIn(ADMIN);
    expect((await call('GET', '/api/enterprise/admin-page/sections', { token: body.token })).status).toBe(200);
    expect((await call('POST', '/api/enterprise/admin-page/sign-out', { token: body.token })).status).toBe(200);
    expect((await call('GET', '/api/enterprise/admin-page/sections', { token: body.token })).status).toBe(401);
  });

  it('a made-up page token opens nothing', async () => {
    expect((await call('GET', '/api/enterprise/admin-page/sections', { token: 'qmap_madeup' })).status).toBe(401);
    expect((await call('GET', '/api/enterprise/admin-page/sections')).status).toBe(401);
  });
});
