import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const dbPath = require.resolve('../db');
const realDb = require.cache[dbPath];
let failing = true;
const fakePool = {
  query: async (sql) => {
    if (failing) throw new Error('connection terminated');
    if (/SELECT u\.plan, \(cm\.user_id IS NOT NULL\) AS is_member/.test(sql)) return { rows: [{ plan: 'pro', is_member: false }] };
    return { rows: [{}] };
  },
};

function load() {
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool } };
  for (const m of ['../planGate', '../usageMeter']) delete require.cache[require.resolve(m)];
  return { gate: require('../planGate'), meter: require('../usageMeter') };
}

afterAll(() => {
  if (realDb) require.cache[dbPath] = realDb; else delete require.cache[dbPath];
  for (const m of ['../planGate', '../usageMeter']) delete require.cache[require.resolve(m)];
});

describe('quota and plan gates fail closed', () => {
  let gate, meter;
  beforeEach(() => { failing = true; ({ gate, meter } = load()); });

  it('checkQuota refuses with quota_unavailable when usage cannot be read', async () => {
    const r = await meter.checkQuota('u1');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('quota_unavailable');
    expect(r.reason).toMatch(/Try again/);
  });

  it('checkQuota does not cache the failure: the next read after recovery allows', async () => {
    expect((await meter.checkQuota('u2')).ok).toBe(false);
    failing = false;
    expect((await meter.checkQuota('u2')).ok).toBe(true);
  });

  it('checkPlanLimit refuses with usage_unavailable (not an upgrade code) and recovers', async () => {
    const r = await gate.checkPlanLimit('u3', 'ai');
    expect(r).toMatchObject({ ok: false, code: 'usage_unavailable' });
    expect(r.code).not.toMatch(/^(plan_limit|fair_use)_/);
    failing = false;
    expect((await gate.checkPlanLimit('u3', 'ai')).ok).toBe(true);
  });

  it('allowPremium is false when the premium pool cannot be read, true once it can', async () => {
    expect(await gate.allowPremium('u4', 'pro')).toBe(false);
    failing = false;
    expect(await gate.allowPremium('u4', 'pro')).toBe(true);
  });

  it('an unread plan is Free for that request only, never cached', async () => {
    expect(await gate.getUserPlan('u5')).toBe('free');
    failing = false;
    expect(await gate.getUserPlan('u5')).toBe('pro');
  });
});
