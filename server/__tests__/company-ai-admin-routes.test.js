import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Admin › AI models & keys over HTTP (ADR 0037, addendum 2026-11-06, phase 2):
// the real routes/enterprise.js, companyAiKey, companyModels and companyBudget,
// with the database held in memory and the provider's check and the rate limit
// stood in for. What the page relies on:
//   - one key per provider, added, checked and removed by an ADMIN, always for
//     their own organization (their membership), never one a request names;
//   - a key goes in once and never comes back, in an answer or a log line;
//   - a model per task is checked against the keys present ("Models your keys
//     can't reach are never used"), and a key a chosen model runs only on
//     cannot be removed until the choice changes;
//   - the budget warns only, and every answer is the whole page.
// company-ai-settings-db.test.js runs the same SQL against a real Postgres.

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const USER_ID = '99999999-8888-4777-8666-555555555555';
const KEYS = {
  openrouter: 'sk-or-v1-company-' + 'c'.repeat(40),
  anthropic: 'sk-ant-api03-company-' + 'a'.repeat(40),
  openai: 'sk-proj-company-' + 'o'.repeat(40),
};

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
  check: require.resolve('../llmKeyCheck'),
};
const RELOAD = ['../companyAiKey', '../companyModels', '../companyBudget', '../routes/enterprise'];
const saved = {};
const logs = [];
const checks = [];
let who = null;
let outcome = 'ok';
let spent = 0;
let server, base, prevEnc;

// ── The database, in memory ───────────────────────────────────────────────────
const db = { keys: new Map(), settings: new Map() };   // keys: `${company}|${provider}` → row
const keysOf = (id) => [...db.keys.values()].filter((r) => r.company_id === id);
const writes = [];

async function query(sql, p = []) {
  if (/FROM company_ai_keys k\s+LEFT JOIN users u/.test(sql)) return { rows: keysOf(p[0]).map((r) => ({ ...r, set_by_name: r.set_by === USER_ID ? 'Jordan' : null, set_by_email: r.set_by === USER_ID ? 'jordan@gofsco.com' : null })) };
  if (/^SELECT provider FROM company_ai_keys WHERE company_id = \$1$/.test(sql)) return { rows: keysOf(p[0]).map((r) => ({ provider: r.provider })) };
  if (/^SELECT provider, key_enc, workspace_id FROM company_ai_keys/.test(sql)) return { rows: keysOf(p[0]) };
  if (/INSERT INTO company_ai_keys/.test(sql)) {
    expect(sql).toMatch(/ON CONFLICT \(company_id, provider\)/);
    writes.push(['key', p[0], p[1]]);
    db.keys.set(`${p[0]}|${p[1]}`, { company_id: p[0], provider: p[1], key_enc: p[2], key_hint: p[3], status: p[4], workspace_id: p[5], training_ack_at: p[6] ? new Date() : null, set_by: p[7] });
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE company_ai_keys SET status = \$3/.test(sql)) {
    const r = db.keys.get(`${p[0]}|${p[1]}`);
    if (r) r.status = p[2];
    return { rows: [], rowCount: r ? 1 : 0 };
  }
  if (/DELETE FROM company_ai_keys WHERE company_id = \$1 AND provider = \$2/.test(sql)) {
    writes.push(['delete', p[0], p[1]]);
    return { rows: [], rowCount: db.keys.delete(`${p[0]}|${p[1]}`) ? 1 : 0 };
  }
  if (/FROM usage_events e/.test(sql)) return { rows: [{ cost_usd: spent, calls: spent ? 40 : 0 }] };
  if (/^SELECT \* FROM company_ai_settings WHERE company_id = \$1$/.test(sql)) return { rows: db.settings.has(p[0]) ? [{ ...db.settings.get(p[0]) }] : [] };
  if (/^SELECT budget_usd, budget_warn_pct, budget_notified_month, budget_notified_pct FROM company_ai_settings/.test(sql)) return { rows: db.settings.has(p[0]) ? [{ ...db.settings.get(p[0]) }] : [] };
  if (/INSERT INTO company_ai_settings \(company_id, models_mode,/.test(sql)) {
    writes.push(['models', p[0]]);
    db.settings.set(p[0], { ...(db.settings.get(p[0]) || { budget_warn_pct: 80 }), models_mode: p[1], model_commands: p[2], model_quick: p[3], model_long: p[4], model_web: p[5], updated_by: p[6] });
    return { rows: [], rowCount: 1 };
  }
  if (/INSERT INTO company_ai_settings \(company_id, budget_usd,/.test(sql)) {
    writes.push(['budget', p[0]]);
    db.settings.set(p[0], { ...(db.settings.get(p[0]) || { models_mode: 'auto' }), budget_usd: p[1] == null ? null : String(p[1]), budget_warn_pct: p[2], budget_notified_month: null, budget_notified_pct: null, updated_by: p[3] });
    return { rows: [], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
}

const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

beforeAll(async () => {
  prevEnc = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = 'cd'.repeat(32);
  fake(paths.db, { pool: { query } });
  const log = (level) => (...a) => logs.push([level, a.join(' ')]);
  fake(paths.logger, { info: log('info'), warn: log('warn'), error: log('error'), debug() {} });
  const authenticate = (req, _res, next) => {
    req.user = { sub: 'auth-sub-1', email: 'jordan@gofsco.com', name: 'Jordan' };
    if (who) req.company = who;
    next();
  };
  authenticate.allowInactiveLicense = (_req, _res, next) => next();
  fake(paths.auth, authenticate);
  fake(paths.companies, { getCompany: async (id) => (id === CO ? { id: CO, name: 'GOFSCO' } : null), getBrand: async () => ({ id: CO, name: 'GOFSCO' }) });
  fake(paths.companyAuth, {});
  fake(paths.emails, { inviteEmail: () => ({}), codeEmail: () => ({}), budgetEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.users, { upsertUser: async () => USER_ID });
  fake(paths.rate, { hit: async () => ({ ok: true }) });
  fake(paths.check, { checkKey: async (provider, apiKey, opts) => { checks.push([provider, apiKey, opts]); return { outcome }; } });
  for (const m of RELOAD) { const p = require.resolve(m); saved[p] = require.cache[p]; delete require.cache[p]; }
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
  if (prevEnc === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY; else process.env.INTEGRATION_ENCRYPTION_KEY = prevEnc;
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => {
  who = { id: CO, role: 'admin' }; outcome = 'ok'; spent = 0;
  db.keys.clear(); db.settings.clear(); writes.length = 0; checks.length = 0; logs.length = 0;
});

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, text, body: json };
}
const addKey = (provider, extra = {}) => call('PUT', `/api/enterprise/ai-keys/${provider}`, { apiKey: KEYS[provider], acknowledgeTraining: provider !== 'openrouter', ...extra });
const PER_TASK = { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' };

describe('the page, in one answer', () => {
  it('with no key: the AI included with the license, Automatic, nothing to choose, no budget', async () => {
    const r = await call('GET', '/api/enterprise/ai');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ keys: [], spend: null, models: { mode: 'auto', commands: null, quick: null, long: null, web: null, tasks: ['commands', 'quick', 'long', 'web'], autoUses: [] } });
    expect(r.body.models.choices.every((c) => !c.reachable && c.needs)).toBe(true);
    expect(r.body.budget).toMatchObject({ limitUsd: null, warnPct: 80, reached: false, warned: false });
  });
});

describe('keys, one per provider', () => {
  it('an Anthropic key asks for the training confirmation, is checked, and is never sent back or logged', async () => {
    const refused = await call('PUT', '/api/enterprise/ai-keys/anthropic', { apiKey: KEYS.anthropic });
    expect(refused).toMatchObject({ status: 400, body: { code: 'training_ack_required', error: 'Confirm that your Anthropic account does not use API data for training.' } });
    expect(checks).toEqual([]);
    const r = await addKey('anthropic', { companyId: OTHER });
    expect(r.status).toBe(200);
    expect(checks).toEqual([['anthropic', KEYS.anthropic, { workspaceId: null }]]);
    expect(r.body.keys).toEqual([expect.objectContaining({ provider: 'anthropic', label: 'Anthropic', hint: '…' + KEYS.anthropic.slice(-4), status: 'ok', trainingAcknowledged: true, setBy: { name: 'Jordan', email: 'jordan@gofsco.com' } })]);
    expect(r.body.models.choices.filter((c) => c.reachable).map((c) => [c.id, c.runsOn])).toEqual([['claude-opus', 'anthropic'], ['claude-sonnet', 'anthropic'], ['claude-haiku', 'anthropic']]);
    expect(r.body.models.choices.find((c) => c.id === 'gemini')).toMatchObject({ reachable: false, needs: 'an OpenRouter key' });
    expect(r.text).not.toContain(KEYS.anthropic);
    expect(JSON.stringify(logs)).not.toContain(KEYS.anthropic);
    // Saved for the caller's own organization, whatever the request named.
    expect(writes).toEqual([['key', CO, 'anthropic']]);
  });

  it('a second provider is a second key, listed OpenRouter first; the spend is the month on all of them', async () => {
    await addKey('anthropic');
    spent = 12.5;
    const r = await addKey('openrouter');
    expect(r.body.keys.map((k) => k.provider)).toEqual(['openrouter', 'anthropic']);
    expect(r.body.spend).toEqual({ costUsd: 12.5, calls: 40 });
    expect(r.body.budget.spentUsd).toBe(12.5);
    expect(r.body.models.autoUses).toEqual(['Claude Opus 5.5', 'Claude Sonnet 4.6', 'Claude Haiku 5.5', 'GPT-6.1 Terra', 'GPT-6 Luna', 'Gemini 3.8 Flash']);
  });

  it('checking one again records what its provider says, on that key only', async () => {
    await addKey('anthropic');
    await addKey('openrouter');
    outcome = 'invalid';
    const r = await call('POST', '/api/enterprise/ai-keys/anthropic/check');
    expect(r.status).toBe(200);
    expect(r.body.keys.map((k) => [k.provider, k.status])).toEqual([['openrouter', 'ok'], ['anthropic', 'invalid']]);
    expect(checks.at(-1)).toEqual(['anthropic', KEYS.anthropic, { workspaceId: null }]);
  });

  it('a provider that is not one is 404, and nothing is saved', async () => {
    const r = await call('PUT', '/api/enterprise/ai-keys/mistral', { apiKey: KEYS.openrouter });
    expect(r).toMatchObject({ status: 404, body: { code: 'unknown_provider' } });
    expect(r.text).not.toContain(KEYS.openrouter);
    expect(writes).toEqual([]);
    expect((await call('POST', '/api/enterprise/ai-keys/anthropic/check')).body.code).toBe('key_not_found');
  });
});

describe('a model per task', () => {
  it('needs a key; a model no key reaches is refused by name; one that runs as itself is saved', async () => {
    expect((await call('PUT', '/api/enterprise/ai-models', PER_TASK)).body).toMatchObject({ code: 'needs_key' });
    await addKey('anthropic');
    const unreachable = await call('PUT', '/api/enterprise/ai-models', PER_TASK);
    expect(unreachable).toMatchObject({ status: 400, body: { code: 'unreachable', error: 'Gemini 3.8 Flash needs an OpenRouter key.' } });
    await addKey('openrouter');
    const r = await call('PUT', '/api/enterprise/ai-models', { ...PER_TASK, companyId: OTHER });
    expect(r.status).toBe(200);
    expect(r.body.models).toMatchObject(PER_TASK);
    expect(db.settings.get(CO)).toMatchObject({ models_mode: 'per_task', model_web: 'gemini', updated_by: USER_ID });
    expect(db.settings.has(OTHER)).toBe(false);
    expect((await call('PUT', '/api/enterprise/ai-models', { mode: 'per_task', commands: 'llama', quick: 'x', long: 'x', web: 'x' })).body.code).toBe('bad_model');
  });

  it('a key a chosen model runs only on cannot be removed; one OpenRouter can stand in for can', async () => {
    await addKey('anthropic');
    await addKey('openrouter');
    await call('PUT', '/api/enterprise/ai-models', PER_TASK);
    const inUse = await call('DELETE', '/api/enterprise/ai-keys/openrouter');
    expect(inUse).toMatchObject({ status: 409, body: { code: 'key_in_use', error: 'This OpenRouter key runs the model you chose for web answers. Choose another model for it first.' } });
    expect(db.keys.has(`${CO}|openrouter`)).toBe(true);
    // OpenRouter reaches Claude too, so the Anthropic key can go.
    const r = await call('DELETE', '/api/enterprise/ai-keys/anthropic');
    expect(r.status).toBe(200);
    expect(r.body.keys.map((k) => k.provider)).toEqual(['openrouter']);
    // Now every chosen model runs on the OpenRouter key: Automatic first.
    const last = await call('DELETE', '/api/enterprise/ai-keys/openrouter');
    expect(last).toMatchObject({ status: 409, body: { code: 'key_in_use', error: 'Every model you chose runs on this OpenRouter key. Choose Automatic, or models another key reaches, first.' } });
    // An installed app's single-key Remove is held to the same rule.
    expect((await call('DELETE', '/api/enterprise/ai-key')).body.code).toBe('key_in_use');
    await call('PUT', '/api/enterprise/ai-models', { mode: 'auto' });
    const gone = await call('DELETE', '/api/enterprise/ai-keys/openrouter');
    expect(gone.body).toMatchObject({ keys: [], models: { mode: 'auto' } });
  });
});

describe('the monthly budget (warns only)', () => {
  it('a limit and when to email; anything else is refused; empty takes it away', async () => {
    spent = 30;
    const r = await call('PUT', '/api/enterprise/ai-budget', { limitUsd: '$250', warnPct: 50 });
    expect(r.status).toBe(200);
    expect(r.body.budget).toMatchObject({ limitUsd: 250, warnPct: 50, spentUsd: 30, reached: false, warned: false });
    expect(r.body.budget.resetsOn).toMatch(/^\d{4}-\d{2}-01$/);
    expect((await call('PUT', '/api/enterprise/ai-budget', { limitUsd: -1 })).body).toMatchObject({ code: 'bad_limit' });
    expect((await call('PUT', '/api/enterprise/ai-budget', { limitUsd: 10, warnPct: 75 })).body).toMatchObject({ code: 'bad_warn' });
    spent = 260;
    expect((await call('GET', '/api/enterprise/ai')).body.budget).toMatchObject({ reached: true, warned: true });
    expect((await call('PUT', '/api/enterprise/ai-budget', { limitUsd: null })).body.budget).toMatchObject({ limitUsd: null, reached: false });
  });
});

describe('everyone but an admin', () => {
  const ROUTES = [
    ['GET', '/api/enterprise/ai'],
    ['PUT', '/api/enterprise/ai-keys/openrouter', { apiKey: KEYS.openrouter }],
    ['POST', '/api/enterprise/ai-keys/openrouter/check'],
    ['DELETE', '/api/enterprise/ai-keys/openrouter'],
    ['PUT', '/api/enterprise/ai-models', PER_TASK],
    ['PUT', '/api/enterprise/ai-budget', { limitUsd: 5 }],
  ];

  it('a member is refused every route, and nothing is read, checked or written', async () => {
    who = { id: CO, role: 'member' };
    for (const [m, p, b] of ROUTES) {
      const r = await call(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.body.code).toBe('not_admin');
      expect(r.text).not.toMatch(/OpenRouter|Anthropic|Claude|Gemini|GPT/);
    }
    expect(writes).toEqual([]);
    expect(checks).toEqual([]);
  });

  it('someone in no organization is refused too', async () => {
    who = null;
    for (const [m, p, b] of ROUTES) expect((await call(m, p, b)).body.code, `${m} ${p}`).toBe('not_a_member');
    expect(writes).toEqual([]);
  });
});
