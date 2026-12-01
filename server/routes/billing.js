'use strict';

// ── Stripe billing routes ─────────────────────────────────────────────────────
// Hosted Checkout + Customer Portal (no card data ever touches our servers).
//   POST /api/billing/change    {plan, now?} → { way, url? | plan? | endsAt? }  (authed)
//   POST /api/billing/checkout  {plan}  → { url }  (authed)  open in browser
//   POST /api/billing/portal  {flow?}   → { url }  (authed)  manage/cancel/invoices; flow 'card' = the card form
//   GET  /api/billing/details           → what Stripe bills: card, price, next charge, email (authed)
//   GET  /api/billing/return            → tiny "return to the app" HTML (public)
// The webhook that actually flips a user's plan lives in stripeWebhook.js and is
// mounted separately (it needs the raw request body for signature verification).

const express = require('express');
const authenticate = require('../middleware/authenticate');
const { pool } = require('../db');
const { upsertUser } = require('../conversationSync');
const { stripe, isConfigured, priceForPlan, planForPrice, priceForPack, baseUrl } = require('../stripeClient');
const { getPlan, getTopupPack, PLAN_KEYS } = require('../config');
const { getUserPlan, bustPlan } = require('../planGate');
const { portalConfigurationId } = require('../billingPortal');
const { planChangeWay, pickLive, cancelFlow, switchFlow } = require('../planChange');
const { errorText } = require('../errorText');
const { billingDetailsFrom } = require('../billingState');
const logger = require('../logger');

const router = express.Router();

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// Get (or lazily create) the Stripe customer for this user.
//
// The stored id is verified against Stripe first: a customer created under the
// TEST key does not exist under the LIVE key (the 2026-09-09 switch left every
// beta user's row pointing at a test-mode customer → "No such customer" on
// every checkout), and a customer deleted in the dashboard is gone too. Either
// way the right move is a fresh customer, not a 500.
async function ensureCustomer(userId, email, name) {
  const { rows } = await pool.query('SELECT stripe_customer_id FROM users WHERE id = $1', [userId]);
  const existing = rows[0] && rows[0].stripe_customer_id;
  if (existing) {
    try {
      const c = await stripe.customers.retrieve(existing);
      if (c && !c.deleted) return existing;
      logger.warn('billing', `stripe customer ${existing} for ${userId} is deleted — creating a fresh one`);
    } catch (e) {
      if (e.code !== 'resource_missing') throw e;
      logger.warn('billing', `stripe customer ${existing} for ${userId} not found in this mode — creating a fresh one`);
    }
  }
  const customer = await stripe.customers.create({
    email: email || undefined,
    name: name || undefined,
    metadata: { userId },
  });
  await pool.query('UPDATE users SET stripe_customer_id = $1 WHERE id = $2', [customer.id, userId]);
  return customer.id;
}

// A hosted Checkout for a new subscription to `plan` at `price`.
async function checkoutUrl(req, userId, plan, price) {
  const customer = await ensureCustomer(userId, req.user.email, req.user.name);
  const base = baseUrl(req);
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    line_items: [{ price, quantity: 1 }],
    client_reference_id: userId,
    // metadata on BOTH the session and the subscription so the webhook can always
    // resolve the user, whichever event arrives.
    metadata: { userId, plan },
    subscription_data: { metadata: { userId, plan } },
    allow_promotion_codes: true,
    success_url: `${base}/api/billing/return?status=success`,
    cancel_url: `${base}/api/billing/return?status=cancel`,
  });
  return session.url;
}

// A Customer Portal session on QuickMind's own configuration (billingPortal.js),
// opened on a flow (cancel, switch) or on the portal's home page.
async function portalUrl(customer, base, flow) {
  const session = await stripe.billingPortal.sessions.create({
    customer,
    configuration: await portalConfigurationId(),
    return_url: `${base}/api/billing/return?status=portal`,
    ...(flow ? { flow_data: flow } : {}),
  });
  return session.url;
}

// The live subscription on a customer, by asking Stripe. A customer Stripe has
// never heard of (a TEST-mode id after the live switch) has none.
async function liveSubscription(customerId) {
  if (!customerId) return null;
  try {
    const { data } = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 20 });
    return pickLive(data);
  } catch (e) {
    if (e.code === 'resource_missing') return null;
    throw e;
  }
}

// ── POST /change — change plan, whichever way that takes (planChange.js) ──────
// Answers { way, url } for a Stripe page to open in the browser, { way, plan }
// for a change already made (only ever down to Free, for a plan nothing is
// billed for, and only with { now: true }: the user agreed to lose it at once),
// or { way, endsAt } when the plan already ends. 409 confirm_now asks the
// client to get that agreement. When Stripe cannot be read nothing changes:
// moving to Free with a subscription still billing is the one outcome worse
// than an error.
// A company's people (ADR 0037) are never billed: their organization's license
// is invoiced outside the app, so nothing here may start a Checkout, open the
// portal or move them to another plan. companyGate sets req.company.
function noCompanyBilling(req, res, next) {
  if (req.company) return res.status(403).json({ error: 'Your organization manages this account. There is nothing to buy or change here.', code: 'enterprise_no_billing' });
  next();
}

router.post('/change', authenticate, noCompanyBilling, async (req, res) => {
  if (!isConfigured()) return res.status(503).json({ error: 'Billing is not configured yet.', code: 'billing_unavailable' });
  const target = String(req.body?.plan || '').toLowerCase();
  if (!PLAN_KEYS.includes(target)) return res.status(400).json({ error: `Unknown plan '${target}'.`, code: 'bad_plan' });
  try {
    const userId = await resolveUserId(req);
    const { rows } = await pool.query('SELECT plan, stripe_customer_id FROM users WHERE id = $1', [userId]);
    const current = (rows[0] && rows[0].plan) || 'free';
    const live = await liveSubscription(rows[0] && rows[0].stripe_customer_id);
    const targetPrice = target === 'free' ? null : priceForPlan(target);
    const step = planChangeWay({ target, current, live, targetPrice, now: req.body?.now === true });
    const name = getPlan(target).name;
    const base = baseUrl(req);

    switch (step.way) {
      case 'unavailable':
        return res.status(400).json({ error: `${name} can’t be bought yet.`, code: 'plan_unavailable' });
      case 'same':
        return res.status(400).json({ error: `You’re already on ${name}.`, code: 'same_plan' });
      case 'confirm_now':
        return res.status(409).json({ error: `Nothing is billed for your ${getPlan(current).name} plan, so moving to Free applies now.`, code: 'confirm_now', plan: current });
      case 'already_ending':
        return res.json({ ok: true, way: step.way, endsAt: step.endsAt.toISOString() });
      case 'free_now': {
        // WHERE plan = the plan just read: a Checkout finishing in between
        // changed it, and that subscription must not be paid for on Free.
        // (An account pinned by PLAN_OVERRIDES is pinned again at the next boot.)
        const { rowCount } = await pool.query(
          `UPDATE users SET plan = 'free', stripe_subscription_id = NULL, subscription_status = NULL,
             current_period_end = NULL, subscription_cancel_at = NULL, payment_failed_at = NULL
           WHERE id = $1 AND plan = $2`, [userId, current]);
        if (!rowCount) return res.status(409).json({ error: 'Your plan just changed. Reopen Subscription and try again.', code: 'plan_moved' });
        bustPlan(userId);
        logger.info('billing', `${userId}: ${current} → free (nothing billed behind it)`);
        try { require('../analytics').track(userId, 'plan_downgraded', { from: current, to: 'free', billed: false, $set: { plan: 'free' } }); } catch { /* analytics never blocks billing */ }
        return res.json({ ok: true, way: step.way, plan: 'free' });
      }
      case 'checkout':
        return res.json({ ok: true, way: step.way, url: await checkoutUrl(req, userId, target, targetPrice) });
      case 'cancel':
        return res.json({ ok: true, way: step.way, url: await portalUrl(live.customer, base, cancelFlow(live.id, base)) });
      case 'switch':
        return res.json({ ok: true, way: step.way, url: await portalUrl(live.customer, base, switchFlow(live.id, step.itemId, targetPrice, base)) });
      default:   // 'portal'
        return res.json({ ok: true, way: 'portal', url: await portalUrl(live.customer, base, null) });
    }
  } catch (err) {
    const stripeDown = !!(err && typeof err.type === 'string' && err.type.startsWith('Stripe'));
    logger.error('billing', `change to ${target} failed: ${errorText(err)}`);
    res.status(stripeDown ? 502 : 500).json({ error: 'Billing couldn’t be reached, so nothing changed. Try again in a moment.', code: 'billing_unreachable' });
  }
});

// ── POST /checkout — start a subscription for byo|pro|max ──────────────────────
// Desktop builds before /change still call this (and /portal) themselves.
router.post('/checkout', authenticate, noCompanyBilling, async (req, res) => {
  if (!isConfigured()) return res.status(503).json({ error: 'Billing is not configured yet.' });
  try {
    const plan = String(req.body?.plan || '').toLowerCase();
    const price = priceForPlan(plan);
    if (!price) return res.status(400).json({ error: `No Stripe price configured for plan '${plan}'.` });

    const userId = await resolveUserId(req);
    res.json({ url: await checkoutUrl(req, userId, plan, price) });
  } catch (err) {
    logger.error('billing', `checkout failed: ${err.message}`);
    res.status(500).json({ error: 'Could not start checkout.' });
  }
});

// ── POST /topup — buy a credit pack (one-off) ─────────────────────────────────
// Paid plans only: Free has no premium models to spend credits on (it upgrades
// instead). mode 'payment' → the webhook sees a session with no subscription
// and metadata.kind === 'topup', and records the purchase.
router.post('/topup', authenticate, noCompanyBilling, async (req, res) => {
  if (!isConfigured()) return res.status(503).json({ error: 'Billing is not configured yet.' });
  try {
    const packKey = String(req.body?.pack || '').toLowerCase();
    const pack = getTopupPack(packKey);
    const price = pack && priceForPack(pack.key);
    if (!pack || !price) return res.status(400).json({ error: `No credit pack '${packKey}' is available.` });

    const userId = await resolveUserId(req);
    const plan = getPlan(await getUserPlan(userId));
    if (!plan.premiumModels) return res.status(403).json({ error: 'Credit packs need a Pro or Max plan.', code: 'plan_required' });
    const customer = await ensureCustomer(userId, req.user.email, req.user.name);
    const base = baseUrl(req);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer,
      line_items: [{ price, quantity: 1 }],
      client_reference_id: userId,
      metadata: { userId, kind: 'topup', pack: pack.key },
      payment_intent_data: { metadata: { userId, kind: 'topup', pack: pack.key } },
      allow_promotion_codes: true,
      success_url: `${base}/api/billing/return?status=topup`,
      cancel_url: `${base}/api/billing/return?status=cancel`,
    });
    res.json({ url: session.url });
  } catch (err) {
    logger.error('billing', `topup checkout failed: ${err.message}`);
    res.status(500).json({ error: 'Could not start checkout.' });
  }
});

// ── GET /details — the Billing page's facts, from Stripe ──────────────────────
// What the customer is actually charged, when, on which card, and where the
// receipts go: Stripe's answers, not the plan table's. A coupon makes the next
// charge differ from the list price, and an email changed on Stripe's page is
// where receipts go now. Asked only when the Billing page opens; anything Stripe
// cannot answer is null, and the page keeps what it already knows.
router.get('/details', authenticate, noCompanyBilling, async (req, res) => {
  if (!isConfigured()) return res.json({ ok: false, code: 'billing_unavailable' });
  try {
    const userId = await resolveUserId(req);
    const { rows } = await pool.query('SELECT stripe_customer_id, stripe_subscription_id FROM users WHERE id = $1', [userId]);
    const r = rows[0] || {};
    if (!r.stripe_customer_id || !r.stripe_subscription_id) return res.json({ ok: true, billed: false });
    const [subscription, customer, preview] = await Promise.allSettled([
      stripe.subscriptions.retrieve(r.stripe_subscription_id, { expand: ['default_payment_method', 'latest_invoice'] }),
      stripe.customers.retrieve(r.stripe_customer_id, { expand: ['invoice_settings.default_payment_method'] }),
      // Fails for a subscription that ends at the period's close: no next invoice.
      stripe.invoices.createPreview({ customer: r.stripe_customer_id, subscription: r.stripe_subscription_id }),
    ]);
    const got = (p) => (p.status === 'fulfilled' ? p.value : null);
    if (!got(subscription)) {
      logger.warn('billing', `details: subscription unreadable: ${errorText(subscription.reason)}`);
      return res.json({ ok: false, code: 'stripe_unavailable' });
    }
    res.json({ ok: true, billed: true, ...billingDetailsFrom({ subscription: got(subscription), customer: got(customer), preview: got(preview), planOf: planForPrice }) });
  } catch (err) {
    logger.warn('billing', `details failed: ${errorText(err)}`);
    res.json({ ok: false, code: 'stripe_unavailable' });
  }
});

// ── POST /portal — open the Stripe Customer Portal ────────────────────────────
// { flow: 'card' } opens it on the card form: a declined renewal's one step.
router.post('/portal', authenticate, noCompanyBilling, async (req, res) => {
  if (!isConfigured()) return res.status(503).json({ error: 'Billing is not configured yet.' });
  try {
    const userId = await resolveUserId(req);
    const customer = await ensureCustomer(userId, req.user.email, req.user.name);
    const base = baseUrl(req);
    // Our configuration, so cancel and switch are on offer; Stripe's default
    // rather than no billing page at all if ours can't be had right now.
    let configuration;
    try { configuration = await portalConfigurationId(); }
    catch (e) { logger.warn('billing', `portal configuration unavailable, using Stripe's default: ${errorText(e)}`); }
    const card = req.body?.flow === 'card';
    const session = await stripe.billingPortal.sessions.create({
      customer,
      ...(configuration ? { configuration } : {}),
      return_url: `${base}/api/billing/return?status=portal`,
      ...(card ? { flow_data: {
        type: 'payment_method_update',
        after_completion: { type: 'redirect', redirect: { return_url: `${base}/api/billing/return?status=card` } },
      } } : {}),
    });
    res.json({ url: session.url });
  } catch (err) {
    logger.error('billing', `portal failed: ${err.message}`);
    res.status(500).json({ error: 'Could not open the billing portal.' });
  }
});

// ── GET /return — where Stripe redirects the browser afterwards (public) ──────
// One page per way back. 'portal' is the portal's own back link, taken with or
// without a change made, so it promises nothing.
const RETURN_PAGES = {
  success:  ['All set!', 'Your plan is updating now. Close this tab and return to QuickMind — it’ll refresh in a moment.'],
  cancel:   ['Checkout cancelled', 'No changes were made. You can close this tab and head back to QuickMind.'],
  topup:    ['Credits added!', 'Your credits are on their way. Close this tab and return to QuickMind — the balance updates in a moment.'],
  ends:     ['Cancellation confirmed', 'You keep your plan until the end of this billing period, then move to Free. Close this tab and return to QuickMind.'],
  switched: ['Plan changed', 'Close this tab and return to QuickMind — your new plan shows in a moment.'],
  card:     ['Card saved', 'Close this tab and return to QuickMind. Your plan carries on once the payment goes through.'],
  portal:   ['Back to QuickMind', 'You can close this tab. Any change you made shows in QuickMind in a moment.'],
};
router.get('/return', (req, res) => {
  const status = String(req.query.status || '');
  const [heading, sub] = RETURN_PAGES[status] || RETURN_PAGES.success;
  res.set('Content-Type', 'text/html').send(`<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>QuickMind</title></head>
    <body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0b0d;color:#fff;font-family:system-ui,-apple-system,Segoe UI,sans-serif;">
      <div style="text-align:center;max-width:420px;padding:32px;">
        <div style="font-size:22px;font-weight:800;margin-bottom:10px;">${heading}</div>
        <div style="font-size:14px;line-height:1.6;color:rgba(255,255,255,0.6);">${sub}</div>
      </div>
    </body></html>`);
});

module.exports = router;
