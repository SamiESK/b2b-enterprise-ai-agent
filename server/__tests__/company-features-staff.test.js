import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const TOKEN = 't'.repeat(40);

const paths = {
  db: require.resolve('../db'),
  logger: require.resolve('../logger'),
  companies: require.resolve('../companies'),
  emails: require.resolve('../companyEmails'),
  mailer: require.resolve('../mailer'),
  authority: require.resolve('../licenseAuthority'),
  aiKey: require.resolve('../companyAiKey'),
};
const RELOAD = [require.resolve('../companyFeatures'), require.resolve('../companyAudit'), require.resolve('../routes/admin')];
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

const rows = new Map();
const audits = [];
const logs = [];
let server, base, prevToken;

async function query(sql, p = []) {
  if (/^SELECT feature, enabled, updated_at FROM company_features WHERE company_id = \$1$/.test(sql)) {
    return { rows: [...rows.values()].filter((r) => r.company_id === p[0]) };
  }
  if (/INSERT INTO company_features/.test(sql)) {
    rows.set(`${p[0]}|${p[1]}`, { company_id: p[0], feature: p[1], enabled: p[2], updated_at: new Date('2026-12-03T10:00:00Z') });
    return { rows: [], rowCount: 1 };
  }
  if (/INSERT INTO company_audit/.test(sql)) { audits.push({ companyId: p[0], sub: p[1], action: p[2], summary: p[3], meta: JSON.parse(p[4]) }); return { rows: [] }; }
  throw new Error(`unexpected SQL: ${sql}`);
}

beforeAll(async () => {
  prevToken = process.env.ADMIN_API_TOKEN;
  process.env.ADMIN_API_TOKEN = TOKEN;
  fake(paths.db, { pool: { query } });
  const log = (level) => (...a) => logs.push([level, a.join(' ')]);
  fake(paths.logger, { info: log('info'), warn: log('warn'), error: log('error'), debug() {} });
  fake(paths.companies, { getCompany: async (id) => (id === CO ? { id: CO, name: 'GOFSCO' } : null) });
  fake(paths.emails, { inviteEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.authority, {});
  fake(paths.aiKey, { view: async () => null });
  for (const p of RELOAD) { saved[p] = require.cache[p]; delete require.cache[p]; }
  const express = require('express');
  const app = express();
  app.use(express.json());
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

beforeEach(() => { rows.clear(); audits.length = 0; logs.length = 0; require('../companyFeatures').bust(); });

const call = (method, path, { token = TOKEN, body } = {}) => fetch(`${base}/api/admin${path}`, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { 'x-admin-token': token } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

describe('the staff endpoint', () => {
  it('needs the staff token', async () => {
    expect((await call('GET', `/companies/${CO}/features`, { token: null })).status).toBe(403);
    expect((await call('PUT', `/companies/${CO}/features`, { token: 'x'.repeat(40), body: { voice: false } })).status).toBe(403);
    expect(rows.size).toBe(0);
  });

  it('reads a company\'s features, on by default except data analysis and long tasks', async () => {
    const r = await call('GET', `/companies/${CO}/features`);
    expect(r.status).toBe(200);
    expect(r.body.features).toEqual({ voice: { on: true, since: null }, dailyBrief: { on: true, since: null }, dataAnalysis: { on: false, since: null }, promptLibrary: { on: false, since: null }, library: { on: false, since: null }, longTasks: { on: false, since: null }, canvas: { on: false, since: null }, webFiles: { on: false, since: null }, toolChaining: { on: false, since: null }, skills: { on: false, since: null }, skillProposals: { on: false, since: null }, arabicText: { on: false, since: null } });
  });

  it('turns both off, logs it, and records it in the company change log as the provider', async () => {
    const r = await call('PUT', `/companies/${CO}/features`, { body: { voice: false, dailyBrief: false } });
    expect(r.status).toBe(200);
    expect(r.body.changed).toEqual(['voice', 'dailyBrief']);
    expect(r.body.features.voice.on).toBe(false);
    expect(audits.map((a) => a.summary)).toEqual(['Voice: turned off by your provider', 'Daily brief: turned off by your provider']);
    expect(audits.every((a) => a.sub === null && a.action === 'feature.set' && a.meta.by === 'provider')).toBe(true);
    expect(logs.filter(([l, m]) => l === 'warn' && /feature (voice|dailyBrief) turned off/.test(m))).toHaveLength(2);
  });

  it('an unchanged value records nothing', async () => {
    await call('PUT', `/companies/${CO}/features`, { body: { voice: false } });
    audits.length = 0;
    const r = await call('PUT', `/companies/${CO}/features`, { body: { voice: false } });
    expect(r.body.changed).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('refuses a bad body and an unknown company', async () => {
    expect(await call('PUT', `/companies/${CO}/features`, { body: { voice: 'off' } })).toMatchObject({ status: 400, body: { code: 'bad_value' } });
    expect(await call('PUT', `/companies/${CO}/features`, { body: { meetings: false } })).toMatchObject({ status: 400, body: { code: 'bad_feature' } });
    expect((await call('PUT', '/companies/2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c/features', { body: { voice: false } })).status).toBe(404);
  });
});
