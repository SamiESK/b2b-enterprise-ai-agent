import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// The policy routes (ADR 0037, addendum 2026-11-06), driven over HTTP through
// the real routes/enterprise.js with the store and the database stood in for.
// What they must keep:
//   - every member's app reads the policy (GET /policies, and GET /me);
//   - only admins change it, always their own organization's (their
//     membership), never one named in the request;
//   - a member, or someone in no organization, is refused and nothing is
//     written;
//   - /me still answers when the policy cannot be read (the app keeps the one
//     it has).

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const USER_ID = '99999999-8888-4777-8666-555555555555';

const paths = {
  db: require.resolve('../db'),
  logger: require.resolve('../logger'),
  auth: require.resolve('../middleware/authenticate'),
  companies: require.resolve('../companies'),
  companyAuth: require.resolve('../companyAuth'),
  emails: require.resolve('../companyEmails'),
  mailer: require.resolve('../mailer'),
  users: require.resolve('../db/users'),
  rate: require.resolve('../rateLimit'),
  policies: require.resolve('../companyPolicies'),
  enterprise: require.resolve('../routes/enterprise'),
};
const saved = {};
const logs = [];
const calls = [];
let who = null;
let readFails = false;
let rateOk = true;
let server, base;

const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
const realPolicies = require('../companyPolicies');

beforeAll(async () => {
  fake(paths.db, { pool: { query: async () => ({ rows: [] }) } });
  const log = (level) => (...a) => logs.push([level, a.join(' ')]);
  fake(paths.logger, { info: log('info'), warn: log('warn'), error: log('error'), debug() {} });
  const authenticate = (req, _res, next) => {
    req.user = { sub: 'auth-sub-1', email: 'jordan@gofsco.com', name: 'Jordan' };
    if (who) req.company = who;
    next();
  };
  authenticate.allowInactiveLicense = (_req, _res, next) => next();
  fake(paths.auth, authenticate);
  fake(paths.companies, {
    getCompany: async (id) => (id === CO ? { id: CO, name: 'GOFSCO', seats: 10, status: 'active', startsAt: null, endsAt: null } : null),
    getPeople: async () => ({ members: [], invites: [] }),
    getBrand: async () => ({ id: CO, name: 'GOFSCO' }),
  });
  fake(paths.companyAuth, {});
  fake(paths.emails, { inviteEmail: () => ({}), codeEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.users, { upsertUser: async () => USER_ID });
  fake(paths.rate, { hit: async () => ({ ok: rateOk }) });
  fake(paths.policies, {
    ...realPolicies,
    forCompany: async (id) => {
      calls.push(['read', id]);
      if (readFails) throw new Error('relation "company_policies" does not exist');
      return realPolicies.view(null, { now: new Date('2026-11-06T12:00:00Z') });
    },
    forAdmin: async (id) => {
      calls.push(['read-admin', id]);
      return { ...realPolicies.view(null, { now: new Date('2026-11-06T12:00:00Z') }), updatedBy: { name: 'Jordan', email: 'jordan@gofsco.com' } };
    },
    set: async (id, body, opts) => {
      calls.push(['set', id, body, opts]);
      realPolicies.cleanPatch(body);   // the real validation, so a bad choice is refused here too
      return { ...realPolicies.view({ screen_context: 'off', magic_dot: 'off', running_apps: body.runningApps || 'on', updated_at: new Date() }), updatedBy: null };
    },
  });
  saved[paths.enterprise] = require.cache[paths.enterprise];
  delete require.cache[paths.enterprise];
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/enterprise', require('../routes/enterprise'));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { who = { id: CO, role: 'admin' }; readFails = false; rateOk = true; calls.length = 0; logs.length = 0; });

async function call(method, p, body) {
  const h = {};
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, body: json };
}
const did = (kind) => calls.filter((c) => c[0] === kind);

describe('every member reads the policy', () => {
  it('a member gets the switches, and not which admin changed them', async () => {
    who = { id: CO, role: 'member' };
    const r = await call('GET', '/api/enterprise/policies');
    expect(r.status).toBe(200);
    expect(r.body.admin).toBe(false);
    expect(r.body.policies.screenContext).toEqual({ choice: 'off', on: false, locked: false, since: null });
    expect(r.body.policies.runningApps.on).toBe(true);
    expect(r.body.policies.updatedBy).toBeUndefined();
    expect(did('read')).toEqual([['read', CO]]);
  });

  it('an admin also sees who changed them last', async () => {
    const r = await call('GET', '/api/enterprise/policies');
    expect(r.body.admin).toBe(true);
    expect(r.body.policies.updatedBy).toEqual({ name: 'Jordan', email: 'jordan@gofsco.com' });
    expect(did('read-admin')).toEqual([['read-admin', CO]]);
  });

  it('someone in no organization is refused', async () => {
    who = null;
    const r = await call('GET', '/api/enterprise/policies');
    expect(r).toMatchObject({ status: 403, body: { code: 'not_a_member' } });
    expect(calls).toHaveLength(0);
  });

  it('GET /me carries it, for members and admins alike', async () => {
    for (const role of ['member', 'admin']) {
      who = { id: CO, role };
      const r = await call('GET', '/api/enterprise/me');
      expect(r.status).toBe(200);
      expect(r.body.policies.magicDot).toEqual({ choice: 'off', on: false, locked: false, since: null });
      expect(r.body.policies.now).toBe('2026-11-06T12:00:00.000Z');
    }
  });

  it('GET /me still answers when the policy cannot be read, and says so in the log', async () => {
    readFails = true;
    const r = await call('GET', '/api/enterprise/me');
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('admin');
    expect(r.body.policies).toBeNull();
    expect(logs.some(([lvl, m]) => lvl === 'warn' && /policies unreadable/.test(m))).toBe(true);
  });
});

describe('only admins change it, and only their own organization\'s', () => {
  it('an admin\'s change goes to their own company, with their user id', async () => {
    const r = await call('PUT', '/api/enterprise/policies', { runningApps: 'off-locked', companyId: OTHER });
    expect(r.status).toBe(200);
    expect(did('set')).toEqual([['set', CO, { runningApps: 'off-locked', companyId: OTHER }, { by: USER_ID }]]);
    expect(r.body.policies.runningApps).toMatchObject({ choice: 'off-locked', on: false, locked: true });
    expect(logs.some(([lvl, m]) => lvl === 'info' && m.includes(`policies changed for ${CO}`) && m.includes('"runningApps":"off-locked"'))).toBe(true);
  });

  it('a member is refused, and nothing is written', async () => {
    who = { id: CO, role: 'member' };
    const r = await call('PUT', '/api/enterprise/policies', { screenContext: 'on-locked' });
    expect(r).toMatchObject({ status: 403, body: { code: 'not_admin' } });
    expect(did('set')).toHaveLength(0);
  });

  it('someone in no organization is refused', async () => {
    who = null;
    const r = await call('PUT', '/api/enterprise/policies', { screenContext: 'on-locked' });
    expect(r).toMatchObject({ status: 403, body: { code: 'not_a_member' } });
    expect(did('set')).toHaveLength(0);
  });

  it('a bad choice is refused with the module\'s own sentence', async () => {
    const r = await call('PUT', '/api/enterprise/policies', { magicDot: 'sometimes' });
    expect(r).toMatchObject({ status: 400, body: { code: 'bad_choice', error: 'Pick on, on and locked, off, or off and locked.' } });
  });

  it('too many changes in an hour are refused before anything is written', async () => {
    rateOk = false;
    const r = await call('PUT', '/api/enterprise/policies', { magicDot: 'on' });
    expect(r).toMatchObject({ status: 429, body: { code: 'rate_limited' } });
    expect(did('set')).toHaveLength(0);
  });
});
