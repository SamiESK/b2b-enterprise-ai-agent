import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 2026-10-29, billing for real customers. A renewal whose card was declined
// moved the account to Free at the first failure, while Stripe went on
// retrying: declined on the 1st, Free on the 1st, charged on the 3rd for a
// month already lost. Now the paid plan stays for BILLING.pastDueGraceDays
// from the FIRST failure (billingState.js), then Free until it is paid; the
// webhook keeps the window's start, and an hourly sweep (jobs.js) closes it
// when Stripe leaves the subscription past due. The Billing page asks Stripe
// what it will really charge (a coupon is not the list price), on which card,
// and where receipts go (GET /api/billing/details), and Update card opens the
// portal on its card form.

const require = createRequire(import.meta.url);
const { planForSubscription, paymentFailedSince, graceEndsAt, billingDetailsFrom, DAY_MS } = require('../billingState');
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(path.join(SERVER, p), 'utf8');

const NOW = Date.parse('2026-11-01T12:00:00Z');
const daysAgo = (n, from = NOW) => new Date(from - n * DAY_MS);
const PERIOD_END = 1795392000;   // 2026-11-22T00:00:00Z

describe('planForSubscription: a declined renewal keeps the plan while Stripe retries', () => {
  const plan = (status, failedSince = null) => planForSubscription({ status, planName: 'pro', failedSince, now: NOW, graceDays: 14 });

  it('active and trialing are the plan; a price that buys no plan is Free', () => {
    expect(plan('active')).toBe('pro');
    expect(plan('trialing')).toBe('pro');
    expect(planForSubscription({ status: 'active', planName: null })).toBe('free');
  });

  it('past due: the plan until the window from the FIRST failure closes, then Free', () => {
    expect(plan('past_due', null)).toBe('pro');             // just declined: the window starts now
    expect(plan('past_due', daysAgo(0))).toBe('pro');
    expect(plan('past_due', daysAgo(13.9))).toBe('pro');
    expect(plan('past_due', daysAgo(14))).toBe('free');
    expect(plan('past_due', daysAgo(30))).toBe('free');
  });

  it('unpaid, incomplete, expired, cancelled, paused: Free', () => {
    for (const s of ['unpaid', 'incomplete', 'incomplete_expired', 'canceled', 'paused', undefined]) expect(plan(s), String(s)).toBe('free');
  });
});

describe('paymentFailedSince and graceEndsAt', () => {
  it('a later event while still past due keeps the first failure; a new one starts now; anything else clears it', () => {
    const first = daysAgo(5);
    expect(paymentFailedSince('past_due', first, NOW)).toEqual(first);
    expect(paymentFailedSince('past_due', null, NOW)).toEqual(new Date(NOW));
    expect(paymentFailedSince('active', first, NOW)).toBe(null);
    expect(paymentFailedSince('unpaid', first, NOW)).toBe(null);
  });

  it('the grace ends a window after the first failure', () => {
    expect(graceEndsAt(daysAgo(5), 14)).toEqual(new Date(NOW + 9 * DAY_MS));
    expect(graceEndsAt(null)).toBe(null);
  });
});

describe('billingDetailsFrom: what Stripe will really charge, and where', () => {
  const sub = (over = {}) => ({
    id: 'sub_1', status: 'active', cancel_at_period_end: false, cancel_at: null,
    items: { data: [{ id: 'si_1', current_period_end: PERIOD_END,
      price: { id: 'price_pro', unit_amount: 2000, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } }] },
    default_payment_method: { type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2027 } },
    latest_invoice: { amount_remaining: 0, currency: 'usd', next_payment_attempt: null },
    ...over,
  });
  const planOf = (id) => (id === 'price_pro' ? 'pro' : null);

  it('a coupon: the next charge is the preview\'s amount at the period\'s end; the price stays the list price', () => {
    expect(billingDetailsFrom({ subscription: sub(), customer: { email: 'billing@acme.com' }, preview: { amount_due: 1000, currency: 'usd' }, planOf })).toEqual({
      status: 'active', plan: 'pro', email: 'billing@acme.com',
      paymentMethod: { kind: 'card', brand: 'visa', last4: '4242', expMonth: 8, expYear: 2027 },
      price: { amount: 2000, currency: 'usd', interval: 'month', intervalCount: 1 },
      nextCharge: { amount: 1000, currency: 'usd', at: new Date(PERIOD_END * 1000).toISOString(), retry: false },
    });
  });

  it('past due: the next charge is the declined invoice, when Stripe tries it again', () => {
    const d = billingDetailsFrom({ subscription: sub({ status: 'past_due', latest_invoice: { amount_remaining: 2000, currency: 'usd', next_payment_attempt: PERIOD_END - 86400 } }), preview: { amount_due: 2000, currency: 'usd' } });
    expect(d.nextCharge).toEqual({ amount: 2000, currency: 'usd', at: new Date((PERIOD_END - 86400) * 1000).toISOString(), retry: true });
  });

  it('cancelled at the period\'s end, or on flexible billing: no next charge', () => {
    expect(billingDetailsFrom({ subscription: sub({ cancel_at_period_end: true }), preview: { amount_due: 2000 } }).nextCharge).toBe(null);
    expect(billingDetailsFrom({ subscription: sub({ cancel_at: PERIOD_END }), preview: { amount_due: 2000 } }).nextCharge).toBe(null);
  });

  it('the customer\'s card when the subscription names none; a deleted customer has no email', () => {
    const d = billingDetailsFrom({ subscription: sub({ default_payment_method: null }),
      customer: { deleted: true, email: 'gone@x.com', invoice_settings: { default_payment_method: { type: 'card', card: { brand: 'amex', last4: '0005' } } } } });
    expect(d.email).toBe(null);
    expect(billingDetailsFrom({ subscription: sub({ default_payment_method: null }),
      customer: { email: 'a@b.c', invoice_settings: { default_payment_method: { type: 'link' } } } }).paymentMethod)
      .toEqual({ kind: 'link', brand: null, last4: null, expMonth: null, expYear: null });
  });

  it('nothing Stripe did not send is made up', () => {
    expect(billingDetailsFrom({ subscription: { status: 'active', items: { data: [] } } }))
      .toEqual({ status: 'active', plan: null, email: null, paymentMethod: null, price: null, nextCharge: null });
  });
});

// ── The webhook, the sweep and the routes, against a fake Stripe and database ─
describe('with Stripe and the database faked', () => {
  const paths = {
    db: require.resolve('../db'),
    logger: require.resolve('../logger'),
    redis: require.resolve('../redis'),
    stripeClient: require.resolve('../stripeClient'),
    planGate: require.resolve('../planGate'),
    sync: require.resolve('../conversationSync'),
    auth: require.resolve('../middleware/authenticate'),
    analytics: require.resolve('../analytics'),
    portal: require.resolve('../billingPortal'),
    billing: require.resolve('../routes/billing'),
    webhook: require.resolve('../routes/stripeWebhook'),
    jobs: require.resolve('../jobs'),
  };
  const saved = {};
  const calls = [], queries = [], busted = [];
  let state, server, base, portal, handleStripeWebhook, jobs;

  const PRICES = { byo: 'price_byo', pro: 'price_pro', max: 'price_max' };
  const stripe = {
    subscriptions: {
      retrieve: async (id, opts) => { calls.push(['subscriptions.retrieve', id, opts]); if (!state.live) throw Object.assign(new Error('No such subscription'), { type: 'StripeInvalidRequestError' }); return state.live; },
      list: async () => ({ data: state.live ? [state.live] : [] }),
    },
    customers: { retrieve: async (id, opts) => { calls.push(['customers.retrieve', id, opts]); return state.customer || { id }; } },
    invoices: { createPreview: async (p) => { calls.push(['invoices.createPreview', p]); if (!state.preview) throw new Error('no upcoming invoice'); return state.preview; } },
    billingPortal: {
      configurations: { list: async () => ({ data: [{ id: 'bpc_ours', metadata: { quickmind: 'plans' } }] }), update: async (id) => ({ id }), create: async () => ({ id: 'bpc_made' }) },
      sessions: { create: async (p) => { calls.push(['portal', p]); return { url: 'https://billing.stripe.com/p/session/ps_1' }; } },
    },
    prices: { retrieve: async (id) => ({ id, product: `prod_${id}` }) },
    webhooks: { constructEvent: (body) => JSON.parse(String(body)) },
  };
  const query = async (sql, params) => {
    queries.push({ sql, params });
    if (/^SELECT payment_failed_at FROM users/.test(sql)) return { rows: [{ payment_failed_at: state.failedAt }] };
    if (/^SELECT stripe_customer_id, stripe_subscription_id FROM users/.test(sql)) return { rows: [state.user] };
    if (/^SELECT stripe_customer_id FROM users/.test(sql)) return { rows: [state.user] };
    if (/UPDATE users SET plan = 'free'\s+WHERE subscription_status = 'past_due'/.test(sql)) return { rows: state.expired.map((id) => ({ id })) };
    if (/UPDATE users SET/.test(sql)) return { rowCount: 1, rows: [{ id: 'user-1' }] };
    return { rowCount: 0, rows: [] };
  };
  const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

  beforeAll(async () => {
    fake(paths.db, { pool: { query } });
    fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
    fake(paths.redis, { client: null });
    fake(paths.stripeClient, {
      stripe, isConfigured: () => true, PRICE_IDS: PRICES,
      priceForPlan: (p) => PRICES[p] || null, priceForPack: () => null,
      planForPrice: (id) => Object.keys(PRICES).find((k) => PRICES[k] === id) || null,
      baseUrl: () => 'https://api.example',
    });
    fake(paths.planGate, { getUserPlan: async () => 'pro', bustPlan: (id) => busted.push(id), bustUsage() {} });
    fake(paths.sync, { upsertUser: async () => 'user-1' });
    fake(paths.auth, (req, _res, next) => { req.user = { sub: 'auth-1', email: 'sami@example.com', name: 'Sami' }; next(); });
    fake(paths.analytics, { track() {} });
    for (const p of [paths.portal, paths.billing, paths.webhook, paths.jobs]) { saved[p] = require.cache[p]; delete require.cache[p]; }
    portal = require('../billingPortal');
    ({ handleStripeWebhook } = require('../routes/stripeWebhook'));
    jobs = require('../jobs');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/billing', require('../routes/billing'));
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
  });
  beforeEach(() => {
    state = { user: { stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' }, failedAt: null, live: null, customer: null, preview: null, expired: [] };
    calls.length = 0; queries.length = 0; busted.length = 0;
    portal._resetForTests();
  });

  const subObj = (over = {}) => ({
    id: 'sub_1', customer: 'cus_1', status: 'active', cancel_at_period_end: false, cancel_at: null, metadata: { userId: 'user-1' },
    items: { data: [{ id: 'si_1', price: { id: 'price_pro' }, current_period_end: PERIOD_END, current_period_start: PERIOD_END - 30 * 86400 }] },
    ...over,
  });
  const deliver = async (type, object) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, send() { return this; }, json() { return this; } };
    await handleStripeWebhook({ headers: {}, body: Buffer.from(JSON.stringify({ type, data: { object } })) }, res);
    return res.statusCode;
  };
  const userUpdate = () => queries.find((q) => /^\s*UPDATE users SET\s+plan = \$1/.test(q.sql));

  describe('the webhook', () => {
    it('declined: the plan stays, and the first failure is written down', async () => {
      const before = Date.now();
      expect(await deliver('customer.subscription.updated', subObj({ status: 'past_due' }))).toBe(200);
      const q = userUpdate();
      expect(q.params[0]).toBe('pro');
      expect(q.params[3]).toBe('past_due');
      expect(q.params[6]).toBeInstanceOf(Date);
      expect(q.params[6].getTime()).toBeGreaterThanOrEqual(before);
      expect(busted).toEqual(['user-1']);
    });

    it('declined again later: the window keeps its start', async () => {
      state.failedAt = daysAgo(3, Date.now());
      await deliver('customer.subscription.updated', subObj({ status: 'past_due' }));
      expect(userUpdate().params[0]).toBe('pro');
      expect(userUpdate().params[6]).toEqual(state.failedAt);
    });

    it('still declined past the window: Free, and the start stays for the sweep', async () => {
      state.failedAt = daysAgo(20, Date.now());
      await deliver('customer.subscription.updated', subObj({ status: 'past_due' }));
      expect(userUpdate().params[0]).toBe('free');
      expect(userUpdate().params[5]).toBe(null);   // no "ends on" for a plan already gone
      expect(userUpdate().params[6]).toEqual(state.failedAt);
    });

    it('paid, in the window or after it: the plan is back and the failure cleared', async () => {
      state.failedAt = daysAgo(20, Date.now());
      await deliver('customer.subscription.updated', subObj({ status: 'active' }));
      expect(userUpdate().params[0]).toBe('pro');
      expect(userUpdate().params[6]).toBe(null);
    });

    it('marked unpaid by Stripe: Free at once', async () => {
      await deliver('customer.subscription.updated', subObj({ status: 'unpaid' }));
      expect(userUpdate().params[0]).toBe('free');
      expect(userUpdate().params[6]).toBe(null);
    });

    it('deleted: Free, and no failure left behind', async () => {
      await deliver('customer.subscription.deleted', subObj({ status: 'canceled' }));
      const q = queries.find((x) => /UPDATE users SET plan = 'free', subscription_status = 'canceled'/.test(x.sql));
      expect(q.sql).toMatch(/payment_failed_at = NULL/);
    });
  });

  describe('the hourly sweep', () => {
    it('moves to Free the past-due accounts whose window has closed, and only those', async () => {
      state.expired = ['user-7', 'user-9'];
      await jobs.endExpiredGrace(NOW);
      const q = queries.find((x) => /WHERE subscription_status = 'past_due'/.test(x.sql));
      expect(q.sql).toMatch(/UPDATE users SET plan = 'free'/);
      expect(q.sql).toMatch(/payment_failed_at IS NOT NULL\s+AND payment_failed_at <= \$1 AND plan <> 'free'/);
      expect(q.params).toEqual([daysAgo(14)]);
      expect(busted).toEqual(['user-7', 'user-9']);
    });

    it('a database error is logged, never thrown into the timer', async () => {
      const brokenAt = queries.length;
      state.expired = null;   // .map on null throws inside the fake query
      await expect(jobs.endExpiredGrace(NOW)).resolves.toBeUndefined();
      expect(queries.length).toBe(brokenAt + 1);
    });
  });

  describe('GET /api/billing/details', () => {
    const details = async () => (await fetch(`${base}/api/billing/details`)).json();

    it('nothing billed behind the account: says so, asks Stripe nothing', async () => {
      state.user = { stripe_customer_id: null, stripe_subscription_id: null };
      expect(await details()).toEqual({ ok: true, billed: false });
      expect(calls).toEqual([]);
    });

    it('a subscriber: Stripe\'s price, next charge, card, receipt email and plan', async () => {
      state.live = subObj({
        items: { data: [{ id: 'si_1', current_period_end: PERIOD_END, price: { id: 'price_pro', unit_amount: 2000, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } }] },
        default_payment_method: { type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2027 } },
      });
      state.customer = { id: 'cus_1', email: 'billing@acme.com' };
      state.preview = { amount_due: 1000, currency: 'usd' };
      const d = await details();
      expect(d).toMatchObject({ ok: true, billed: true, status: 'active', plan: 'pro', email: 'billing@acme.com',
        price: { amount: 2000, interval: 'month' }, nextCharge: { amount: 1000, retry: false }, paymentMethod: { brand: 'visa', last4: '4242' } });
      expect(calls.find((c) => c[0] === 'subscriptions.retrieve')[2]).toEqual({ expand: ['default_payment_method', 'latest_invoice'] });
      expect(calls.find((c) => c[0] === 'invoices.createPreview')[1]).toEqual({ customer: 'cus_1', subscription: 'sub_1' });
    });

    it('no next invoice (cancelled): the rest still comes', async () => {
      state.live = subObj({ cancel_at_period_end: true });
      const d = await details();
      expect(d.ok).toBe(true);
      expect(d.nextCharge).toBe(null);
    });

    it('Stripe cannot find the subscription: not an error page, just nothing new', async () => {
      expect(await details()).toEqual({ ok: false, code: 'stripe_unavailable' });
    });
  });

  describe('POST /api/billing/portal', () => {
    const open = async (body) => (await fetch(`${base}/api/billing/portal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();

    it('flow "card": straight to the card form, back at the card page', async () => {
      expect(await open({ flow: 'card' })).toEqual({ url: 'https://billing.stripe.com/p/session/ps_1' });
      const [s] = calls.filter((c) => c[0] === 'portal').map((c) => c[1]);
      expect(s.flow_data).toEqual({ type: 'payment_method_update', after_completion: { type: 'redirect', redirect: { return_url: 'https://api.example/api/billing/return?status=card' } } });
      expect(s.configuration).toBe('bpc_ours');
    });

    it('no flow, or one it does not know: the portal\'s home page', async () => {
      await open({});
      await open({ flow: 'subscription_cancel' });
      expect(calls.filter((c) => c[0] === 'portal').every((c) => !('flow_data' in c[1]))).toBe(true);
    });

    it('the card page has words of its own', async () => {
      const r = await fetch(`${base}/api/billing/return?status=card`);
      expect(await r.text()).toContain('Card saved');
    });
  });
});

describe('the wiring', () => {
  it('the column exists, and the window is a setting', () => {
    expect(src('migrations.js')).toMatch(/ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_failed_at TIMESTAMPTZ/);
    expect(src('config.js')).toMatch(/pastDueGraceDays: _envNum\('PAST_DUE_GRACE_DAYS', 14\)/);
  });

  it('/api/subscription says a payment failed and when the plan goes', () => {
    const s = src('routes/subscription.js');
    expect(s).toMatch(/billing\.paymentFailed = billing\.hasSubscription && \(billing\.status === 'past_due' \|\| billing\.status === 'unpaid'\);/);
    expect(s).toMatch(/billing\.graceEndsAt = billing\.status === 'past_due' \? graceEndsAt\(rows\[0\]\.payment_failed_at\) : null;/);
  });

  it('the sweep starts with the other jobs and runs every hour', () => {
    const j = src('jobs.js');
    expect(j).toMatch(/const GRACE_SWEEP_MS = 60 \* 60 \* 1000;/);
    expect(j).toMatch(/endExpiredGrace\(\);\s+setInterval\(endExpiredGrace, GRACE_SWEEP_MS\)\.unref\(\);/);
    expect(j).toMatch(/_acquireJobLock\('billing-grace'/);
  });

  it('the details call is never queued, and the portal link is not either', () => {
    const a = src('apiClient.js');
    expect(a).toMatch(/return request\('GET', '\/api\/billing\/details'\);/);
    expect(a).toMatch(/request\('POST', '\/api\/billing\/portal', flow === 'card' \? \{ flow \} : \{\}, \{ noQueue: true \}\)/);
  });
});
