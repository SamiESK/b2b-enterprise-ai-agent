import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// ADR 0022, phase 3 — usage on the user's own AI key. A call on their key
// costs QuickMind nothing, so it is recorded at zero QuickMind cost, zero
// credits and not premium, with what their key spent kept beside it. These
// run the real usageMeter and planGate against a stand-in database and pin:
// the cost caps and the premium pool stop counting it; the request still
// counts toward the daily command caps (product limits, not cost limits); and
// QuickMind's own key behaves exactly as before.

const dbPath = require.resolve('../db');
const RELOAD = ['../llmAuth', '../usageMeter', '../planGate', '../config'];
const saved = {};

let queries = [];
let plan = 'pro';
let quotaRow = { ai_requests: 0, est_cost_usd: 0, month_cost_usd: 0 };
let premiumUsed = 0;
let failUsageRead = false;
let A, U, P, C;

function fakeQuery(sql, params = []) {
  queries.push({ sql, params });
  if (/SELECT plan FROM users/.test(sql)) return Promise.resolve({ rows: [{ plan }] });
  if (/FROM billing_periods/.test(sql)) return Promise.resolve({ rows: [] });
  if (/CASE WHEN date = CURRENT_DATE THEN ai_requests/.test(sql)) {
    if (failUsageRead) return Promise.reject(new Error('connection terminated'));
    return Promise.resolve({ rows: [quotaRow] });
  }
  if (/FROM usage_events\s+WHERE user_id = \$1 AND is_premium = true AND created_at >= \$2/.test(sql)) return Promise.resolve({ rows: [{ used: premiumUsed }] });
  if (/FROM credit_topups/.test(sql)) return Promise.resolve({ rows: [{ topup: 0 }] });
  return Promise.resolve({ rows: [] });
}

beforeAll(() => {
  saved[dbPath] = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: fakeQuery } } };
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  U = require('../usageMeter');
  P = require('../planGate');
  A = require('../llmAuth');
  C = require('../config');
});

afterAll(() => {
  if (saved[dbPath]) require.cache[dbPath] = saved[dbPath]; else delete require.cache[dbPath];
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => {
  queries = []; plan = 'pro'; premiumUsed = 0; failUsageRead = false;
  quotaRow = { ai_requests: 0, est_cost_usd: 0, month_cost_usd: 0 };
});

const onOwnKey = (fn) => A.runWithLlmAuth(A.userAuth({ userId: 'k1', provider: 'openrouter', status: 'ok', apiKey: 'sk-or-v1-' + 'x'.repeat(40) }), fn);
const insert = (re) => queries.filter((q) => re.test(q.sql));
// Param positions, from the INSERT column lists in usageMeter.js.
const USAGE = { requests: 1, cost: 6, userCost: 7 };
const EVENT = { cost: 8, credits: 10, premium: 11, paidBy: 12, userCost: 13 };

describe('metering a call: who paid', () => {
  const premiumModel = () => C.OPENROUTER.models['claude-sonnet'];
  const real = { prompt_tokens: 1000, completion_tokens: 200, cost: 0.02 };

  it('on QuickMind\'s key: cost, credits and premium as before, marked paid by QuickMind', () => {
    U.meterLLM('user-a', { model: premiumModel(), endpoint: 'command', usage: real });
    const [u] = insert(/INSERT INTO usage \(/);
    const [e] = insert(/INSERT INTO usage_events/);
    expect(u.params[USAGE.cost]).toBe(0.02);
    expect(u.params[USAGE.userCost]).toBe(0);
    expect(e.params[EVENT.cost]).toBe(0.02);
    expect(e.params[EVENT.credits]).toBe(C.costToCredits(0.02));
    expect(e.params[EVENT.premium]).toBe(true);
    expect(e.params[EVENT.paidBy]).toBe('quickmind');
    expect(e.params[EVENT.userCost]).toBe(0);
  });

  it('on the user\'s own key: nothing of QuickMind\'s spent, no credit drawn; their spend kept apart; the request still counts', () => {
    const out = onOwnKey(() => U.meterLLM('user-b', { model: premiumModel(), endpoint: 'command', usage: real }));
    expect(out).toMatchObject({ costUsd: 0, userCostUsd: 0.02 });
    const [u] = insert(/INSERT INTO usage \(/);
    const [e] = insert(/INSERT INTO usage_events/);
    expect(u.params[USAGE.requests]).toBe(1);
    expect(u.params[USAGE.cost]).toBe(0);
    expect(u.params[USAGE.userCost]).toBe(0.02);
    expect(e.params[EVENT.cost]).toBe(0);
    expect(e.params[EVENT.credits]).toBe(0);
    expect(e.params[EVENT.premium]).toBe(false);
    expect(e.params[EVENT.paidBy]).toBe('user');
    expect(e.params[EVENT.userCost]).toBe(0.02);
  });

  it('what QuickMind still pays for on that request (embeddings, speech) stays QuickMind\'s', () => {
    onOwnKey(() => { U.meterEmbedding('user-c', { tokens: 1_000_000 }); U.meterSTT('user-c', 60, { endpoint: 'meeting', kind: 'streaming' }); });
    for (const e of insert(/INSERT INTO usage_events/)) {
      expect(e.params[EVENT.paidBy]).toBe('quickmind');
      expect(e.params[EVENT.cost]).toBeGreaterThan(0);
    }
  });

  it('an action\'s rollup: total_cost_usd is QuickMind\'s spend, user_cost_usd what the key spent', async () => {
    await (async () => {
      const txn = U.startTxn({ userId: 'user-d', kind: 'command', label: 'command' });
      onOwnKey(() => U.meterLLM('user-d', { model: premiumModel(), endpoint: 'command', usage: real }));
      U.meterEmbedding('user-d', { tokens: 1_000_000 });
      await U.flushTxn(txn);
    })();
    const [t] = insert(/INSERT INTO usage_transactions/);
    const embedCost = U.embeddingCostUsd(1_000_000);
    expect(t.params[7]).toBeCloseTo(embedCost, 10);   // total_cost_usd
    expect(t.params[11]).toBeCloseTo(0.02, 10);       // user_cost_usd
    expect(t.params[9]).toBe(0);                      // premium_credits: none drawn
  });
});

describe('cost caps (checkQuota)', () => {
  it('QuickMind\'s spend over the daily cap stops a request on QuickMind\'s key', async () => {
    quotaRow = { ai_requests: 3, est_cost_usd: 50, month_cost_usd: 50 };
    expect(await U.checkQuota('quota-1')).toMatchObject({ ok: false });
  });

  it('the same day does not stop a request on the user\'s own key: those caps guard QuickMind\'s spend', async () => {
    quotaRow = { ai_requests: 3, est_cost_usd: 50, month_cost_usd: 50 };
    expect(await onOwnKey(() => U.checkQuota('quota-2'))).toEqual({ ok: true });
  });

  it('the request-count cap still applies on the user\'s key: it is an abuse guard, not a cost one', async () => {
    quotaRow = { ai_requests: C.QUOTA.dailyRequests, est_cost_usd: 0, month_cost_usd: 0 };
    expect(await onOwnKey(() => U.checkQuota('quota-3'))).toMatchObject({ ok: false });
  });

  it('still fails closed on the user\'s key: an unread count is not zero', async () => {
    failUsageRead = true;
    expect(await onOwnKey(() => U.checkQuota('quota-4'))).toMatchObject({ ok: false, code: 'quota_unavailable' });
  });
});

describe('premium models (allowPremium)', () => {
  it('Free never runs a premium model on QuickMind\'s key; on its own key it may', async () => {
    plan = 'free';
    expect(await P.allowPremium('prem-1', 'free')).toBe(false);
    expect(await onOwnKey(() => P.allowPremium('prem-1', 'free'))).toBe(true);
  });

  it('a paid plan with its pool spent falls back to base on QuickMind\'s key, not on its own', async () => {
    premiumUsed = 999_999;
    expect(await P.allowPremium('prem-2', 'pro')).toBe(false);
    expect(await onOwnKey(() => P.allowPremium('prem-3', 'pro'))).toBe(true);
  });

  it('the pool itself only ever counts premium credits QuickMind paid for', () => {
    // A call on the user's key is written with is_premium = false and credits 0
    // (above), so the pool's own query needs no change to leave it out.
    expect(read('planGate.js')).toMatch(/SELECT COALESCE\(SUM\(credits\), 0\) AS used FROM usage_events\s+WHERE user_id = \$1 AND is_premium = true AND created_at >= \$2/);
  });
});

describe('what stays as it was', () => {
  it('the daily command caps count actions whoever paid (Free\'s 15, the fair-use ceilings)', () => {
    const gate = read('planGate.js');
    expect(gate).toMatch(/SELECT COUNT\(\*\) FROM usage_transactions\s+WHERE user_id = \$1 AND kind IN \('command','quickdot','task'\)/);
    expect(gate).not.toMatch(/paid_by/);
  });

  it('picking a model in Settings stays a paid-plan feature', () => {
    expect(read('routes/ai.js')).toContain("const _effectiveModel = _plan.modelSelection ? modelPick(preferredModel) : 'auto';");
  });
});

describe('the schema and what the apps are told', () => {
  it('new columns default to "QuickMind paid, nothing on a user\'s key", so existing rows mean what they meant', () => {
    const m = read('migrations.js');
    expect(m).toContain("ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS paid_by TEXT NOT NULL DEFAULT 'quickmind'");
    expect(m).toContain('ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0');
    expect(m).toContain('ALTER TABLE usage ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0');
    expect(m).toContain('ALTER TABLE usage_transactions ADD COLUMN IF NOT EXISTS user_cost_usd NUMERIC NOT NULL DEFAULT 0');
    expect(m).toMatch(/CHECK \(paid_by IN \('quickmind', 'user'\)\) NOT VALID/);
  });

  it('the Subscription screen gets what the user\'s key spent this period, separately from the credit pool', () => {
    const s = read('routes/subscription.js');
    expect(s).toMatch(/SUM\(user_cost_usd\) FROM usage_events\s+WHERE user_id = \$1 AND paid_by = 'user' AND created_at >= \$2::date/);
    expect(s).toContain('ownKey,');
    // The credit breakdown is untouched: premium, QuickMind-paid credits only.
    expect(s).toMatch(/WHERE user_id = \$1 AND is_premium = true AND created_at >= \$2::date/);
  });

  it('/api/ai/usage reports both: QuickMind\'s spend and the user\'s key\'s', () => {
    const ai = read('routes/ai.js');
    expect(ai).toContain('todayUserCostUsd: Number(t.user_cost_usd || 0),');
    expect(ai).toContain('userCostUsd:  Number(m.user_cost_usd || 0),');
  });

  it('a meeting summary the user\'s key refused is not metered: that call never ran', () => {
    const src = read('routes/meetings.js');
    const fn = src.slice(src.indexOf('async function _generateMeetingNotes('));
    expect(fn).toMatch(/if \(!byokCode\) \{\s*try \{\s*const \{ meterLLM \} = require\('\.\.\/usageMeter'\);/);
  });
});
