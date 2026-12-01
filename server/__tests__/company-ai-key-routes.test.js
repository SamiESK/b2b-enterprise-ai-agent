import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// The routes for an organization's own AI key (ADR 0037, addendum
// 2026-11-02), driven over HTTP through the real routes/enterprise.js and
// routes/admin.js, with the key store, the provider check and the database
// stood in for. "These api keys will need to be included in the app for
// admins only ... instead of the license manager." What they must keep:
//   - only the organization's ADMINS set, check or remove it, and always for
//     their own organization (their membership), never one named in a request;
//   - members and people in no organization are refused, and nothing is called;
//   - the key goes in once and is never sent back or logged;
//   - QuickMind staff see it in the License Manager and cannot change it.

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const OR_KEY = 'sk-or-v1-company-' + 'c'.repeat(40);
const TOKEN = 't'.repeat(40);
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
  coKey: require.resolve('../companyAiKey'),
  check: require.resolve('../llmKeyCheck'),
  enterprise: require.resolve('../routes/enterprise'),
  admin: require.resolve('../routes/admin'),
};
const saved = {};
const logs = [];
const calls = [];
let who = null;              // req.company the auth middleware sets: { id, role } or null
let store = null;            // the organization's key as admins see it
let failWith = null;         // an error the next flow throws
let server, base, prevToken;

const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

beforeAll(async () => {
  prevToken = process.env.ADMIN_API_TOKEN;
  process.env.ADMIN_API_TOKEN = TOKEN;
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
    getCompany: async (id) => (id === CO ? { id: CO, name: 'GOFSCO' } : null),
    getPeople: async () => ({ members: [], invites: [] }),
    getBrand: async () => ({ id: CO, name: 'GOFSCO' }),
  });
  fake(paths.companyAuth, {});
  fake(paths.emails, { inviteEmail: () => ({}), codeEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.users, { upsertUser: async () => USER_ID });
  fake(paths.rate, { hit: async () => ({ ok: true }) });
  fake(paths.check, { checkKey: async () => ({ outcome: 'ok' }) });
  fake(paths.coKey, {
    view: async (id) => { calls.push(['view', id]); return store; },
    setChecked: async (id, input, opts) => {
      calls.push(['set', id, input, { setBy: opts.setBy, checkKey: typeof opts.checkKey, hit: typeof opts.hit }]);
      if (failWith) throw failWith;
      store = { provider: input.provider, label: 'OpenRouter', hint: '…' + input.apiKey.slice(-4), status: 'ok', setBy: { name: 'Jordan', email: 'jordan@gofsco.com' } };
      return store;
    },
    recheck: async (id, opts) => { calls.push(['check', id, typeof opts.checkKey]); if (failWith) throw failWith; return { ...store, status: 'invalid' }; },
    remove: async (id) => { calls.push(['remove', id]); store = null; },
  });
  for (const p of [paths.enterprise, paths.admin]) { saved[p] = require.cache[p]; delete require.cache[p]; }
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/enterprise', require('../routes/enterprise'));
  app.use('/api/admin', require('../routes/admin'));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prevToken;
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { who = { id: CO, role: 'admin' }; store = null; failWith = null; calls.length = 0; logs.length = 0; });

async function call(method, p, body, headers = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, text, body: json };
}
const did = (kind) => calls.filter((c) => c[0] === kind);

describe('in the app: an organization\'s admins', () => {
  it('set it for their own organization: the key goes to the check and save once, and never comes back', async () => {
    const r = await call('PUT', '/api/enterprise/ai-key', { provider: 'openrouter', apiKey: OR_KEY, companyId: OTHER });
    expect(r.status).toBe(200);
    expect(did('set')).toEqual([['set', CO, { provider: 'openrouter', apiKey: OR_KEY, workspaceId: undefined, acknowledgeTraining: false }, { setBy: USER_ID, checkKey: 'function', hit: 'function' }]]);
    expect(r.body.aiKey).toMatchObject({ hint: '…' + OR_KEY.slice(-4), setBy: { email: 'jordan@gofsco.com' } });
    expect(r.text).not.toContain(OR_KEY);
    expect(JSON.stringify(logs)).not.toContain(OR_KEY);
  });

  it('pass on the training confirmation only when it is exactly true', async () => {
    await call('PUT', '/api/enterprise/ai-key', { provider: 'anthropic', apiKey: OR_KEY, acknowledgeTraining: 'true' });
    await call('PUT', '/api/enterprise/ai-key', { provider: 'anthropic', apiKey: OR_KEY, acknowledgeTraining: true, workspaceId: 'wrkspc_x' });
    expect(did('set').map((c) => [c[2].acknowledgeTraining, c[2].workspaceId])).toEqual([[false, undefined], [true, 'wrkspc_x']]);
  });

  it('get what they must fix in the flow\'s own words and status', async () => {
    failWith = Object.assign(new Error('OpenRouter rejected that key. Check all of it was copied.'), { status: 400, code: 'key_rejected' });
    const r = await call('PUT', '/api/enterprise/ai-key', { provider: 'openrouter', apiKey: OR_KEY });
    expect(r).toMatchObject({ status: 400, body: { code: 'key_rejected', error: 'OpenRouter rejected that key. Check all of it was copied.' } });
    expect(r.text).not.toContain(OR_KEY);
  });

  it('see it, check it again and remove it, always their own organization\'s', async () => {
    store = { provider: 'openrouter', hint: '…cccc', status: 'ok' };
    expect((await call('GET', '/api/enterprise/ai-key')).body.aiKey.hint).toBe('…cccc');
    expect((await call('POST', '/api/enterprise/ai-key/check')).body.aiKey.status).toBe('invalid');
    expect((await call('DELETE', '/api/enterprise/ai-key')).body).toEqual({ aiKey: null });
    // the answer to Remove is what is left (one key per provider since 2026-11-06): here, none
    expect(calls.map((c) => [c[0], c[1]])).toEqual([['view', CO], ['check', CO], ['remove', CO], ['view', CO]]);
  });
});

describe('in the app: everyone else', () => {
  it('a member is refused every route, and nothing is called', async () => {
    who = { id: CO, role: 'member' };
    for (const [m, p, b] of [['GET', '/api/enterprise/ai-key'], ['PUT', '/api/enterprise/ai-key', { provider: 'openrouter', apiKey: OR_KEY }], ['POST', '/api/enterprise/ai-key/check'], ['DELETE', '/api/enterprise/ai-key']]) {
      const r = await call(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.body.code).toBe('not_admin');
    }
    expect(calls).toEqual([]);
  });

  it('someone in no organization is refused too', async () => {
    who = null;
    const r = await call('PUT', '/api/enterprise/ai-key', { provider: 'openrouter', apiKey: OR_KEY });
    expect(r).toMatchObject({ status: 403, body: { code: 'not_a_member' } });
    expect(calls).toEqual([]);
  });
});

describe('the License Manager (QuickMind staff): read-only', () => {
  const staff = { 'x-admin-token': TOKEN };

  it('shows whose AI the company runs on, who set the key, and what it spent', async () => {
    store = { provider: 'openrouter', label: 'OpenRouter', hint: '…cccc', status: 'ok', setBy: { name: 'Jordan', email: 'jordan@gofsco.com' }, spend: { costUsd: 1.5, calls: 12 } };
    const page = await call('GET', `/api/admin/companies/${CO}`, undefined, staff);
    expect(page.body).toMatchObject({ company: { id: CO }, aiKey: { hint: '…cccc', setBy: { email: 'jordan@gofsco.com' }, spend: { calls: 12 } } });
    expect((await call('GET', `/api/admin/companies/${CO}/ai-key`, undefined, staff)).body.aiKey.hint).toBe('…cccc');
  });

  it('cannot set, check or remove it: those routes do not exist there', async () => {
    for (const [m, p] of [['PUT', `/api/admin/companies/${CO}/ai-key`], ['POST', `/api/admin/companies/${CO}/ai-key/check`], ['DELETE', `/api/admin/companies/${CO}/ai-key`]]) {
      expect((await call(m, p, m === 'PUT' ? { provider: 'openrouter', apiKey: OR_KEY } : undefined, staff)).status, `${m} ${p}`).toBe(404);
    }
    expect(did('set').concat(did('check'), did('remove'))).toEqual([]);
  });

  it('needs the admin token', async () => {
    expect((await call('GET', `/api/admin/companies/${CO}/ai-key`, undefined, { 'x-admin-token': 'x'.repeat(40) })).status).toBe(403);
  });
});

// The License Manager page (admin/license-manager.html): the key is shown,
// never asked for.
describe('the License Manager page', () => {
  const src = fs.readFileSync(path.join(ROOT, 'admin/license-manager.html'), 'utf8');

  it('shows the organization\'s key from the company\'s page and has no way to set or remove one', () => {
    expect(src).toMatch(/renderAi\(d\.aiKey\);/);
    expect(src).not.toMatch(/api\('(PUT|DELETE)', '\/companies\/' \+ encodeURIComponent\(current\.id\) \+ '\/ai-key'/);
    expect(src).not.toMatch(/ai-key\/check/);
    expect(src).not.toMatch(/id="aiKeyInput"|type="password" autocomplete="off" spellcheck="false" placeholder="sk-/);
    expect(src).toContain('Admin › AI models &amp; keys');
  });
});
