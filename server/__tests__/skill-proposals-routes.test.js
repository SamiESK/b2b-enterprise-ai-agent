import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CO = '11111111-1111-4111-8111-111111111111';
const PID = '77777777-7777-4777-8777-777777777777';
const ME = '33333333-3333-4333-8333-333333333333';

const paths = {
  proposals: require.resolve('../skillProposals'),
  features: require.resolve('../companyFeatures'),
  audit: require.resolve('../companyAudit'),
  logger: require.resolve('../logger'),
};
const ROUTES = require.resolve('../routes/skillProposals');
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

const calls = [];
const audits = [];
let featureOn = true;
let rejectLost = false;
let server;
let base;
const proposal = { id: PID, status: 'pending', description: 'Adds up a column.', seen: 3 };
const skill = { id: '99999999-9999-4999-8999-999999999999', name: 'Totals', publishedVersion: 1 };

beforeAll(async () => {
  fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
  fake(paths.audit, { record: async (a) => { audits.push(a); return true; } });
  const gate = (feature) => (req, res, next) => { calls.push(['gate', feature]); return featureOn ? next() : res.status(403).json({ code: 'feature_off', feature }); };
  fake(paths.features, { requireFeature: gate });
  fake(paths.proposals, {
    list: async (co) => { calls.push(['list', co]); return { proposals: [proposal], pending: 1, total: 1, limit: 200, days: 30 }; },
    get: async (co, id) => { calls.push(['get', co, id]); return { ...proposal, program: 'print(1)' }; },
    approve: async (co, id, by, body) => { calls.push(['approve', co, id, by, body]); return { proposal: { ...proposal, status: 'approved' }, skill, created: !body.skillId, renamed: !!(body.skillId && body.name), version: 1 }; },
    reject: async (co, id, by) => {
      calls.push(['reject', co, id, by]);
      if (rejectLost) throw Object.assign(new Error('This proposal was already approved or rejected.'), { status: 409, code: 'not_pending' });
      return { ...proposal, status: 'rejected' };
    },
    remove: async (co, id) => { calls.push(['remove', co, id]); return { removed: id }; },
  });
  saved[ROUTES] = require.cache[ROUTES];
  delete require.cache[ROUTES];
  const R = require('../routes/skillProposals');
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.headers['x-role'];
    req.user = { sub: 'sub-1', email: 'a@example.com', name: 'A' };
    req.company = role ? { id: CO, role } : null;
    next();
  });
  app.use('/api/enterprise/skill-proposals', R.companyRoutes({ upsertUser: async () => ME, limited: async () => false }));
  app.use('/api/admin/companies/:id/skill-proposals', R.providerRoutes({ companies: { getCompany: async (id) => (id === CO ? { id: CO } : null) } }));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { calls.length = 0; audits.length = 0; featureOn = true; rejectLost = false; });

async function call(method, url, { role, body } = {}) {
  const r = await fetch(`${base}${url}`, {
    method, headers: { 'content-type': 'application/json', ...(role ? { 'x-role': role } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

const E = '/api/enterprise/skill-proposals';

describe('company admins', () => {
  it('only admins reach them: members and people outside a company get 403 and nothing is called', async () => {
    for (const [m, u] of [['GET', E], ['GET', `${E}/${PID}`], ['POST', `${E}/${PID}/approve`], ['POST', `${E}/${PID}/reject`], ['DELETE', `${E}/${PID}`]]) {
      expect((await call(m, u, { role: 'member', body: m === 'POST' ? {} : undefined })).body.code).toBe('not_admin');
      expect((await call(m, u, { body: m === 'POST' ? {} : undefined })).body.code).toBe('not_a_member');
    }
    expect(calls).toEqual([]);
  });

  it('are closed while the skillProposals switch is off', async () => {
    featureOn = false;
    const r = await call('GET', E, { role: 'admin' });
    expect(r).toEqual({ status: 403, body: { code: 'feature_off', feature: 'skillProposals' } });
    expect(calls).toEqual([['gate', 'skillProposals']]);
  });

  it('list, show, approve with a name and description, reject and remove, each change in the activity log', async () => {
    expect((await call('GET', E, { role: 'admin' })).body.proposals[0]).toMatchObject({ seen: 3 });
    expect((await call('GET', `${E}/${PID}`, { role: 'admin' })).body.proposal.program).toBe('print(1)');
    const ok = await call('POST', `${E}/${PID}/approve`, { role: 'admin', body: { name: 'Totals', description: 'Adds up.' } });
    expect(ok.body.skill).toEqual(skill);
    expect(calls).toContainEqual(['approve', CO, PID, ME, { name: 'Totals', description: 'Adds up.' }]);
    expect((await call('POST', `${E}/${PID}/reject`, { role: 'admin', body: {} })).body.proposal.status).toBe('rejected');
    expect((await call('DELETE', `${E}/${PID}`, { role: 'admin' })).body).toEqual({ removed: PID });
    expect(audits.map((a) => a.action)).toEqual(['skill.create', 'skill.publish', 'skill.proposal.approve', 'skill.proposal.reject', 'skill.proposal.remove']);
    expect(audits.every((a) => a.companyId === CO && a.sub === 'sub-1')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('print(1)');
  });

  it('a reject that loses to an approve gives 409 and writes no activity line', async () => {
    rejectLost = true;
    const r = await call('POST', `${E}/${PID}/reject`, { role: 'admin', body: {} });
    expect(r).toEqual({ status: 409, body: { error: 'This proposal was already approved or rejected.', code: 'not_pending' } });
    expect(audits).toEqual([]);
  });

  it('approving into an existing skill records the rename, the new draft and the publish like any skill change', async () => {
    audits.length = 0;
    await call('POST', `${E}/${PID}/approve`, { role: 'admin', body: { skillId: skill.id, name: 'Totals', description: 'Adds up.' } });
    expect(audits.map((a) => a.action)).toEqual(['skill.update', 'skill.draft', 'skill.publish', 'skill.proposal.approve']);
    expect(audits[2]).toMatchObject({ meta: { skillId: skill.id, version: 1 } });
  });
});

describe('the provider', () => {
  it('works for a known company, as the provider', async () => {
    const A = `/api/admin/companies/${CO}/skill-proposals`;
    expect((await call('GET', A)).status).toBe(200);
    await call('POST', `${A}/${PID}/approve`, { body: { name: 'Totals' } });
    expect(calls).toContainEqual(['approve', CO, PID, null, { name: 'Totals' }]);
    expect(audits[0]).toMatchObject({ sub: null, meta: { by: 'provider' } });
    expect((await call('GET', '/api/admin/companies/22222222-2222-4222-8222-222222222222/skill-proposals')).status).toBe(404);
  });
});
