import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// An organization's own AI key (ADR 0037, addendum 2026-11-02): "these api
// keys will need to be included in the app for admins only to add for
// organization users to use". One key per company, set by its admins in
// Settings › Organization; every member's AI runs on it. These run the real
// llmAuth, usageMeter and companyAiKey with the key store, the provider check
// and the database stood in for, and pin what the feature rests on:
//   - a member's AI runs on the organization's key, never their own and never
//     QuickMind's while the organization has one;
//   - a key that cannot be used STOPS the request (fail closed): a member is
//     told to let their admin know, an admin where to fix it, neither the
//     provider; the provider's verdict lands on the organization's key;
//   - an admin's key is checked with its provider before it is saved, and
//     what an admin must fix is said in words that never name QuickMind;
//   - its calls cost QuickMind nothing and are recorded as the company's.
// company-ai-key-db.test.js runs the SQL against a real Postgres, and
// company-ai-key-routes.test.js the routes over HTTP.

const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const CO_KEY = 'sk-or-v1-company-' + 'c'.repeat(30);
const CO_ANT_KEY = 'sk-ant-api03-company-' + 'a'.repeat(30);
const OWN_KEY = 'sk-or-v1-person-' + 'o'.repeat(30);
const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';

describe('the words an organization\'s people see (llmKeyRules)', () => {
  const R = require('../llmKeyRules');
  const CODES = ['byok_unavailable', 'byok_invalid_key', 'byok_no_credit', 'byok_rate_limited', 'byok_model_unavailable', 'byok_provider_unsupported', 'byok_too_long'];

  it('same codes, same 409; a member is told to let their admin know, never a provider, a page or QuickMind', () => {
    for (const code of CODES) {
      for (const provider of ['openrouter', 'anthropic', 'openai']) {
        const e = R.byokError(code, provider, { company: true });
        expect(e).toMatchObject({ code, byok: true, status: 409, company: true });
        expect(e.admin).toBeUndefined();
        expect(e.message, code).toMatch(/^Your organization's AI/);
        expect(e.message, code).not.toMatch(/OpenRouter|Anthropic|OpenAI|Claude|GPT|Settings|AI Model|QuickMind/);
      }
    }
  });

  it('an admin is told where to fix it (Admin › AI models & keys), still naming no provider or QuickMind', () => {
    for (const code of CODES) {
      const e = R.byokError(code, 'anthropic', { company: true, admin: true });
      expect(e).toMatchObject({ code, company: true, admin: true });
      expect(e.message, code).toMatch(/^Your organization's AI/);
      expect(e.message, code).not.toMatch(/OpenRouter|Anthropic|OpenAI|QuickMind|Let your admin know/);
      if (code !== 'byok_rate_limited') expect(e.message, code).toContain('Admin › AI models & keys');
    }
  });

  it('the first sentence is a title, the rest says who can help (the card splits it there)', () => {
    expect(R.byokError('byok_invalid_key', 'openrouter', { company: true }).message)
      .toBe("Your organization's AI key was refused. Let your admin know; AI is paused until it's replaced.");
    expect(R.byokError('byok_invalid_key', 'openrouter', { company: true, admin: true }).message)
      .toBe("Your organization's AI key was refused. Replace it in Admin › AI models & keys; AI on that key is paused until then.");
    expect(R.byokError('byok_rate_limited', 'openai', { company: true }).message).toMatch(/Try again in a moment\.$/);
  });

  it('a person\'s own key keeps its own sentence, naming the provider and where to fix it', () => {
    const e = R.byokError('byok_invalid_key', 'anthropic');
    expect(e.message).toBe('Your Anthropic key was rejected. Update it in Settings → AI Model.');
    expect(e.company).toBeUndefined();
  });
});

describe('whose key a member\'s AI runs on (llmAuth)', () => {
  const dbPath = require.resolve('../db');
  const keysPath = require.resolve('../llmKeys');
  const coKeyPath = require.resolve('../companyAiKey');
  const RELOAD = ['../llmAuth', '../llmQueue', '../llmClient', '../openrouterClient', '../usageMeter', '../planGate', '../config'];
  const saved = {};
  let active = {};
  const personWrites = [];
  const companyWrites = [];
  let A, prevKey;

  beforeAll(() => {
    prevKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = PLATFORM_KEY;
    for (const p of [dbPath, keysPath, coKeyPath]) saved[p] = require.cache[p];
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
    require.cache[keysPath] = {
      id: keysPath, filename: keysPath, loaded: true,
      exports: {
        activeKeyForSubject: async (sub) => active[sub] || null,
        markStatus: async (...a) => { personWrites.push(a); },
      },
    };
    require.cache[coKeyPath] = {
      id: coKeyPath, filename: coKeyPath, loaded: true,
      exports: { markStatus: async (...a) => { companyWrites.push(a); } },
    };
    for (const m of RELOAD) delete require.cache[require.resolve(m)];
    A = require('../llmAuth');
  });

  afterAll(() => {
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prevKey;
    for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
    for (const m of RELOAD) delete require.cache[require.resolve(m)];
  });

  beforeEach(() => { active = {}; personWrites.length = 0; companyWrites.length = 0; });

  // What llmKeys.activeKeyForSubject answers for a member of a company with a key.
  const companyRow = (o = {}) => ({ userId: 'u-member', plan: 'enterprise', companyId: CO, role: 'member', owner: 'company', provider: 'openrouter', status: 'ok', apiKey: CO_KEY, workspaceId: null, ...o });

  function through(sub, mw = A.withLlmAuth, inside = async () => {}) {
    return new Promise((resolve) => {
      const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
      mw({ user: sub ? { sub } : undefined }, res, (err) => {
        if (err) return resolve({ err });
        Promise.resolve(inside()).then((v) => resolve({ auth: A.currentLlmAuth(), v }), (e) => resolve({ auth: A.currentLlmAuth(), thrown: e }));
      });
    });
  }

  it('a member runs on the company\'s key: never QuickMind\'s, paid by the company, the key not enumerable', async () => {
    active.member = companyRow();
    const r = await through('member');
    expect(r.auth).toMatchObject({ source: 'user', owner: 'company', companyId: CO, provider: 'openrouter' });
    expect(A.openRouterKey(r.auth)).toBe(CO_KEY);
    expect(A.paidByUser(r.auth)).toBe(true);
    expect(A.payerOf(r.auth)).toBe('company');
    expect(JSON.stringify(r.auth)).not.toContain(CO_KEY);
    expect(JSON.stringify({ ...r.auth })).not.toContain(CO_KEY);
  });

  it('a member of a company with no key runs on QuickMind\'s AI, as before', async () => {
    active.member = { userId: 'u-member', plan: 'enterprise', companyId: CO, provider: null };
    expect((await through('member')).auth).toBe(A.PLATFORM);
  });

  it('someone in no company is untouched: their own key, recorded as theirs', async () => {
    active.person = { userId: 'u-person', plan: 'pro', provider: 'openrouter', status: 'ok', apiKey: OWN_KEY };
    const r = await through('person');
    expect(r.auth.owner).toBeUndefined();
    expect(A.openRouterKey(r.auth)).toBe(OWN_KEY);
    expect(A.payerOf(r.auth)).toBe('user');
    expect(A.payerOf(A.PLATFORM)).toBe('quickmind');
  });

  it('a key already refused stops the request with 409: a member is told to tell an admin, an admin where to fix it', async () => {
    active.member = companyRow({ status: 'invalid' });
    const r = await through('member');
    expect(r.code).toBe(409);
    expect(r.body.code).toBe('byok_invalid_key');
    expect(r.body.error).toMatch(/^Your organization's AI key was refused\. Let your admin know/);
    expect(JSON.stringify(r.body)).not.toMatch(/openrouter|OpenRouter/);
    active.admin = companyRow({ status: 'invalid', role: 'admin' });
    const a = await through('admin');
    expect(a.code).toBe(409);
    expect(a.body.error).toMatch(/^Your organization's AI key was refused\. Replace it in Admin › AI models & keys/);
  });

  it('a direct Anthropic company key goes to Anthropic with the company\'s key, never through QuickMind\'s OpenRouter', async () => {
    active.member = companyRow({ provider: 'anthropic', apiKey: CO_ANT_KEY });
    const { auth } = await through('member');
    expect(A.directProvider(auth)).toBe('anthropic');
    expect(A.providerKey(auth, 'anthropic')).toBe(CO_ANT_KEY);
    // Nothing on this key goes to QuickMind's account, whatever asks.
    expect(() => A.openRouterKey(auth)).toThrow(expect.objectContaining({ code: 'byok_unavailable', company: true }));
  });

  it('the provider refusing the key mid-request: the company\'s sentence, and the verdict on the company\'s key', () => {
    const auth = A.userAuth(companyRow());
    const err = A.userKeyFailure(auth, 401, '{"error":"invalid key"}');
    expect(err).toMatchObject({ code: 'byok_invalid_key', company: true, status: 409 });
    expect(err.message).toMatch(/^Your organization's AI key was refused\. Let your admin know/);
    expect(companyWrites).toEqual([[CO, 'openrouter', 'invalid']]);
    expect(personWrites).toEqual([]);
    const credit = A.userKeyFailure(auth, 402, '');
    expect(credit.message).toMatch(/^Your organization's AI account is out of credit/);
    expect(companyWrites[1]).toEqual([CO, 'openrouter', 'no_credit']);
    // The same refusal on an admin's request says where to fix it.
    const adminErr = A.userKeyFailure(A.userAuth(companyRow({ role: 'admin' })), 401, '');
    expect(adminErr).toMatchObject({ company: true, admin: true });
    expect(adminErr.message).toContain('Admin › AI models & keys');
  });

  it('a company key out of credit that works again is cleared on the company\'s row', () => {
    const auth = A.userAuth(companyRow({ status: 'no_credit' }));
    A.noteUserKeyOk(auth);
    expect(companyWrites).toEqual([[CO, 'openrouter', 'ok']]);
    expect(personWrites).toEqual([]);
  });

  it('saving a meeting on a refused company key: the transcript saves, every AI call refuses in the company\'s words', async () => {
    active.member = companyRow({ status: 'invalid' });
    const r = await through('member', A.withLlmAuthOrRefusal, async () => A.openRouterKey());
    expect(r.err).toBeUndefined();
    expect(r.thrown).toMatchObject({ code: 'byok_invalid_key', company: true });
    expect(r.thrown.message).toMatch(/^Your organization's AI key was refused/);
  });

  it('a scheduled task of a member runs on the company key too (resolveLlmAuth)', async () => {
    active.member = companyRow();
    const auth = await A.resolveLlmAuth('member');
    expect(auth.owner).toBe('company');
    active.member = companyRow({ status: 'invalid' });
    await expect(A.resolveLlmAuth('member')).rejects.toMatchObject({ byok: true, company: true, code: 'byok_invalid_key' });
  });
});

describe('what a call on the company key costs QuickMind (usageMeter)', () => {
  const dbPath = require.resolve('../db');
  const RELOAD = ['../llmAuth', '../usageMeter', '../planGate', '../config'];
  const saved = {};
  let queries = [];
  let quotaRow = { ai_requests: 0, est_cost_usd: 0, month_cost_usd: 0 };
  let A, U, C;

  function fakeQuery(sql, params = []) {
    queries.push({ sql, params });
    if (/SELECT plan FROM users/.test(sql)) return Promise.resolve({ rows: [{ plan: 'pro' }] });
    if (/CASE WHEN date = CURRENT_DATE THEN ai_requests/.test(sql)) return Promise.resolve({ rows: [quotaRow] });
    return Promise.resolve({ rows: [] });
  }

  beforeAll(() => {
    saved[dbPath] = require.cache[dbPath];
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: fakeQuery } } };
    for (const m of RELOAD) delete require.cache[require.resolve(m)];
    U = require('../usageMeter');
    A = require('../llmAuth');
    C = require('../config');
  });
  afterAll(() => {
    if (saved[dbPath]) require.cache[dbPath] = saved[dbPath]; else delete require.cache[dbPath];
    for (const m of RELOAD) delete require.cache[require.resolve(m)];
  });
  beforeEach(() => { queries = []; quotaRow = { ai_requests: 0, est_cost_usd: 0, month_cost_usd: 0 }; });

  const onCompanyKey = (fn) => A.runWithLlmAuth(A.userAuth({ userId: 'm1', companyId: CO, provider: 'openrouter', status: 'ok', apiKey: CO_KEY }), fn);
  const EVENT = { cost: 8, credits: 10, premium: 11, paidBy: 12, userCost: 13 };

  it('nothing of QuickMind\'s spent, no credit drawn, paid by the company, its spend kept apart', () => {
    const out = onCompanyKey(() => U.meterLLM('m1', { model: C.OPENROUTER.models['claude-sonnet'], endpoint: 'command', usage: { prompt_tokens: 1000, completion_tokens: 200, cost: 0.02 } }));
    expect(out).toMatchObject({ costUsd: 0, userCostUsd: 0.02 });
    const [e] = queries.filter((q) => /INSERT INTO usage_events/.test(q.sql));
    expect(e.params[EVENT.paidBy]).toBe('company');
    expect(e.params[EVENT.cost]).toBe(0);
    expect(e.params[EVENT.credits]).toBe(0);
    expect(e.params[EVENT.premium]).toBe(false);
    expect(e.params[EVENT.userCost]).toBe(0.02);
  });

  it('what QuickMind still pays for on that request (embeddings, speech) stays QuickMind\'s', () => {
    onCompanyKey(() => { U.meterEmbedding('m1', { tokens: 1_000_000 }); U.meterSTT('m1', 60, { endpoint: 'meeting', kind: 'streaming' }); });
    for (const e of queries.filter((q) => /INSERT INTO usage_events/.test(q.sql))) expect(e.params[EVENT.paidBy]).toBe('quickmind');
  });

  it('QuickMind\'s cost ceilings do not stop a request on the company key; they guard QuickMind\'s spend', async () => {
    quotaRow = { ai_requests: 1, est_cost_usd: 500, month_cost_usd: 5000 };
    expect((await U.checkQuota('m-over')).ok).toBe(false);
    expect((await onCompanyKey(() => U.checkQuota('m-over-2'))).ok).toBe(true);
  });

  it('a paid_by nobody knows is recorded as QuickMind\'s, never passed to the database as is', () => {
    U.meterLLM('m1', { model: 'x', endpoint: 'command', usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.01 }, paidBy: 'someone' });
    const [e] = queries.filter((q) => /INSERT INTO usage_events/.test(q.sql));
    expect(e.params[EVENT.paidBy]).toBe('quickmind');
    expect(e.params[EVENT.cost]).toBe(0.01);
  });
});

describe('an admin sets, checks and removes the key (companyAiKey flows)', () => {
  const dbPath = require.resolve('../db');
  const keyPath = require.resolve('../companyAiKey');
  const saved = {};
  let K, prevEnc;
  let row = null;            // what company_ai_keys holds for the company, as stored
  const writes = [];
  const checks = [];
  let outcome = 'ok';
  let rateOk = true;
  const ADMIN = '11111111-2222-4333-8444-555555555555';

  const pool = {
    query: async (sql, params = []) => {
      if (/INSERT INTO company_ai_keys/.test(sql)) {
        writes.push(['save', params]);
        row = { provider: params[1], key_enc: params[2], key_hint: params[3], status: params[4], workspace_id: params[5], training_ack_at: params[6] ? new Date() : null, set_by: params[7] };
        return { rows: [] };
      }
      if (/FROM company_ai_keys k\s+LEFT JOIN users u/.test(sql)) {
        return { rows: row ? [{ ...row, set_by_name: row.set_by === ADMIN ? 'Jordan' : null, set_by_email: row.set_by === ADMIN ? 'jordan@gofsco.com' : null }] : [] };
      }
      if (/SELECT provider, key_enc, workspace_id FROM company_ai_keys/.test(sql)) return { rows: row ? [row] : [] };
      // one provider's key at a time (ADR 0037 addendum 2026-11-06, phase 2)
      if (/UPDATE company_ai_keys SET status = \$3, checked_at = NOW\(\), updated_at = NOW\(\) WHERE company_id = \$1 AND provider = \$2/.test(sql)) { writes.push(['record', params]); row = { ...row, status: params[2] }; return { rowCount: 1, rows: [] }; }
      if (/DELETE FROM company_ai_keys/.test(sql)) { writes.push(['delete', params]); const had = !!row; row = null; return { rowCount: had ? 1 : 0, rows: [] }; }
      if (/FROM usage_events e/.test(sql)) return { rows: [{ cost_usd: 1.84, calls: 120 }] };
      return { rows: [] };
    },
  };
  const deps = {
    checkKey: async (provider, apiKey, opts) => { checks.push([provider, apiKey, opts]); return { outcome }; },
    hit: async () => ({ ok: rateOk }),
  };

  beforeAll(() => {
    prevEnc = process.env.INTEGRATION_ENCRYPTION_KEY;
    process.env.INTEGRATION_ENCRYPTION_KEY = 'cd'.repeat(32);
    saved[dbPath] = require.cache[dbPath];
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool } };
    saved[keyPath] = require.cache[keyPath];
    delete require.cache[keyPath];
    K = require('../companyAiKey');
  });
  afterAll(() => {
    if (prevEnc === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY; else process.env.INTEGRATION_ENCRYPTION_KEY = prevEnc;
    for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  });
  beforeEach(() => { row = null; writes.length = 0; checks.length = 0; outcome = 'ok'; rateOk = true; });

  const set = (input) => K.setChecked(CO, input, { setBy: ADMIN, ...deps });

  it('checks the key with its provider, then saves it encrypted, with who set it; answers with the last four only', async () => {
    const view = await set({ provider: 'openrouter', apiKey: `  ${CO_KEY}  ` });
    expect(checks).toEqual([['openrouter', CO_KEY, { workspaceId: null }]]);
    const [[, p]] = writes;
    expect(p[0]).toBe(CO);
    expect(p[2]).not.toContain(CO_KEY);                                  // stored as ciphertext
    expect(require('../integrations/crypto').decrypt(p[2])).toBe(CO_KEY);
    expect(p[7]).toBe(ADMIN);
    expect(view).toMatchObject({ provider: 'openrouter', label: 'OpenRouter', hint: '…' + CO_KEY.slice(-4), status: 'ok', setBy: { name: 'Jordan', email: 'jordan@gofsco.com' }, spend: { costUsd: 1.84, calls: 120 } });
    expect(JSON.stringify(view)).not.toContain(CO_KEY);
  });

  it('Anthropic and OpenAI need the training confirmation, asked before any call to the provider', async () => {
    await expect(set({ provider: 'anthropic', apiKey: CO_ANT_KEY })).rejects.toMatchObject({ status: 400, code: 'training_ack_required' });
    await expect(set({ provider: 'openai', apiKey: 'sk-proj-' + 'o'.repeat(40), acknowledgeTraining: 'yes' })).rejects.toMatchObject({ code: 'training_ack_required' });
    expect(checks).toEqual([]);
    const view = await set({ provider: 'anthropic', apiKey: CO_ANT_KEY, acknowledgeTraining: true });
    expect(view.trainingAcknowledged).toBe(true);
  });

  it('what is not a key is refused before anything else; a key its provider rejects, or a provider that cannot be reached, saves nothing', async () => {
    for (const [input, code] of [
      [{ provider: 'nope', apiKey: CO_KEY }, 'unknown_provider'],
      [{ provider: 'openrouter', apiKey: '' }, 'key_missing'],
      [{ provider: 'openrouter', apiKey: 'short' }, 'key_malformed'],
      [{ provider: 'openrouter', apiKey: CO_ANT_KEY }, 'key_wrong_provider'],
      [{ provider: 'openrouter', apiKey: CO_KEY, workspaceId: 'wrkspc_abcdef' }, 'workspace_not_supported'],
    ]) await expect(set(input), code).rejects.toMatchObject({ status: 400, code });
    expect(checks).toEqual([]);
    for (const [o, status, code] of [['invalid', 400, 'key_rejected'], ['retry', 503, 'check_unavailable'], ['needs_workspace', 400, 'key_needs_workspace']]) {
      outcome = o;
      await expect(set({ provider: 'openrouter', apiKey: CO_KEY }), o).rejects.toMatchObject({ status, code });
    }
    expect(writes).toEqual([]);
    outcome = 'no_credit';
    expect((await set({ provider: 'openrouter', apiKey: CO_KEY })).status).toBe('no_credit');   // real but cannot pay: saved, flagged
  });

  it('checks are capped per organization; past the cap, nothing reaches the provider', async () => {
    rateOk = false;
    await expect(set({ provider: 'openrouter', apiKey: CO_KEY })).rejects.toMatchObject({ status: 429, code: 'too_many_checks' });
    expect(checks).toEqual([]);
  });

  it('Check again records what the provider says now; Remove deletes the key', async () => {
    await expect(K.recheck(CO, deps)).rejects.toMatchObject({ status: 404, code: 'key_not_found' });
    await set({ provider: 'openrouter', apiKey: CO_KEY });
    outcome = 'invalid';
    expect((await K.recheck(CO, deps)).status).toBe('invalid');
    outcome = 'retry';
    await expect(K.recheck(CO, deps)).rejects.toMatchObject({ status: 503 });
    expect(writes.filter((w) => w[0] === 'record')).toHaveLength(1);
    await K.remove(CO);
    expect(await K.view(CO)).toBe(null);
  });

  it('every sentence an admin can get names no QuickMind', () => {
    for (const m of Object.values(K.MESSAGES)) {
      for (const p of ['openrouter', 'anthropic', 'openai']) expect(typeof m === 'function' ? m(p) : m).not.toMatch(/quick\s?mind/i);
    }
  });
});

describe('the schema', () => {
  const m = read('migrations.js');
  it('one key per company, encrypted, gone with its company, unreadable to any other role', () => {
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS company_ai_keys \(\s+company_id\s+UUID PRIMARY KEY REFERENCES companies\(id\) ON DELETE CASCADE/);
    expect(m).toMatch(/key_enc\s+TEXT NOT NULL/);
    expect(m).toContain('`ALTER TABLE company_ai_keys ENABLE ROW LEVEL SECURITY`');
    expect(m.indexOf('CREATE TABLE IF NOT EXISTS company_ai_keys')).toBeGreaterThan(m.indexOf('CREATE TABLE IF NOT EXISTS companies'));
  });
  it('paid_by takes company, and the old check is replaced, not left beside it', () => {
    expect(m).toContain("CHECK (paid_by IN ('quickmind', 'user', 'company')) NOT VALID");
    expect(m).toMatch(/pg_get_constraintdef\(oid\) NOT LIKE '%company%'\) THEN\s+ALTER TABLE usage_events DROP CONSTRAINT usage_events_paid_by_check;/);
  });
});
