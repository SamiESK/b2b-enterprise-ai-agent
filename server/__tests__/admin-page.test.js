import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.resolve(HERE, '..', f), 'utf8');

const CO = '11111111-1111-4111-8111-111111111111';
const SECRET_KEY = 'sk-ant-api03-SECRETSECRETSECRET';
const SECRET_HINT = 'XyZ12';
const SECRET_URL = 'https://datafabric.internal.example:8443/mcp';

describe('the client admin web page', () => {
  const saved = {};
  const paths = {
    db: require.resolve('../db'),
    logger: require.resolve('../logger'),
    rate: require.resolve('../rateLimit'),
    session: require.resolve('../adminPageSession'),
    gate: require.resolve('../companyGate'),
    companies: require.resolve('../companies'),
    activity: require.resolve('../companyActivity'),
    mcp: require.resolve('../companyMcp'),
    policies: require.resolve('../companyPolicies'),
    features: require.resolve('../companyFeatures'),
    keys: require.resolve('../companyAiKey'),
    onprem: require.resolve('../onpremLicense'),
    sandbox: require.resolve('../sandboxClient'),
    page: require.resolve('../companyAdminPage'),
    route: require.resolve('../routes/adminPage'),
  };
  let state, server, base, rateOk;
  const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

  const query = async (sql, params) => {
    if (/^SELECT feature, enabled, updated_at FROM company_features/.test(sql)) {
      return { rows: Object.entries(state.sections).filter(([, v]) => v != null).map(([feature, enabled]) => ({ feature, enabled, updated_at: '2026-12-04T10:00:00Z' })) };
    }
    if (/INSERT INTO company_features/.test(sql)) { state.sections[params[1]] = params[2]; return { rowCount: 1, rows: [] }; }
    if (/SELECT DISTINCT c\.id, c\.name/.test(sql)) {
      return { rows: Object.values(state.sections).some((v) => v === true) ? [{ id: CO, name: 'Test Org' }] : [] };
    }
    if (/^SELECT 1/.test(sql)) return { rows: [{ '?column?': 1 }] };
    if (/jsonb_array_elements/.test(sql)) return { rows: [{ name: 'datafabric', calls: 12, failures: 1 }] };
    if (/FROM usage_unmet u JOIN usage_tool_calls/.test(sql)) { state.unmetSql.push({ sql, params }); return { rows: [{ kind: 'diagram', tool_kind: 'web_search', count: 2 }, { kind: 'diagram', tool_kind: 'file', count: 1 }] }; }
    if (/FROM usage_unmet/.test(sql)) { state.unmetSql.push({ sql, params }); return { rows: [{ kind: 'diagram', count: 4 }, { kind: 'other', count: 1 }] }; }
    return { rows: [] };
  };

  async function get(p, role = 'admin') {
    const headers = role ? { 'x-test-role': role, Authorization: 'Bearer qmap_test' } : {};
    const r = await fetch(base + p, { headers });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body, text, headers: r.headers };
  }

  beforeAll(async () => {
    fake(paths.db, { pool: { query } });
    fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
    fake(paths.rate, { hit: async () => ({ ok: rateOk }) });
    fake(paths.session, { lookup: async (t) => (t === 'qmap_test' ? { companyId: CO, sub: 's1', userId: 'u1', email: 'a@test.org' } : null) });
    fake(paths.gate, {
      gate: async (req) => {
        const role = req.get('x-test-role');
        if (role !== 'none') req.company = { id: CO, role, name: 'Test Org' };
        return true;
      },
    });
    fake(paths.companies, {
      getCompany: async () => ({ id: CO, name: 'Test Org', seats: 25, endsAt: '2027-01-01T00:00:00Z', status: 'active', state: 'ok', domainJoin: true, emailDomains: ['test.org'], keyHint: SECRET_HINT }),
      getPeople: async () => ({
        members: [{ userId: 'u1', email: 'a@test.org', name: 'Admin A', role: 'admin', joinedAt: '2026-11-01T00:00:00Z' }],
        invites: [{ id: 'i1', email: 'b@test.org', role: 'member', createdAt: '2026-12-01T00:00:00Z', sentAt: null }],
      }),
    });
    fake(paths.activity, {
      cleanTz: (t) => t || 'UTC',
      people: async () => ({ people: [{ userId: 'u1', lastSeenAt: '2026-12-04T09:00:00Z' }] }),
      overview: async (_id, { range }) => ({
        range, tz: 'UTC', from: '2026-12-01T00:00:00Z', to: '2026-12-05T00:00:00Z',
        requests: { count: 40, previous: 10 }, people: { active: 2, seats: 25, members: 2 }, errors: { count: 1 },
        latency: { medianMs: 1200, p95Ms: 4000 }, spend: { companyUsd: 1.5, budgetUsd: 100 },
        perDay: [{ day: '2026-12-04', requests: 40, errors: 1 }], byFeature: [{ feature: 'command', label: 'Chat', requests: 40 }],
        byModel: [{ model: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet', requests: 40, companyUsd: 1.5 }],
        topPeople: [{ userId: 'u1', name: 'Admin A', email: 'a@test.org', requests: 40, companyUsd: 1.5 }],
        attention: [{ title: SECRET_URL }],
      }),
    });
    fake(paths.mcp, {
      list: async () => [{ id: 'm1', name: 'datafabric', description: 'Reference data', signIn: 'each', status: 'connected', serverUrl: SECRET_URL, lastError: SECRET_URL,
        tools: [{ name: 'find_records', on: true }, { name: 'get_record', on: true }, { name: 'raw_sql', on: false }] }],
    });
    fake(paths.policies, {
      forCompany: async () => ({ screenContext: { choice: 'off-locked', since: null }, magicDot: { choice: 'off', since: null }, runningApps: { choice: 'on', since: '2026-12-01T00:00:00Z' }, updatedBy: { email: 'x@test.org' } }),
    });
    fake(paths.features, {
      FEATURES: { voice: { title: 'Voice' }, dailyBrief: { title: 'Daily brief' }, dataAnalysis: { title: 'Data analysis' } },
      forCompany: async () => ({ voice: { on: false }, dailyBrief: { on: false }, dataAnalysis: { on: true } }),
    });
    fake(paths.keys, {
      getKeys: async () => [{ provider: 'anthropic', label: 'Anthropic', hint: SECRET_HINT, status: 'ok', apiKey: SECRET_KEY, setBy: { email: 'x@test.org' } }],
    });
    fake(paths.onprem, { status: () => ({ ok: true, status: 'active', seats: 25, validUntil: '2026-12-11T00:00:00Z', lastError: SECRET_URL }) });
    fake(paths.sandbox, { configured: () => true });
    for (const p of [paths.page, paths.route]) { saved[p] = require.cache[p]; delete require.cache[p]; }
    const R = require('../routes/adminPage');
    R.setBuild({ commit: 'abc1234', version: '1.0.0' });
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/enterprise/admin-page', R.api);
    app.use(R.site);
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
  });

  beforeEach(() => {
    rateOk = true;
    state = { unmetSql: [], sections: { adminPagePeople: null, adminPageUsage: null, adminPageSources: null, adminPageServer: null } };
  });

  const allOn = () => { for (const k of Object.keys(state.sections)) state.sections[k] = true; };

  it('serves the page with a strict content policy and no outside scripts', async () => {
    for (const p of ['/admin', '/admin/app.js', '/admin/app.css']) {
      const r = await get(p, null);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('content-security-policy')).toMatch(/default-src 'none'; script-src 'self'/);
    }
    const html = (await get('/admin', null)).text;
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toMatch(/<script src="\/admin\/app\.js"><\/script>/);
  });

  it('lists the organization only when a section is on', async () => {
    expect((await get('/api/enterprise/admin-page/companies', null)).body).toEqual({ companies: [] });
    state.sections.adminPageUsage = true;
    expect((await get('/api/enterprise/admin-page/companies', null)).body).toEqual({ companies: [{ id: CO, name: 'Test Org' }] });
    rateOk = false;
    expect((await get('/api/enterprise/admin-page/companies', null)).status).toBe(429);
  });

  it('needs a signed-in admin of the organization', async () => {
    allOn();
    expect((await get('/api/enterprise/admin-page/sections', null)).status).toBe(401);
    const member = await get('/api/enterprise/admin-page/sections', 'member');
    expect(member.status).toBe(403);
    expect(member.body.code).toBe('not_admin');
    expect((await get('/api/enterprise/admin-page/people', 'member')).status).toBe(403);
    expect((await get('/api/enterprise/admin-page/sections', 'none')).body.code).toBe('not_a_member');
  });

  it('every section is off until the provider turns it on, and the server refuses it while off', async () => {
    const s = await get('/api/enterprise/admin-page/sections');
    expect(s.status).toBe(200);
    expect(Object.values(s.body.sections).every((v) => v.on === false)).toBe(true);
    for (const n of ['people', 'usage', 'sources', 'server']) {
      const r = await get(`/api/enterprise/admin-page/${n}`);
      expect(r.status, n).toBe(403);
      expect(r.body.code).toBe('section_off');
    }
    state.sections.adminPagePeople = true;
    expect((await get('/api/enterprise/admin-page/people')).status).toBe(200);
    expect((await get('/api/enterprise/admin-page/usage')).status).toBe(403);
    state.sections.adminPagePeople = false;
    expect((await get('/api/enterprise/admin-page/people')).status).toBe(403);
  });

  it('people and seats', async () => {
    allOn();
    const r = (await get('/api/enterprise/admin-page/people')).body;
    expect(r.seats).toEqual({ total: 25, members: 1, invited: 1 });
    expect(r.domainJoin).toBe(true);
    expect(r.members[0]).toMatchObject({ name: 'Admin A', role: 'admin', lastActiveAt: '2026-12-04T09:00:00Z' });
    expect(r.invites[0]).toMatchObject({ email: 'b@test.org', role: 'member', sentAt: null });
  });

  it('usage: only the periods the page offers', async () => {
    allOn();
    const r = (await get('/api/enterprise/admin-page/usage?range=today')).body;
    expect(r.range).toBe('month');
    expect((await get('/api/enterprise/admin-page/usage?range=90d')).body.range).toBe('90d');
    expect(r.spend).toEqual({ companyUsd: 1.5, budgetUsd: 100 });
    expect(r.dataSourceCalls).toEqual([{ name: 'datafabric', calls: 12, failures: 1 }]);
    expect(r.byModel[0]).toEqual({ label: 'Claude Sonnet', requests: 40, companyUsd: 1.5 });
    expect(r.attention).toBeUndefined();
  });

  it('usage: requests the agent could not do, as counts per kind for the period and this organization only', async () => {
    allOn();
    const r = await get('/api/enterprise/admin-page/usage?range=7d');
    expect(r.body.unmetRequests).toEqual([
      { kind: 'diagram', count: 4, tools: [{ tool: 'web_search', count: 2 }, { tool: 'file', count: 1 }] },
      { kind: 'other', count: 1, tools: [] },
    ]);
    expect(state.unmetSql.length).toBe(2);
    for (const q of state.unmetSql) {
      expect(q.params[0]).toBe(CO);
      expect(q.params.length).toBe(3);
      expect(q.sql).toMatch(/company_id = \$1 AND (u\.)?created_at >= \$2 AND (u\.)?created_at < \$3/);
      expect(q.sql).not.toMatch(/user_id|request_id,|feature/);
    }
  });

  it('usage: the counts are for admins only and follow the usage section switch', async () => {
    allOn();
    expect((await get('/api/enterprise/admin-page/usage', null)).status).toBe(401);
    const member = await get('/api/enterprise/admin-page/usage', 'member');
    expect(member.status).toBe(403);
    expect(member.text).not.toContain('unmetRequests');
    state.sections.adminPageUsage = false;
    const off = await get('/api/enterprise/admin-page/usage');
    expect(off.status).toBe(403);
    expect(off.body.code).toBe('section_off');
    expect(state.unmetSql).toEqual([]);
  });

  it('the page shows the counts in the usage section', () => {
    const js = read('adminPage/app.js');
    expect(js).toContain("card('Requests the agent could not do'");
    const labels = js.slice(js.indexOf('const UNMET = {'), js.indexOf('const TOOLS = {'));
    for (const k of require('../usageLedger').UNMET_KINDS) expect(labels, k).toMatch(new RegExp(`\\b${k}: '`));
  });

  it('data sources and policies, without addresses or errors', async () => {
    allOn();
    const r = await get('/api/enterprise/admin-page/sources');
    expect(r.body.dataSources).toEqual([{ name: 'datafabric', description: 'Reference data', signIn: 'each', status: 'connected', tools: { total: 3, on: 2 } }]);
    expect(r.body.policies.map((p) => p.name)).toEqual(['Screen context', 'Open apps list', 'QuickDot']);
    expect(r.body.policies[0].setting).toBe('Off for everyone');
    expect(r.text).not.toContain(SECRET_URL);
    expect(r.text).not.toContain('x@test.org');
  });

  it('server health shows keys as present only, never their text or hint', async () => {
    allOn();
    const r = await get('/api/enterprise/admin-page/server');
    expect(r.body.server).toMatchObject({ commit: 'abc1234', database: 'ok' });
    expect(r.body.license).toMatchObject({ kind: 'server', ok: true, seats: 25 });
    expect(r.body.sandbox).toEqual({ configured: true });
    expect(r.body.features.dataAnalysis).toEqual({ title: 'Data analysis', on: true });
    expect(r.body.aiKeys).toEqual([{ provider: 'anthropic', label: 'Anthropic', present: true, status: 'ok' }]);
    expect(r.text).not.toContain(SECRET_KEY);
    expect(r.text).not.toContain(SECRET_HINT);
    expect(r.text).not.toContain(SECRET_URL);
  });

  it('answers are never cached', async () => {
    allOn();
    expect((await get('/api/enterprise/admin-page/people')).headers.get('cache-control')).toBe('no-store');
  });
});

describe('the page only reads', () => {
  it('the router writes nothing but its own sign-in and sign-out', () => {
    const src = read('routes/adminPage.js');
    expect([...src.matchAll(/api\.post\('([^']+)'/g)].map((m) => m[1])).toEqual(['/sign-in/start', '/sign-in/verify', '/sign-out']);
    expect(src).not.toMatch(/api\.(put|patch|delete)\(/);
    expect(src).not.toMatch(/site\.(post|put|patch|delete)\(/);
  });

  it('the page script calls GET for everything but its own sign-in and sign-out', () => {
    const js = read('adminPage/app.js');
    const calls = [...js.matchAll(/call\('(GET|POST|PUT|PATCH|DELETE)', '([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(calls.filter((c) => !c.startsWith('GET '))).toEqual(['POST /admin-page/sign-out', 'POST /admin-page/sign-in/start', 'POST /admin-page/sign-in/verify']);
    expect(js).not.toMatch(/'\/sign-in\//);
    expect(js).not.toMatch(/innerHTML/);
  });

  it('only staff turn sections on: the staff API sets them, the client admin API cannot', () => {
    expect(read('routes/admin.js')).toMatch(/router\.put\('\/companies\/:id\/admin-page'/);
    expect(read('routes/enterprise.js')).not.toMatch(/companyAdminPage/);
  });

  it('the server mounts the API before the enterprise router and serves the page', () => {
    const idx = read('index.js');
    const a = idx.indexOf("app.use('/api/enterprise/admin-page', apiLimiter, adminPage.api);");
    const b = idx.indexOf("app.use('/api/enterprise',   apiLimiter,  enterpriseRouter);");
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(b);
    expect(idx).toMatch(/app\.use\(adminPage\.site\);/);
  });
});

describe('section switches', () => {
  const P = require('../companyAdminPage');

  it('are stored as company_features keys the table accepts, and off by default', () => {
    for (const k of P.KEYS) expect(k).toMatch(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/);
    expect(P.view([])).toEqual({ people: { on: false, since: null }, usage: { on: false, since: null }, sources: { on: false, since: null }, server: { on: false, since: null } });
  });

  it('take only known sections and true or false', () => {
    expect(P.cleanPatch({ people: true, server: false })).toEqual({ people: true, server: false });
    expect(() => P.cleanPatch({ keys: true })).toThrow(/Pick a section/);
    expect(() => P.cleanPatch({ people: 'yes' })).toThrow(/true \(on\) or false/);
    expect(() => P.cleanPatch({})).toThrow(/Name a section/);
  });

  it('are not app features: the app and the agent never see them', () => {
    const F = require('../companyFeatures');
    for (const k of P.KEYS) expect(F.KEYS).not.toContain(k);
  });
});
