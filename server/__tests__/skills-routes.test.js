import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CO = '11111111-1111-4111-8111-111111111111';
const SKILL = '99999999-9999-4999-8999-999999999999';
const ME = '33333333-3333-4333-8333-333333333333';

const paths = {
  skills: require.resolve('../companySkills'),
  features: require.resolve('../companyFeatures'),
  audit: require.resolve('../companyAudit'),
  logger: require.resolve('../logger'),
};
const ROUTES = require.resolve('../routes/skills');
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

const calls = [];
const audits = [];
let featureOn = true;
const limits = [];
let limitedNow = null;
let server;
let base;

const skillView = { id: SKILL, slug: 'ops', name: 'Ops report', status: 'published', publishedVersion: 2, versions: [{ version: 2 }] };

beforeAll(async () => {
  fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
  fake(paths.audit, { record: async (a) => { audits.push(a); return true; } });
  const gate = (feature, { whenOff } = {}) => (req, res, next) => (featureOn ? next() : (whenOff ? whenOff(req, res) : res.status(403).json({ code: 'feature_off', feature })));
  fake(paths.features, { requireFeature: gate });
  fake(paths.skills, {
    list: async (co) => { calls.push(['list', co]); return [skillView]; },
    get: async (co, id) => { calls.push(['get', co, id]); return skillView; },
    create: async (co, by, body) => { calls.push(['create', co, by, body.name]); return skillView; },
    update: async (co, id, by, body) => { calls.push(['update', co, id, by]); return skillView; },
    saveDraft: async (co, id, by) => { calls.push(['draft', co, id, by]); return skillView; },
    putFile: async (co, id, by, f) => { calls.push(['file', co, id, by, f.filename]); return { version: 3, file: { filename: f.filename, sha256: 'x', markers: [] } }; },
    removeFile: async (co, id, by, name) => { calls.push(['unfile', co, id, by, name]); return skillView; },
    publish: async (co, id, by, v) => { calls.push(['publish', co, id, by, v]); return skillView; },
    archive: async (co, id, by) => { calls.push(['archive', co, id, by]); return skillView; },
    offered: async (co, uid) => { calls.push(['offered', co, uid]); return [{ id: SKILL, slug: 'ops', name: 'Ops report', description: 'd', version: 2 }]; },
  });
  saved[ROUTES] = require.cache[ROUTES];
  delete require.cache[ROUTES];
  const R = require('../routes/skills');
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.headers['x-role'];
    req.user = { sub: 'sub-1', email: 'a@example.com', name: 'A' };
    req.company = role ? { id: CO, role } : null;
    next();
  });
  app.use('/api/enterprise/skills', R.companyRoutes({ upsertUser: async () => ME, limited: async (res, ns, id, max, windowSeconds) => {
    limits.push([ns, id, max, windowSeconds]);
    if (ns !== limitedNow) return false;
    res.status(429).json({ code: 'rate_limited' });
    return true;
  } }));
  app.use('/api/admin/companies/:id/skills', R.providerRoutes({ companies: { getCompany: async (id) => (id === CO ? { id: CO } : null) } }));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { calls.length = 0; audits.length = 0; limits.length = 0; limitedNow = null; featureOn = true; });

async function call(method, url, { role, body } = {}) {
  const r = await fetch(`${base}${url}`, {
    method, headers: { 'content-type': 'application/json', ...(role ? { 'x-role': role } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

describe('company admins', () => {
  it('members list the skills offered to them; an empty list while the switch is off', async () => {
    expect((await call('GET', '/api/enterprise/skills', { role: 'member' })).body).toEqual({ skills: [{ id: SKILL, slug: 'ops', name: 'Ops report', description: 'd' }] });
    featureOn = false;
    expect((await call('GET', '/api/enterprise/skills', { role: 'member' })).body).toEqual({ skills: [], off: true });
    expect((await call('GET', '/api/enterprise/skills')).status).toBe(403);
  });

  it('only an admin manages them, and only while the switch is on', async () => {
    expect((await call('GET', '/api/enterprise/skills/manage', { role: 'member' })).body.code).toBe('not_admin');
    expect((await call('GET', '/api/enterprise/skills/manage', { role: 'admin' })).body.skills[0].id).toBe(SKILL);
    featureOn = false;
    expect((await call('POST', '/api/enterprise/skills/manage', { role: 'admin', body: { name: 'x' } })).body.code).toBe('feature_off');
    expect(calls.filter((c) => c[0] === 'create')).toEqual([]);
  });

  it('create, draft, file, publish and archive act on the admin\'s own company, as them, and are logged', async () => {
    await call('POST', '/api/enterprise/skills/manage', { role: 'admin', body: { name: 'Ops report' } });
    await call('PUT', `/api/enterprise/skills/manage/${SKILL}/draft`, { role: 'admin', body: { instructions: 'x' } });
    await call('PUT', `/api/enterprise/skills/manage/${SKILL}/draft/files`, { role: 'admin', body: { filename: 't.docx', base64: 'AA==' } });
    await call('POST', `/api/enterprise/skills/manage/${SKILL}/publish`, { role: 'admin', body: { version: 1 } });
    await call('POST', `/api/enterprise/skills/manage/${SKILL}/archive`, { role: 'admin' });
    expect(calls).toEqual([
      ['create', CO, ME, 'Ops report'], ['draft', CO, SKILL, ME], ['file', CO, SKILL, ME, 't.docx'], ['publish', CO, SKILL, ME, 1], ['archive', CO, SKILL, ME],
    ]);
    expect(audits.map((a) => [a.companyId, a.sub, a.action])).toEqual([
      [CO, 'sub-1', 'skill.create'], [CO, 'sub-1', 'skill.draft'], [CO, 'sub-1', 'skill.file'], [CO, 'sub-1', 'skill.publish'], [CO, 'sub-1', 'skill.archive'],
    ]);
  });
});

describe('rate limits per company', () => {
  it('saving a draft, removing a file and publishing share one hourly limit per company', async () => {
    await call('PUT', `/api/enterprise/skills/manage/${SKILL}/draft`, { role: 'admin', body: { instructions: 'x' } });
    await call('DELETE', `/api/enterprise/skills/manage/${SKILL}/draft/files/t.docx`, { role: 'admin' });
    await call('POST', `/api/enterprise/skills/manage/${SKILL}/publish`, { role: 'admin', body: {} });
    expect(limits).toEqual([
      ['ent-skill-version', CO, 120, 3600], ['ent-skill-version', CO, 120, 3600], ['ent-skill-version', CO, 120, 3600],
    ]);
  });

  it('a company over the limit gets 429 and nothing is saved or published', async () => {
    limitedNow = 'ent-skill-version';
    expect((await call('PUT', `/api/enterprise/skills/manage/${SKILL}/draft`, { role: 'admin', body: { instructions: 'x' } })).status).toBe(429);
    expect((await call('POST', `/api/enterprise/skills/manage/${SKILL}/publish`, { role: 'admin', body: {} })).status).toBe(429);
    expect(calls).toEqual([]);
    expect(audits).toEqual([]);
    expect((await call('PUT', `/api/enterprise/skills/manage/${SKILL}/draft/files`, { role: 'admin', body: { filename: 't.docx', base64: 'AA==' } })).status).toBe(200);
    expect(limits.at(-1)).toEqual(['ent-skill-write', CO, 60, 3600]);
  });
});

describe('the provider', () => {
  it('manages a company\'s skills with the staff API, logged as the provider', async () => {
    expect((await call('GET', `/api/admin/companies/${CO}/skills`)).body.skills[0].id).toBe(SKILL);
    await call('POST', `/api/admin/companies/${CO}/skills/${SKILL}/publish`, { body: {} });
    expect(calls).toEqual([['list', CO], ['publish', CO, SKILL, null, null]]);
    expect(audits[0]).toMatchObject({ companyId: CO, sub: null, action: 'skill.publish', summary: 'Published version 2 of the skill Ops report (by your provider)', meta: { by: 'provider' } });
  });

  it('a company that does not exist is not found', async () => {
    expect((await call('GET', '/api/admin/companies/22222222-2222-4222-8222-222222222222/skills')).status).toBe(404);
  });
});
