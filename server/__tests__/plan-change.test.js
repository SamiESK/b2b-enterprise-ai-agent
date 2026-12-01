import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

// 2026-10-22: "Downgrade" from Pro or Max, to Free or to Bring Your Own, opened
// a Stripe billing page with nothing on it: no plan, no cancel, no switch.
// Every account the measurement phase put on Pro has no subscription behind
// it, and for those who do, the portal was opened on its home page with a
// configuration that listed no plans. Now the server picks the way.

const require = createRequire(import.meta.url);
const { planChangeWay, pickLive, endsAt, cancelFlow, switchFlow } = require('../planChange');
const { portalParams, productsFor } = require('../billingPortal');

const PERIOD_END = 1795392000;   // 2026-11-22T00:00:00Z
const sub = (over = {}) => ({
  id: 'sub_1', customer: 'cus_1', status: 'active', cancel_at_period_end: false, cancel_at: null,
  items: { data: [{ id: 'si_1', price: { id: 'price_pro' }, current_period_end: PERIOD_END }] },
  ...over,
});

describe('planChangeWay: every way a plan card can go', () => {
  const way = (a) => planChangeWay({ current: 'pro', live: null, targetPrice: null, now: false, ...a });

  it('nothing billed behind the plan: a paid plan is a new Checkout, Free waits for the user to agree', () => {
    expect(way({ target: 'byo', targetPrice: 'price_byo' })).toEqual({ way: 'checkout' });
    expect(way({ target: 'max', targetPrice: 'price_max' })).toEqual({ way: 'checkout' });
    expect(way({ target: 'free' })).toEqual({ way: 'confirm_now' });
    expect(way({ target: 'free', now: true })).toEqual({ way: 'free_now' });
    expect(way({ target: 'pro', targetPrice: 'price_pro' })).toEqual({ way: 'same' });
    expect(way({ target: 'free', current: 'free', now: true })).toEqual({ way: 'same' });
  });

  it('a paid plan with no Stripe price cannot be bought, subscription or not', () => {
    expect(way({ target: 'byo' })).toEqual({ way: 'unavailable' });
    expect(way({ target: 'byo', live: sub() })).toEqual({ way: 'unavailable' });
  });

  it('a live subscription: Free is Stripe’s cancel page, another plan its switch page, its own plan the portal', () => {
    expect(way({ target: 'free', live: sub() })).toEqual({ way: 'cancel' });
    expect(way({ target: 'byo', targetPrice: 'price_byo', live: sub() })).toEqual({ way: 'switch', itemId: 'si_1' });
    expect(way({ target: 'max', targetPrice: 'price_max', live: sub() })).toEqual({ way: 'switch', itemId: 'si_1' });
    expect(way({ target: 'pro', targetPrice: 'price_pro', live: sub() })).toEqual({ way: 'portal' });
  });

  it('never gives Free at once while a subscription bills, even when asked to', () => {
    expect(way({ target: 'free', live: sub(), now: true })).toEqual({ way: 'cancel' });
    expect(way({ target: 'free', current: 'free', live: sub({ status: 'past_due' }), now: true })).toEqual({ way: 'cancel' });
  });

  it('already ending: Free says when; another plan goes to the portal to renew first', () => {
    const ending = sub({ cancel_at_period_end: true });
    expect(way({ target: 'free', live: ending })).toEqual({ way: 'already_ending', endsAt: new Date(PERIOD_END * 1000) });
    expect(way({ target: 'byo', targetPrice: 'price_byo', live: ending })).toEqual({ way: 'portal' });
  });

  it('a subscription not paid up, or with more than one item, is sorted out in the portal', () => {
    expect(way({ target: 'max', targetPrice: 'price_max', live: sub({ status: 'past_due' }) })).toEqual({ way: 'portal' });
    const two = sub({ items: { data: [{ id: 'si_1', price: { id: 'price_pro' } }, { id: 'si_2', price: { id: 'price_x' } }] } });
    expect(way({ target: 'max', targetPrice: 'price_max', live: two })).toEqual({ way: 'portal' });
  });
});

describe('the subscription acted on, and when it ends', () => {
  it('billed first, then the newest live one; ended and never-paid ones are not live', () => {
    const a = sub({ id: 'a', status: 'past_due' }), b = sub({ id: 'b', status: 'active' });
    expect(pickLive([a, b]).id).toBe('b');
    expect(pickLive([sub({ id: 'c', status: 'canceled' }), sub({ id: 'd', status: 'incomplete' }), sub({ id: 'e', status: 'incomplete_expired' })])).toBe(null);
    expect(pickLive([sub({ id: 'f', status: 'unpaid' })]).id).toBe('f');
    expect(pickLive([])).toBe(null);
    expect(pickLive(undefined)).toBe(null);
  });

  it('classic billing ends at the period end; flexible billing at cancel_at; otherwise never', () => {
    expect(endsAt(sub({ cancel_at_period_end: true }))).toEqual(new Date(PERIOD_END * 1000));
    expect(endsAt(sub({ cancel_at_period_end: true, current_period_end: PERIOD_END + 60 }))).toEqual(new Date((PERIOD_END + 60) * 1000));
    expect(endsAt(sub({ cancel_at: PERIOD_END - 3600 }))).toEqual(new Date((PERIOD_END - 3600) * 1000));
    expect(endsAt(sub())).toBe(null);
    expect(endsAt(null)).toBe(null);
  });

  it('the cancel and switch pages come back to their own return pages', () => {
    expect(cancelFlow('sub_1', 'https://api.example')).toEqual({
      type: 'subscription_cancel',
      subscription_cancel: { subscription: 'sub_1' },
      after_completion: { type: 'redirect', redirect: { return_url: 'https://api.example/api/billing/return?status=ends' } },
    });
    expect(switchFlow('sub_1', 'si_1', 'price_byo', 'https://api.example')).toEqual({
      type: 'subscription_update_confirm',
      subscription_update_confirm: { subscription: 'sub_1', items: [{ id: 'si_1', price: 'price_byo', quantity: 1 }] },
      after_completion: { type: 'redirect', redirect: { return_url: 'https://api.example/api/billing/return?status=switched' } },
    });
  });
});

describe('the portal configuration, as code', () => {
  it('lists every plan price under its product (Stripe’s switch page refuses a price it does not list)', () => {
    expect(productsFor([{ id: 'price_byo', product: 'prod_a' }, { id: 'price_pro', product: 'prod_b' }, { id: 'price_max', product: 'prod_b' }]))
      .toEqual([{ product: 'prod_a', prices: ['price_byo'] }, { product: 'prod_b', prices: ['price_pro', 'price_max'] }]);
  });

  it('cancels at the period end; switches at once, invoiced, never scheduled', () => {
    const products = [{ product: 'prod_a', prices: ['price_byo', 'price_pro', 'price_max'] }];
    const { features, business_profile } = portalParams(products);
    expect(features.subscription_cancel).toMatchObject({ enabled: true, mode: 'at_period_end', proration_behavior: 'none' });
    expect(features.subscription_update).toEqual({ enabled: true, default_allowed_updates: ['price'], products, proration_behavior: 'always_invoice' });
    expect(features.subscription_update).not.toHaveProperty('schedule_at_period_end');
    expect(features.invoice_history.enabled).toBe(true);
    expect(features.payment_method_update.enabled).toBe(true);
    expect(business_profile).toEqual({
      privacy_policy_url: 'https://tryquickmind.com/privacy-policy',
      terms_of_service_url: 'https://tryquickmind.com/terms-of-service',
    });
  });

  it('switching is off when no plan has a price (Stripe refuses it on and empty)', () => {
    expect(portalParams([]).features.subscription_update).toEqual({ enabled: false });
  });
});

// ── The route and the webhook, against a fake Stripe and database ────────────
describe('with Stripe and the database faked', () => {
  const paths = {
    db: require.resolve('../db'),
    logger: require.resolve('../logger'),
    stripeClient: require.resolve('../stripeClient'),
    planGate: require.resolve('../planGate'),
    sync: require.resolve('../conversationSync'),
    auth: require.resolve('../middleware/authenticate'),
    analytics: require.resolve('../analytics'),
    portal: require.resolve('../billingPortal'),
    billing: require.resolve('../routes/billing'),
    webhook: require.resolve('../routes/stripeWebhook'),
  };
  const saved = {};
  const calls = [], queries = [], busted = [];
  let state, server, base, portal, handleStripeWebhook;

  const PRICES = { byo: 'price_byo', pro: 'price_pro', max: 'price_max' };
  const stripe = {
    subscriptions: {
      list: async (p) => { calls.push(['subscriptions.list', p]); if (state.listError) throw state.listError; return { data: state.subs }; },
      retrieve: async (id) => state.subs.find((s) => s.id === id),
    },
    customers: {
      retrieve: async (id) => ({ id }),
      create: async (p) => { calls.push(['customers.create', p]); return { id: 'cus_new' }; },
    },
    checkout: { sessions: { create: async (p) => { calls.push(['checkout', p]); return { url: 'https://checkout.stripe.com/c/pay/cs_1' }; } } },
    billingPortal: {
      configurations: {
        list: async (p) => { calls.push(['configurations.list', p]); return { data: state.configs }; },
        create: async (p) => { calls.push(['configurations.create', p]); return { id: 'bpc_made' }; },
        update: async (id, p) => { calls.push(['configurations.update', id, p]); return { id }; },
      },
      sessions: { create: async (p) => { calls.push(['portal', p]); return { url: 'https://billing.stripe.com/p/session/ps_1' }; } },
    },
    prices: { retrieve: async (id) => ({ id, product: { price_byo: 'prod_byo', price_pro: 'prod_pro', price_max: 'prod_max' }[id] }) },
    webhooks: { constructEvent: (body) => JSON.parse(String(body)) },
  };
  const query = async (sql, params) => {
    queries.push({ sql, params });
    if (/^SELECT plan, stripe_customer_id FROM users/.test(sql)) return { rows: [state.user] };
    if (/^SELECT stripe_customer_id FROM users/.test(sql)) return { rows: [state.user] };
    if (/UPDATE users SET plan = 'free', stripe_subscription_id = NULL/.test(sql)) return { rowCount: state.freeRows, rows: [] };
    if (/UPDATE users SET/.test(sql)) return { rowCount: 1, rows: [{ id: 'user-1' }] };
    return { rowCount: 0, rows: [] };
  };
  const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

  beforeAll(async () => {
    fake(paths.db, { pool: { query } });
    fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
    fake(paths.stripeClient, {
      stripe, isConfigured: () => true, PRICE_IDS: PRICES,
      priceForPlan: (p) => PRICES[p] || null, priceForPack: () => null,
      planForPrice: (id) => Object.keys(PRICES).find((k) => PRICES[k] === id) || null,
      baseUrl: () => 'https://api.example',
    });
    fake(paths.planGate, { getUserPlan: async () => state.user.plan, bustPlan: (id) => busted.push(id), bustUsage() {} });
    fake(paths.sync, { upsertUser: async () => 'user-1' });
    fake(paths.auth, (req, _res, next) => { req.user = { sub: 'auth-1', email: 'sami@example.com', name: 'Sami' }; next(); });
    fake(paths.analytics, { track() {} });
    for (const p of [paths.portal, paths.billing, paths.webhook]) { saved[p] = require.cache[p]; delete require.cache[p]; }
    portal = require('../billingPortal');
    ({ handleStripeWebhook } = require('../routes/stripeWebhook'));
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
    state = { user: { plan: 'pro', stripe_customer_id: null }, subs: [], listError: null, configs: [], freeRows: 1 };
    calls.length = 0; queries.length = 0; busted.length = 0;
    portal._resetForTests();
  });

  const change = async (body) => {
    const r = await fetch(`${base}/api/billing/change`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const wrote = () => queries.filter((q) => /^\s*UPDATE/.test(q.sql));
  const opened = (kind) => calls.filter((c) => c[0] === kind).map((c) => c[1]);

  describe('POST /api/billing/change', () => {
    it('a Pro nobody pays for, to Free: asks first, writes nothing; agreed, it is Free at once', async () => {
      const ask = await change({ plan: 'free' });
      expect(ask.status).toBe(409);
      expect(ask.body).toMatchObject({ code: 'confirm_now', plan: 'pro' });
      expect(wrote()).toHaveLength(0);
      expect(opened('portal')).toHaveLength(0);

      const done = await change({ plan: 'free', now: true });
      expect(done.status).toBe(200);
      expect(done.body).toEqual({ ok: true, way: 'free_now', plan: 'free' });
      expect(wrote()).toHaveLength(1);
      expect(wrote()[0].sql).toMatch(/WHERE id = \$1 AND plan = \$2/);
      expect(wrote()[0].sql).toMatch(/subscription_cancel_at = NULL/);
      expect(wrote()[0].params).toEqual(['user-1', 'pro']);
      expect(busted).toEqual(['user-1']);
    });

    it('…and if the plan changed in between (a Checkout finished), it says so and changes nothing', async () => {
      state.freeRows = 0;
      const r = await change({ plan: 'free', now: true });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('plan_moved');
      expect(busted).toEqual([]);
    });

    it('a Pro nobody pays for, to Bring Your Own: a Checkout for the $10 price, nothing else', async () => {
      const r = await change({ plan: 'byo' });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, way: 'checkout', url: 'https://checkout.stripe.com/c/pay/cs_1' });
      const [co] = opened('checkout');
      expect(co).toMatchObject({ mode: 'subscription', line_items: [{ price: 'price_byo', quantity: 1 }], metadata: { userId: 'user-1', plan: 'byo' } });
      expect(opened('portal')).toHaveLength(0);
      expect(wrote().filter((q) => /SET plan/.test(q.sql))).toHaveLength(0);
    });

    it('a subscriber to Free: Stripe’s cancel page, on QuickMind’s configuration; nothing written here', async () => {
      state.user = { plan: 'pro', stripe_customer_id: 'cus_1' };
      state.subs = [sub()];
      const r = await change({ plan: 'free', now: true });
      expect(r.body).toEqual({ ok: true, way: 'cancel', url: 'https://billing.stripe.com/p/session/ps_1' });
      const [s] = opened('portal');
      expect(s.customer).toBe('cus_1');
      expect(s.configuration).toBe('bpc_made');
      expect(s.flow_data).toEqual(cancelFlow('sub_1', 'https://api.example'));
      expect(s.return_url).toBe('https://api.example/api/billing/return?status=portal');
      expect(wrote()).toHaveLength(0);
    });

    it('a subscriber to Bring Your Own: Stripe’s switch page for that one item and price', async () => {
      state.user = { plan: 'max', stripe_customer_id: 'cus_1' };
      state.subs = [sub({ items: { data: [{ id: 'si_9', price: { id: 'price_max' } }] } })];
      const r = await change({ plan: 'byo' });
      expect(r.body.way).toBe('switch');
      expect(opened('portal')[0].flow_data).toEqual(switchFlow('sub_1', 'si_9', 'price_byo', 'https://api.example'));
      expect(opened('checkout')).toHaveLength(0);   // never a second subscription
    });

    it('already cancelled: says when it ends, opens nothing', async () => {
      state.user = { plan: 'pro', stripe_customer_id: 'cus_1' };
      state.subs = [sub({ cancel_at: PERIOD_END })];
      const r = await change({ plan: 'free' });
      expect(r.body).toEqual({ ok: true, way: 'already_ending', endsAt: new Date(PERIOD_END * 1000).toISOString() });
      expect(opened('portal')).toHaveLength(0);
    });

    it('fails closed: Stripe unreachable means nothing changes, not Free with a subscription still billing', async () => {
      state.user = { plan: 'pro', stripe_customer_id: 'cus_1' };
      state.listError = Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' });
      const r = await change({ plan: 'free', now: true });
      expect(r.status).toBe(502);
      expect(r.body.code).toBe('billing_unreachable');
      expect(wrote()).toHaveLength(0);
      expect(busted).toEqual([]);
    });

    it('a test-mode customer Stripe no longer knows has no subscription: Free still asks first', async () => {
      state.user = { plan: 'pro', stripe_customer_id: 'cus_test_old' };
      state.listError = Object.assign(new Error("No such customer: 'cus_test_old'"), { type: 'StripeInvalidRequestError', code: 'resource_missing' });
      const r = await change({ plan: 'free' });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('confirm_now');
    });

    it('refuses an unknown plan and a plan with no price, before touching Stripe', async () => {
      expect((await change({ plan: 'gold' })).body.code).toBe('bad_plan');
      const saved = PRICES.byo; delete PRICES.byo;
      try {
        const r = await change({ plan: 'byo' });
        expect(r.status).toBe(400);
        expect(r.body).toMatchObject({ code: 'plan_unavailable', error: 'Bring Your Own can’t be bought yet.' });
      } finally { PRICES.byo = saved; }
      expect(opened('checkout')).toHaveLength(0);
    });
  });

  describe('the configuration, found or made once', () => {
    it('ours is found by its mark and brought up to date, never made twice', async () => {
      state.configs = [{ id: 'bpc_default', metadata: {} }, { id: 'bpc_ours', metadata: { quickmind: 'plans' } }];
      expect(await portal.portalConfigurationId()).toBe('bpc_ours');
      expect(await portal.portalConfigurationId()).toBe('bpc_ours');
      expect(calls.filter((c) => c[0] === 'configurations.list')).toHaveLength(1);   // once per process
      const [, id, params] = calls.find((c) => c[0] === 'configurations.update');
      expect(id).toBe('bpc_ours');
      expect(params.features.subscription_update.products).toEqual([
        { product: 'prod_byo', prices: ['price_byo'] }, { product: 'prod_pro', prices: ['price_pro'] }, { product: 'prod_max', prices: ['price_max'] },
      ]);
      expect(calls.filter((c) => c[0] === 'configurations.create')).toHaveLength(0);
    });

    it('made with the mark the first time', async () => {
      expect(await portal.portalConfigurationId()).toBe('bpc_made');
      expect(calls.find((c) => c[0] === 'configurations.create')[1].metadata).toEqual({ quickmind: 'plans' });
    });
  });

  describe('the webhook keeps the end date', () => {
    const deliver = async (type, object) => {
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, send() { return this; }, json() { return this; } };
      await handleStripeWebhook({ headers: {}, body: Buffer.from(JSON.stringify({ type, data: { object } })) }, res);
      return res.statusCode;
    };
    const userUpdate = () => queries.find((q) => /^\s*UPDATE users SET\s+plan = \$1/.test(q.sql));

    it('cancelled, still paid: the plan stays and the day it ends is kept', async () => {
      expect(await deliver('customer.subscription.updated', sub({ cancel_at_period_end: true, metadata: { userId: 'user-1' } }))).toBe(200);
      const q = userUpdate();
      expect(q.sql).toMatch(/subscription_cancel_at = \$6/);
      expect(q.sql).toMatch(/payment_failed_at = \$7/);
      expect(q.sql).toMatch(/WHERE id = \$8/);
      expect(q.params).toEqual(['pro', 'cus_1', 'sub_1', 'active', new Date(PERIOD_END * 1000), new Date(PERIOD_END * 1000), null, 'user-1']);
    });

    it('flexible billing’s cancel_at counts too; renewing clears it', async () => {
      await deliver('customer.subscription.updated', sub({ cancel_at: PERIOD_END - 60, metadata: { userId: 'user-1' } }));
      expect(userUpdate().params[5]).toEqual(new Date((PERIOD_END - 60) * 1000));
      queries.length = 0;
      await deliver('customer.subscription.updated', sub({ metadata: { userId: 'user-1' } }));
      expect(userUpdate().params[5]).toBe(null);
    });

    it('a switch to Bring Your Own applies at once, as Stripe reports it', async () => {
      await deliver('customer.subscription.updated', sub({ items: { data: [{ id: 'si_1', price: { id: 'price_byo' }, current_period_end: PERIOD_END }] }, metadata: { userId: 'user-1' } }));
      expect(userUpdate().params[0]).toBe('byo');
    });

    it('found by customer when the subscription carries no user: exactly the parameters that query names', async () => {
      expect(await deliver('customer.subscription.updated', sub({ metadata: {} }))).toBe(200);
      const q = userUpdate();
      expect(q.sql).toMatch(/WHERE stripe_customer_id = \$2/);
      expect(q.params).toHaveLength(7);
    });

    it('ended: Free, and no end date left behind', async () => {
      await deliver('customer.subscription.deleted', sub({ status: 'canceled' }));
      const q = queries.find((x) => /UPDATE users SET plan = 'free', subscription_status = 'canceled'/.test(x.sql));
      expect(q.sql).toMatch(/subscription_cancel_at = NULL/);
    });
  });
});
