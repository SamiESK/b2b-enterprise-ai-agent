import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// The activity console's routes over HTTP (ADR 0037, addendum 2026-11-06,
// phase 3), through the real routes/enterprise.js with what they call stood
// in for: only a company's admins reach them, always for their own company;
// the filters arrive cleaned; a CSV comes back as a download; and what admins
// change is written to the admin changes in our own words.

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const USER_ID = '99999999-8888-4777-8666-555555555555';
const PRIYA = '11111111-2222-4333-8444-555555555555';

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
  activity: require.resolve('../companyActivity'),
  audit: require.resolve('../companyAudit'),
  downloads: require.resolve('../companyDownloads'),
  enterprise: require.resolve('../routes/enterprise'),
};
const saved = {};
const calls = [];
const audits = [];
let who = null;
let policy = null;
let server, base;

const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
const choice = (c) => ({ choice: c });

beforeAll(async () => {
  fake(paths.db, { pool: { query: async (sql, params) => {
    if (/FROM company_members m JOIN users u/.test(sql)) return { rows: params[1] === PRIYA ? [{ name: 'Priya Nair', email: 'priya@gofsco.com' }] : [] };
    return { rows: [] };
  } } });
  fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
  const authenticate = (req, _res, next) => { req.user = { sub: 'auth-sub-1', email: 'jordan@gofsco.com', name: 'Jordan' }; if (who) req.company = who; next(); };
  authenticate.allowInactiveLicense = (_req, _res, next) => next();
  fake(paths.auth, authenticate);
  fake(paths.companies, {
    getCompany: async () => ({ id: CO, name: 'GOFSCO', emailDomains: ['gofsco.com'] }),
    getBrand: async () => ({ id: CO, name: 'GOFSCO' }),
    createInvites: async (_id, emails, role) => ({ invited: emails.map((e, i) => ({ id: `i${i}`, email: e, role })), skipped: [] }),
    markInviteSent: async () => {},
    getOpenInvite: async () => ({ id: 'i9', email: 'tom@gofsco.com', role: 'member' }),
    revokeInvite: async () => {},
    setRole: async () => {},
    removeMember: async () => {},
    updateCompany: async (_id, patch) => ({ domainJoin: patch.domainJoin, emailDomains: ['gofsco.com'] }),
  });
  fake(paths.companyAuth, {});
  fake(paths.emails, { inviteEmail: () => ({}), codeEmail: () => ({}), budgetEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.users, { upsertUser: async () => USER_ID });
  fake(paths.rate, { hit: async () => ({ ok: true }) });
  fake(paths.policies, {
    KEYS: ['screenContext', 'magicDot', 'runningApps'],
    forAdmin: async () => policy,
    forCompany: async () => policy,
    set: async (_id, body) => { policy = { ...policy, ...Object.fromEntries(Object.entries(body).map(([k, v]) => [k, choice(v)])) }; return policy; },
  });
  const real = require('../companyActivity');
  fake(paths.activity, {
    cleanRange: real.cleanRange, cleanTz: real.cleanTz,
    bounds: async (range, tz) => ({ range: real.cleanRange(range), tz: real.cleanTz(tz), from: new Date('2026-11-01T00:00:00Z') }),
    track: () => (_req, _res, next) => next(),
    overview: async (id, opts) => { calls.push(['overview', id, opts]); return { requests: { count: 7 } }; },
    people: async (id, opts) => { calls.push(['people', id, opts]); return { people: [] }; },
    requests: async (id, opts) => { calls.push(['requests', id, opts]); return { requests: [], next: null }; },
    requestsCsv: async (id, opts) => { calls.push(['requestsCsv', id, opts]); return 'Time (UTC),Person\r\n2026-11-06T10:00:00.000Z,Priya Nair\r\n'; },
    peopleCsv: async (id, opts) => { calls.push(['peopleCsv', id, opts]); return 'Person,Email\r\n'; },
  });
  fake(paths.audit, {
    record: async (r) => { audits.push(r); return true; },
    list: async (id, opts) => { calls.push(['changes', id, opts]); return { changes: [], next: null }; },
  });
  fake(paths.downloads, { latestVersion: async () => '1.0.15', availableDownloads: async () => ({}) });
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

beforeEach(() => {
  who = { id: CO, role: 'admin' };
  policy = { screenContext: choice('off'), magicDot: choice('off'), runningApps: choice('on') };
  calls.length = 0;
  audits.length = 0;
});

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  // The raw bytes: Response.text() would drop a leading byte-order mark.
  const text = Buffer.from(await r.arrayBuffer()).toString('utf8');
  let json = null; try { json = JSON.parse(text); } catch { /* CSV */ }
  return { status: r.status, headers: r.headers, text, body: json };
}

const ROUTES = ['/api/enterprise/activity', '/api/enterprise/activity/people', '/api/enterprise/activity/requests', '/api/enterprise/activity/changes', '/api/enterprise/activity/export'];

describe('who reaches the activity console', () => {
  it('a member is refused every route, and nothing is read', async () => {
    who = { id: CO, role: 'member' };
    for (const p of ROUTES) expect((await call('GET', p)).body, p).toMatchObject({ code: 'not_admin' });
    expect(calls).toEqual([]);
  });

  it('someone in no organization is refused too', async () => {
    who = null;
    for (const p of ROUTES) expect((await call('GET', p)).body.code, p).toBe('not_a_member');
  });

  it('an admin reads their own organization, whatever the request names', async () => {
    await call('GET', `/api/enterprise/activity?range=7d&tz=Europe/Berlin&company=${OTHER}`);
    await call('GET', `/api/enterprise/activity/people?range=90d&companyId=${OTHER}`);
    expect(calls.map((c) => c[1])).toEqual([CO, CO]);
    expect(calls[0][2]).toEqual({ range: '7d', tz: 'Europe/Berlin', latestVersion: '1.0.15' });
    expect(calls[1][2]).toMatchObject({ range: '90d', tz: 'UTC', latestVersion: '1.0.15' });
  });
});

describe('admin changes', () => {
  it('follow the page\'s range: the changes since it began', async () => {
    const r = await call('GET', '/api/enterprise/activity/changes?range=7d&tz=Europe/Berlin');
    expect(r.body).toMatchObject({ range: '7d', tz: 'Europe/Berlin', changes: [] });
    expect(calls[0]).toEqual(['changes', CO, { before: null, from: new Date('2026-11-01T00:00:00Z') }]);
  });
});

describe('the request log\'s filters', () => {
  it('arrive cleaned: a range or a status it does not know is the default', async () => {
    await call('GET', `/api/enterprise/activity/requests?range=forever&tz=x'%3B--&status=everything&feature=quickdot&user=${PRIYA}&q=pri&before=2026-11-06T10:00:00.000000Z|${PRIYA}`);
    expect(calls[0]).toEqual(['requests', CO, { range: 'month', tz: 'UTC', status: 'all', feature: 'quickdot', model: null, userId: PRIYA, q: 'pri', before: `2026-11-06T10:00:00.000000Z|${PRIYA}` }]);
    await call('GET', '/api/enterprise/activity/requests?status=problems');
    expect(calls[1][2].status).toBe('problems');
  });
});

describe('Export CSV', () => {
  it('a download of the request log, in UTF-8 a spreadsheet opens, and the export is recorded', async () => {
    const r = await call('GET', '/api/enterprise/activity/export?kind=requests&range=7d');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/csv; charset=utf-8/);
    expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="activity-requests-7d-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.text.charCodeAt(0)).toBe(0xFEFF);
    expect(r.text).toContain('Priya Nair');
    expect(audits).toEqual([expect.objectContaining({ companyId: CO, action: 'activity.export', summary: 'Exported the request log (last 7 days) as CSV' })]);
    const p = await call('GET', '/api/enterprise/activity/export?kind=people');
    expect(p.headers.get('content-disposition')).toMatch(/activity-people-month-/);
    expect(calls.map((c) => c[0])).toEqual(['requestsCsv', 'peopleCsv']);
  });
});

describe('what admins change is written down', () => {
  it('a policy: what it is now and what it was', async () => {
    await call('PUT', '/api/enterprise/policies', { screenContext: 'off-locked', magicDot: 'off' });
    expect(audits.map((a) => [a.action, a.summary])).toEqual([['policy.set', 'Screen context: Off for everyone (was off, each person can turn it on)']]);
  });

  it('people: invitations, roles, removals, joining by domain', async () => {
    await call('POST', '/api/enterprise/invites', { emails: ['a@gofsco.com', 'b@gofsco.com'], role: 'member' });
    await call('DELETE', '/api/enterprise/invites/i9');
    await call('PATCH', `/api/enterprise/members/${PRIYA}`, { role: 'admin' });
    await call('DELETE', `/api/enterprise/members/${PRIYA}`);
    await call('PATCH', '/api/enterprise/company', { domainJoin: true });
    expect(audits.map((a) => a.summary)).toEqual([
      'Invited a@gofsco.com and b@gofsco.com as members',
      'Cancelled the invitation to tom@gofsco.com',
      'Made Priya Nair an admin',
      'Removed Priya Nair',
      'Let anyone with an @gofsco.com email join',
    ]);
    for (const a of audits) { expect(a.companyId).toBe(CO); expect(a.sub).toBe('auth-sub-1'); }
  });
});
