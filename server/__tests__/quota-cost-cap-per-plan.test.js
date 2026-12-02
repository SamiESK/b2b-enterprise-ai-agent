import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

describe('daily cost cap is per plan', () => {
  const { PLANS, QUOTA, dailyCostCapUsd } = require('../config');

  it('defaults: Free $1, Pro $2, Max $4', () => {
    expect(PLANS.free.dailyCostUsd).toBe(1);
    expect(PLANS.pro.dailyCostUsd).toBe(2);
    expect(PLANS.max.dailyCostUsd).toBe(4);
  });

  it('resolves by plan name; unknown falls to Free, the tightest cap', () => {
    expect(dailyCostCapUsd('pro')).toBe(2);
    expect(dailyCostCapUsd('MAX')).toBe(4);
    expect(dailyCostCapUsd('free')).toBe(1);
    expect(dailyCostCapUsd('platinum')).toBe(1);
    expect(dailyCostCapUsd('enterprise')).toBe(4);
    expect(dailyCostCapUsd(undefined)).toBe(1);
  });

  it('a plan without its own cap falls back to the global QUOTA backstop; 0 means no cap', () => {
    expect(dailyCostCapUsd({ name: 'x' })).toBe(QUOTA.dailyCostUsd);
    expect(dailyCostCapUsd({ name: 'x', dailyCostUsd: 0 })).toBe(0);
    expect(dailyCostCapUsd({ name: 'x', dailyCostUsd: 3.5 })).toBe(3.5);
  });

  it('the caps are env-tunable and an explicit 0 survives (not swallowed by ||)', () => {
    const cfg = readFileSync(path.join(ROOT, 'config.js'), 'utf8');
    expect(cfg).toMatch(/dailyCostUsd: _envNum\('FREE_DAILY_COST_USD', 1\)/);
    expect(cfg).toMatch(/dailyCostUsd: _envNum\('PRO_DAILY_COST_USD', 2\)/);
    expect(cfg).toMatch(/dailyCostUsd: _envNum\('MAX_DAILY_COST_USD', 4\)/);
    expect(cfg).toMatch(/const _envNum = \(name, dflt\) => \{ const v = parseFloat\(process\.env\[name\]\); return Number\.isFinite\(v\) \? v : dflt; \}/);
  });
});

describe('monthly cost ceiling is per plan', () => {
  const { PLANS, CREDITS, monthlyCostCapUsd } = require('../config');

  it('defaults: Free none, Pro $12, Max $22', () => {
    expect(PLANS.free.monthlyCostUsd).toBeNull();
    expect(PLANS.pro.monthlyCostUsd).toBe(12);
    expect(PLANS.max.monthlyCostUsd).toBe(22);
  });

  it('clears a typical month plus the full premium pool on both paid plans', () => {
    const poolUsd = (p) => p.monthlyPremiumCredits * CREDITS.usdPerCredit;
    expect(PLANS.pro.monthlyCostUsd).toBeGreaterThan(6.45 + poolUsd(PLANS.pro));
    expect(PLANS.max.monthlyCostUsd).toBeGreaterThan(11 + poolUsd(PLANS.max));
  });

  it('resolves by plan; no global backstop, so a plan without one has no monthly cap', () => {
    expect(monthlyCostCapUsd('pro')).toBe(12);
    expect(monthlyCostCapUsd('max')).toBe(22);
    expect(monthlyCostCapUsd('free')).toBe(0);
    expect(monthlyCostCapUsd('nope')).toBe(0);
    expect(monthlyCostCapUsd({ name: 'x' })).toBe(0);
    expect(monthlyCostCapUsd({ name: 'x', monthlyCostUsd: 0 })).toBe(0);
    expect(monthlyCostCapUsd({ name: 'x', monthlyCostUsd: 9 })).toBe(9);
  });

  it('env-tunable, explicit 0 survives', () => {
    const cfg = readFileSync(path.join(ROOT, 'config.js'), 'utf8');
    expect(cfg).toMatch(/monthlyCostUsd: _envNum\('PRO_MONTHLY_COST_USD', 12\)/);
    expect(cfg).toMatch(/monthlyCostUsd: _envNum\('MAX_MONTHLY_COST_USD', 22\)/);
  });
});

describe('wiring — checkQuota gates on the plan caps, not the global', () => {
  const src = readFileSync(path.join(ROOT, 'usageMeter.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const fn = src.slice(src.indexOf('async function checkQuota('), src.indexOf('module.exports'));

  it('resolves the plan through planGate and derives both caps from it', () => {
    expect(fn).toMatch(/const \{ getUserPlan, premiumAllowance, currentPeriodStart \} = require\('\.\/planGate'\);/);
    expect(fn).toMatch(/const planName = await getUserPlan\(userId\);/);
    expect(fn).toMatch(/const userPaid = paidByUser\(\);/);
    expect(fn).toMatch(/const costCap = userPaid \? 0 : dailyCostCapUsd\(planName\);/);
    expect(fn).toMatch(/let monthCap = userPaid \? 0 : monthlyCostCapUsd\(planName\);/);
    expect(fn).toMatch(/if \(costCap && row\.costUsd >= costCap\)/);
    expect(fn).toMatch(/if \(monthCap && row\.monthCostUsd >= monthCap\)/);
    expect(fn).not.toMatch(/QUOTA\.dailyCostUsd/);
  });

  it('one query: today’s row and the current-billing-period sum, the same period boundary as the credit pool', () => {
    expect(fn).toMatch(/CASE WHEN date = CURRENT_DATE THEN ai_requests END/);
    expect(fn).toMatch(/CASE WHEN date = CURRENT_DATE THEN est_cost_usd END/);
    expect(fn).toMatch(/COALESCE\(SUM\(est_cost_usd\), 0\)\s+AS month_cost_usd/);
    expect(fn).toMatch(/const periodStart = await currentPeriodStart\(userId\);/);
    expect(fn).toMatch(/date >= \$2::date`,\s*\n\s*\[userId, periodStart\]/);
    const pg = readFileSync(path.join(ROOT, 'planGate.js'), 'utf8');
    expect(pg).toMatch(/async function currentPeriodStart\(userId\)/);
    expect(pg).toMatch(/module\.exports = \{[\s\S]*currentPeriodStart/);
  });

  it('short-circuits only when the request count and BOTH plan cost caps are off', () => {
    expect(fn).toMatch(/if \(!QUOTA\.dailyRequests && !costCap && !monthCap\) return \{ ok: true \};/);
  });

  it('fails closed: a DB error refuses with quota_unavailable and caches nothing', () => {
    expect(fn).toMatch(/return \{ ok: false, code: 'quota_unavailable', reason: QUOTA_UNAVAILABLE_REASON \};/);
    expect(fn).not.toMatch(/row = \{ at: now, requests: 0, costUsd: 0, monthCostUsd: 0 \};/);
  });

  it('no import cycle: planGate never requires usageMeter', () => {
    const pg = readFileSync(path.join(ROOT, 'planGate.js'), 'utf8');
    expect(pg).not.toMatch(/require\('\.\/usageMeter'\)/);
  });
});
