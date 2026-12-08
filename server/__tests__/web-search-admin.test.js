import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CO = '1b0f3c52-8d1e-4a57-9a2c-3f4e5d6c7b8a';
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
const RELOAD = [require.resolve('../webSearchSettings'), require.resolve('../companyAudit'), require.resolve('../routes/webSearchAdmin'), require.resolve('../routes/admin')];
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

const rows = new Map();
const audits = [];
const logs = [];
let failReads = false;
let reads = 0;
let server, base, prevToken, S;

async function query(sql, p = []) {
  if (/^SELECT web_search FROM company_ai_settings WHERE company_id = \$1$/.test(sql)) {
    reads++;
    if (failReads) throw new Error('db down');
    return { rows: rows.has(p[0]) ? [{ web_search: rows.get(p[0]) }] : [] };
  }
  if (/INSERT INTO company_ai_settings \(company_id, web_search, updated_at\)/.test(sql) && /ON CONFLICT \(company_id\) DO UPDATE SET web_search = EXCLUDED\.web_search/.test(sql)) {
    rows.set(p[0], JSON.parse(p[1]));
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
  fake(paths.companies, { getCompany: async (id) => (id === CO ? { id: CO, name: 'Acme' } : null) });
  fake(paths.emails, { inviteEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.authority, {});
  fake(paths.aiKey, { view: async () => null });
  for (const p of RELOAD) { saved[p] = require.cache[p]; delete require.cache[p]; }
  S = require('../webSearchSettings');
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

beforeEach(() => { rows.clear(); audits.length = 0; logs.length = 0; failReads = false; reads = 0; S.bust(); });

const call = (method, path, { token = TOKEN, body } = {}) => fetch(`${base}/api/admin${path}`, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { 'x-admin-token': token } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

const URL_ = `/companies/${CO}/web-search`;

describe('the web search settings endpoint', () => {
  it('is for the server admin token only', async () => {
    expect((await call('GET', URL_, { token: null })).status).toBe(403);
    expect((await call('PUT', URL_, { token: 'x'.repeat(40), body: { blocked: ['a-site.com'] } })).status).toBe(403);
    expect(rows.size).toBe(0);
  });

  it('shows the defaults for a company with nothing set', async () => {
    const r = await call('GET', URL_);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ webSearch: { blocked: [], preferred: [], location: null }, limits: { blocked: 100, preferred: 20, city: 80 } });
  });

  it('saves, keeps fields it was not sent, and records the change once', async () => {
    let r = await call('PUT', URL_, { body: { blocked: ['A-Site.com'], location: { country: 'sa', city: 'Riyadh' } } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ webSearch: { blocked: ['a-site.com'], preferred: [], location: { country: 'SA', city: 'Riyadh' } }, changed: true });
    r = await call('PUT', URL_, { body: { preferred: ['c-site.com'] } });
    expect(r.body.webSearch).toEqual({ blocked: ['a-site.com'], preferred: ['c-site.com'], location: { country: 'SA', city: 'Riyadh' } });
    r = await call('PUT', URL_, { body: { preferred: ['c-site.com'] } });
    expect(r.body.changed).toBe(false);
    expect((await call('GET', URL_)).body.webSearch).toEqual(rows.get(CO));
    expect(audits.map((a) => [a.action, a.summary, a.sub])).toEqual([
      ['web_search.set', 'Web search settings: 1 blocked site, 0 preferred sites, Riyadh, SA (by your provider)', null],
      ['web_search.set', 'Web search settings: 1 blocked site, 1 preferred site, Riyadh, SA (by your provider)', null],
    ]);
    expect(logs.filter(([l]) => l === 'warn')).toHaveLength(2);
  });

  it('refuses bad input with a plain message and saves nothing', async () => {
    for (const [body, codeName] of [
      [{ blocked: ['https://a-site.com/x'] }, 'bad_domain'],
      [{ preferred: Array.from({ length: 21 }, (_, i) => `s${i}.com`) }, 'too_many'],
      [{ blocked: ['a-site.com'], preferred: ['a-site.com'] }, 'in_both'],
      [{ location: { country: 'XX' } }, 'bad_country'],
      [{ allowed: ['a-site.com'] }, 'bad_field'],
      [{}, 'nothing_to_change'],
    ]) {
      const r = await call('PUT', URL_, { body });
      expect(r.status, codeName).toBe(400);
      expect(r.body.code).toBe(codeName);
      expect(r.body.error).toBeTruthy();
    }
    expect(rows.size).toBe(0);
    expect(audits).toHaveLength(0);
  });

  it('answers 404 for an unknown company', async () => {
    const other = '00000000-0000-4000-8000-000000000000';
    expect((await call('GET', `/companies/${other}/web-search`)).status).toBe(404);
    expect((await call('PUT', `/companies/${other}/web-search`, { body: { blocked: ['a-site.com'] } })).status).toBe(404);
  });
});

describe('reading the settings for a question', () => {
  it('caches for 30 seconds and a change is seen at once on this server', async () => {
    rows.set(CO, { blocked: ['a-site.com'] });
    const t = 1_000_000;
    expect((await S.current(CO, { now: t })).blocked).toEqual(['a-site.com']);
    rows.set(CO, { blocked: ['b-site.org'] });
    expect((await S.current(CO, { now: t + 29_000 })).blocked).toEqual(['a-site.com']);
    expect((await S.current(CO, { now: t + 31_000 })).blocked).toEqual(['b-site.org']);
    await S.set(CO, { blocked: [] });
    expect((await S.current(CO, { now: t + 32_000 })).blocked).toEqual([]);
  });

  it('a failed read keeps the last known settings, or none, and says so in the log', async () => {
    rows.set(CO, { blocked: ['a-site.com'] });
    await S.current(CO, { now: 0 });
    failReads = true;
    expect((await S.current(CO, { now: 60_000 })).blocked).toEqual(['a-site.com']);
    S.bust();
    expect(await S.current(CO, { now: 60_000 })).toEqual({ blocked: [], preferred: [], location: null });
    expect(logs.filter(([l, m]) => l === 'warn' && /settings read failed/.test(m))).toHaveLength(2);
  });

  it('no company means no settings, without a database read', async () => {
    expect(await S.current(null)).toEqual({ blocked: [], preferred: [], location: null });
    expect(reads).toBe(0);
  });

  it('tidies stored values it reads', async () => {
    rows.set(CO, { blocked: ['A-site.com', 'not a site', 'a-site.com'], location: { country: 'fr' }, extra: 1 });
    expect(await S.read(CO)).toEqual({ blocked: ['a-site.com'], preferred: [], location: null });
  });
});
