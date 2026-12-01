import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');

/**
 * CREDITS AND THE MONTHLY COST CEILING RESET ON THE SUBSCRIBER'S OWN BILLING
 * DATE, NOT THE 1ST OF THE CALENDAR MONTH.
 *
 * They used to reset on `date_trunc('month', CURRENT_DATE)` for every
 * account alike — so anyone who subscribed after the 1st got a SECOND full
 * credit pool days later, on the next calendar-month boundary, before Stripe
 * had renewed or charged them at all. Stripe's billing period is neither
 * fixed-length nor calendar-aligned, so lining the reset up with it needs an
 * actual record of each period's boundaries: a `billing_periods` row per
 * renewal, written by the webhook, read by planGate.currentPeriodStart and
 * shared by both the premium-credit pool (planGate.premiumAllowance) and the
 * monthly cost ceiling (usageMeter.checkQuota) so the two resets still land
 * together, just on a different day per subscriber.
 *
 * An account with no billing_periods row (never subscribed, a
 * PLAN_OVERRIDES test account, or an existing subscriber who hasn't hit a
 * renewal since this shipped) keeps the calendar-month behavior this
 * replaces — temporary for a real subscriber, permanent for one with no
 * Stripe subscription at all.
 */
describe('billing period: schema', () => {
  const m = noComments(src('migrations.js'));

  it('billing_periods records one row per renewal, keyed so a redelivered webhook cannot duplicate a period', () => {
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS billing_periods/);
    expect(m).toMatch(/user_id\s+UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
    expect(m).toMatch(/plan\s+TEXT NOT NULL/);
    expect(m).toMatch(/period_start TIMESTAMPTZ NOT NULL/);
    expect(m).toMatch(/period_end\s+TIMESTAMPTZ NOT NULL/);
    expect(m).toMatch(/UNIQUE\(user_id, period_start\)/);
    expect(m).toMatch(/CREATE INDEX IF NOT EXISTS idx_billing_periods_user ON billing_periods\(user_id, period_start DESC\)/);
  });
});

describe('billing period: recorded by the webhook, every renewal', () => {
  const w = noComments(src('routes/stripeWebhook.js'));

  it('reads current_period_start the same way current_period_end already was (the .basil item-level fallback)', () => {
    expect(w).toMatch(/const _item = subscription\.items && subscription\.items\.data && subscription\.items\.data\[0\];/);
    expect(w).toMatch(/const _periodStartTs = subscription\.current_period_start \|\| \(_item && _item\.current_period_start\) \|\| null;/);
  });

  it('upserts one row per period, only for an active subscription with both boundaries — never a canceled/incomplete one', () => {
    const fn = w.slice(w.indexOf('async function applySubscription('), w.indexOf('async function recordTopup('));
    expect(fn).toMatch(/if \(uid && active && periodStart && periodEnd\) \{/);
    expect(fn).toMatch(/INSERT INTO billing_periods \(user_id, plan, period_start, period_end\)/);
    expect(fn).toMatch(/ON CONFLICT \(user_id, period_start\) DO UPDATE SET plan = EXCLUDED\.plan, period_end = EXCLUDED\.period_end/);
    // A renewal is what changes period_start, so the same period re-arriving
    // (e.g. a plan swap mid-period) is a harmless no-op via ON CONFLICT —
    // not a second row, not a second reset.
    expect(fn.match(/period_start/g).length).toBeGreaterThanOrEqual(3);
  });

  it('busts the premium-usage cache on a genuine new period, the same as a top-up purchase does', () => {
    const fn = w.slice(w.indexOf('async function applySubscription('), w.indexOf('async function recordTopup('));
    expect(fn).toMatch(/require\('\.\.\/planGate'\)\.bustUsage\(uid\)/);
  });

  it('fails soft — a billing_periods write error never breaks the webhook (plan sync already happened above it)', () => {
    const fn = w.slice(w.indexOf('async function applySubscription('), w.indexOf('async function recordTopup('));
    const tryBlock = fn.slice(fn.indexOf('if (uid && active && periodStart && periodEnd)'));
    expect(tryBlock).toMatch(/catch \(e\) \{ logger\.warn\('stripe', `billing_periods upsert failed/);
  });
});

describe('billing period: read by planGate.currentPeriodStart, shared with the cost ceiling', () => {
  const g = noComments(src('planGate.js'));
  const u = noComments(src('usageMeter.js'));

  it('is exported, and looks up the most recent row that has not already ended', () => {
    expect(g).toMatch(/module\.exports = \{[\s\S]*currentPeriodStart/);
    const fn = g.slice(g.indexOf('async function currentPeriodStart('), g.indexOf('/**\n * Overflow'));
    expect(fn).toMatch(/ORDER BY period_start DESC LIMIT 1/);
    expect(fn).toMatch(/if \(r && new Date\(r\.period_end\) > new Date\(\)\) return new Date\(r\.period_start\);/);
  });

  it('falls back to the UTC calendar-month start when there is no current row', () => {
    const fn = g.slice(g.indexOf('function _calendarMonthStart('), g.indexOf('function _calendarMonthStart(') + 260);
    expect(fn).toMatch(/Date\.UTC\(d\.getUTCFullYear\(\), d\.getUTCMonth\(\), 1\)/);
    expect(g).toMatch(/return _calendarMonthStart\(\);\s*\n\}/);
  });

  it('_premiumUsage sums this period\'s usage from currentPeriodStart, not a hardcoded month boundary', () => {
    const fn = g.slice(g.indexOf('async function _premiumUsage('), g.indexOf('async function _premiumUsage(') + 900);
    expect(fn).toMatch(/const periodStart = await currentPeriodStart\(userId\);/);
    expect(fn).toMatch(/created_at >= \$2`,\s*\n\s*\[userId, periodStart\]/);
    expect(fn).not.toMatch(/date_trunc\('month', CURRENT_DATE\)/);
  });

  it("checkQuota's monthly ceiling reads the same currentPeriodStart — the two resets land together", () => {
    const fn = u.slice(u.indexOf('async function checkQuota('), u.indexOf('module.exports'));
    expect(fn).toMatch(/const \{ getUserPlan, premiumAllowance, currentPeriodStart \} = require\('\.\/planGate'\);/);
    expect(fn).toMatch(/const periodStart = await currentPeriodStart\(userId\);/);
    expect(fn).toMatch(/date >= \$2::date`,\s*\n\s*\[userId, periodStart\]/);
    expect(fn).not.toMatch(/date_trunc\('month', CURRENT_DATE\)/);
    // The refusal message no longer promises a specific calendar date it can't keep.
    expect(fn).toMatch(/resets on your renewal date/);
    expect(fn).not.toMatch(/resets on the 1st/);
  });
});

describe('billing period: past overflow combines real periods with the pre-history sliver', () => {
  const g = noComments(src('planGate.js'));
  const fn = g.slice(g.indexOf('async function _pastPeriodOverflow('), g.indexOf('async function _premiumUsage('));

  it('sums exact overflow from every real billing_periods row before the current one, using the PLAN ACTIVE THEN', () => {
    expect(fn).toMatch(/FROM billing_periods bp/);
    expect(fn).toMatch(/LEFT JOIN usage_events ue/);
    expect(fn).toMatch(/ue\.created_at >= bp\.period_start AND ue\.created_at < bp\.period_end/);
    expect(fn).toMatch(/WHERE bp\.user_id = \$1 AND bp\.period_start < \$2/);
    expect(fn).toMatch(/overflow \+= Math\.max\(0, Number\(r\.used\) - \(getPlan\(r\.plan\)\.monthlyPremiumCredits \|\| 0\)\)/);
  });

  it('scopes the calendar-month fallback to ONLY the sliver older than the earliest real period, never double-counting', () => {
    expect(fn).toMatch(/const before = earliestReal \|\| periodStart;/);
    expect(fn).toMatch(/WHERE user_id = \$1 AND is_premium = true AND created_at < \$3/);
    expect(fn).toMatch(/\[userId, plan\.monthlyPremiumCredits \|\| 0, before\]/);
  });

  it('fails closed on either query — an unread overflow is not zero, so it throws to _premiumUsage (premium off, not unmetered)', () => {
    expect(fn).toMatch(/catch \(e\) \{ logger\.warn\('plan', `billing-period overflow read failed: \$\{e\.message\}`\); throw e; \}/);
    expect(fn).toMatch(/catch \(e\) \{ logger\.warn\('plan', `pre-history overflow read failed: \$\{e\.message\}`\); throw e; \}/);
    expect(fn).not.toMatch(/\(allowing\)/);
  });
});
