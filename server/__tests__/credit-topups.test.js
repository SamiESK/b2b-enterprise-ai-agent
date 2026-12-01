import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');

/**
 * Credit top-ups: one-off Stripe purchases of premium credits for paid plans.
 * Bought credits never expire, are spent only after the month's pool, raise
 * the monthly cost ceiling by what they cost us, and the balance is DERIVED
 * (purchases − past months' overflow beyond the pool), so there is no ledger
 * of deductions to drift.
 */
describe('top-up packs (config)', () => {
  const { TOPUP_PACKS, getTopupPack, CREDITS } = require('../config');

  it('three packs at ~2× cost: $10/1,500, $25/4,000, $50/9,000', () => {
    expect(TOPUP_PACKS.small).toEqual({ key: 'small', usd: 10, credits: 1500 });
    expect(TOPUP_PACKS.medium).toEqual({ key: 'medium', usd: 25, credits: 4000 });
    expect(TOPUP_PACKS.large).toEqual({ key: 'large', usd: 50, credits: 9000 });
  });

  it('every pack keeps ≥ 50% after our cost and Stripe (2.9% + $0.30)', () => {
    for (const p of Object.values(TOPUP_PACKS)) {
      const cost = p.credits * CREDITS.usdPerCredit;
      const net = p.usd - (p.usd * 0.029 + 0.30);
      expect((net - cost) / p.usd).toBeGreaterThanOrEqual(0.5);
    }
  });

  it('getTopupPack is case-insensitive and null for anything unknown', () => {
    expect(getTopupPack('SMALL')).toBe(TOPUP_PACKS.small);
    expect(getTopupPack('huge')).toBeNull();
    expect(getTopupPack('')).toBeNull();
    expect(getTopupPack(undefined)).toBeNull();
  });
});

describe('Stripe price mapping for packs', () => {
  it('no env → no pack is purchasable; packForPrice never matches an empty id', () => {
    const { purchasablePacks, packForPrice, priceForPack } = require('../stripeClient');
    expect(purchasablePacks()).toEqual([]);
    expect(packForPrice('')).toBeNull();
    expect(packForPrice(undefined)).toBeNull();
    expect(priceForPack('small')).toBeNull();
  });
});

describe('wiring', () => {
  it('migration: credit_topups keyed UNIQUE by Stripe session, cascades with the user, premium usage index', () => {
    const m = src('migrations.js');
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS credit_topups \(/);
    expect(m).toMatch(/stripe_session_id\s+TEXT NOT NULL UNIQUE/);
    expect(m).toMatch(/user_id\s+UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE,\s*\n\s*pack/);
    expect(m).toMatch(/idx_usage_events_user_premium ON usage_events\(user_id, created_at\) WHERE is_premium = true/);
  });

  it('POST /api/billing/topup: paid plans only, one-time mode, pack in metadata on the session AND the payment intent', () => {
    const b = noComments(src('routes/billing.js'));
    const fn = b.slice(b.indexOf("router.post('/topup'"), b.indexOf("router.post('/portal'"));
    expect(fn).toMatch(/const pack = getTopupPack\(packKey\);/);
    expect(fn).toMatch(/if \(!plan\.premiumModels\) return res\.status\(403\)/);
    expect(fn).toMatch(/mode: 'payment',/);
    expect(fn).toMatch(/metadata: \{ userId, kind: 'topup', pack: pack\.key \},\s*\n\s*payment_intent_data: \{ metadata: \{ userId, kind: 'topup', pack: pack\.key \} \}/);
    expect(fn).toMatch(/status=topup/);
  });

  it('webhook: payment-mode topup sessions are recorded from OUR pack table, only when paid, idempotently', () => {
    const w = noComments(src('routes/stripeWebhook.js'));
    expect(w).toMatch(/if \(session\.mode === 'payment' && session\.metadata && session\.metadata\.kind === 'topup'\) \{\s*\n\s*await recordTopup\(session\);/);
    const fn = w.slice(w.indexOf('async function recordTopup('), w.indexOf('async function downgradeCustomer('));
    expect(fn).toMatch(/const pack = getTopupPack\(session\.metadata && session\.metadata\.pack\);/);
    expect(fn).toMatch(/if \(session\.payment_status !== 'paid'\)/);
    expect(fn).toMatch(/VALUES \(\$1, \$2, \$3, \$4, \$5, \$6\)\s*\n\s*ON CONFLICT \(stripe_session_id\) DO NOTHING/);
    expect(fn).toMatch(/\[userId, pack\.key, pack\.credits, pack\.usd, session\.id,/);   // amounts from config, never metadata
    expect(fn).not.toMatch(/metadata\.credits|metadata\.usd/);
    expect(fn).toMatch(/bustUsage\(userId\)/);
  });

  it('a stored Stripe customer id is verified, and a missing/deleted one (test-mode id after the live switch) is replaced', () => {
    const b = noComments(src('routes/billing.js'));
    const fn = b.slice(b.indexOf('async function ensureCustomer('), b.indexOf("router.post('/checkout'"));
    expect(fn).toMatch(/const c = await stripe\.customers\.retrieve\(existing\);\s*\n\s*if \(c && !c\.deleted\) return existing;/);
    expect(fn).toMatch(/if \(e\.code !== 'resource_missing'\) throw e;/);
    expect(fn).toMatch(/UPDATE users SET stripe_customer_id = \$1 WHERE id = \$2/);
    // Account deletion's own copy of the rule lives in accountDeletion.js (2026-11-12).
    const a = noComments(src('accountDeletion.js'));
    expect(a).toMatch(/if \(e\.code === 'resource_missing'\) \{[\s\S]*?billingCancelled = true;\s*\n\s*\} else \{/);
  });

  it('webhook: current_period_end is read from the subscription OR its first item (moved in API 2025-03-31.basil)', () => {
    const w = noComments(src('routes/stripeWebhook.js'));
    expect(w).toMatch(/const _item = subscription\.items && subscription\.items\.data && subscription\.items\.data\[0\];/);
    expect(w).toMatch(/const _periodEndTs\s+= subscription\.current_period_end\s+\|\| \(_item && _item\.current_period_end\)\s+\|\| null;/);
    expect(w).toMatch(/const periodEnd\s+= _periodEndTs\s+\? new Date\(_periodEndTs \* 1000\)\s+: null;/);
  });

  it('gate: allowPremium compares used against pool + carried-in top-ups; balance is derived from past overflow', () => {
    const g = noComments(src('planGate.js'));
    const usage = g.slice(g.indexOf('async function _premiumUsage('), g.indexOf('async function premiumAllowance('));
    expect(usage).toMatch(/FROM credit_topups WHERE user_id = \$1/);
    expect(usage).toMatch(/if \(row\.topup > 0\) row\.overflowBefore = await _pastPeriodOverflow\(userId, periodStart\);/);
    // The overflow computation itself — see billing-period-reset.test.js for
    // the full billing-period-vs-calendar-month split this pins.
    const overflow = g.slice(g.indexOf('async function _pastPeriodOverflow('), g.indexOf('async function _premiumUsage('));
    expect(overflow).toMatch(/SUM\(GREATEST\(m\.used - \$2, 0\)\)/);
    const allow = g.slice(g.indexOf('async function premiumAllowance('), g.indexOf('module.exports'));
    expect(allow).toMatch(/const topupIn = Math\.max\(0, u\.topup - u\.overflowBefore\);/);
    expect(allow).toMatch(/const topupBalance = Math\.max\(0, topupIn - Math\.max\(0, u\.used - pool_\)\);/);
    expect(allow).toMatch(/available: pool_ \+ topupIn/);
    expect(allow).toMatch(/return a\.used < a\.available;/);
  });

  it('monthly cost ceiling rises by the COST of carried-in top-up credits', () => {
    const u = noComments(src('usageMeter.js'));
    const fn = u.slice(u.indexOf('async function checkQuota('), u.indexOf('module.exports'));
    expect(fn).toMatch(/monthCap \+= \(a\.topupIn \|\| 0\) \* \(CREDITS\.usdPerCredit \|\| 0\.0025\);/);
  });

  it('/api/subscription reports the balance the gate uses, and only packs with a Stripe price', () => {
    const s = noComments(src('routes/subscription.js'));
    expect(s).toMatch(/allowance = await premiumAllowance\(userId, plan\);/);
    expect(s).toMatch(/topupBalance: _round\(allowance \? allowance\.topupBalance : 0\)/);
    expect(s).toMatch(/available:\s+_round\(allowance \? allowance\.available : \(plan\.monthlyPremiumCredits \|\| 0\)\)/);
    expect(s).toMatch(/const _buyable = new Set\(billingConfigured\(\) \? purchasablePacks\(\) : \[\]\);/);
    expect(s).toMatch(/available: plan\.premiumModels && _buyable\.size > 0,/);
    expect(s).toMatch(/^\s+topups,$/m);
  });

  it('the model_used event says when the pick was clamped to a base model (the out-of-credits moment)', () => {
    expect(noComments(src('aiServices.js'))).toMatch(/__clamped: !!model\._clamped/);
    expect(noComments(src('actionEngine.js'))).toMatch(/type: 'model_used', model: chunk\.__modelUsed, modelId: chunk\.__modelId, clamped: !!chunk\.__clamped/);
    expect(noComments(src('routes/ai.js'))).toMatch(/type: 'model_used', model: chunk\.__modelUsed, clamped: !!chunk\.__clamped/);
  });
});
