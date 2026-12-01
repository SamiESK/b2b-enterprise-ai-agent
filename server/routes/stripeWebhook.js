'use strict';

// ── Stripe webhook ────────────────────────────────────────────────────────────
// The ONLY thing that flips a user's plan for real. Verified with the raw body +
// STRIPE_WEBHOOK_SECRET, so it must be mounted with express.raw BEFORE the global
// express.json (see index.js). Keeps users.plan in sync with the Stripe
// subscription: active/trialing → the paid plan; anything else → free.

const { stripe, planForPrice } = require('../stripeClient');
const { endsAt } = require('../planChange');
const { planForSubscription, paymentFailedSince } = require('../billingState');
const { pool } = require('../db');
const logger = require('../logger');

// Apply a Stripe subscription object to our user row (plan + mirror fields).
async function applySubscription(subscription) {
  const priceId  = subscription.items && subscription.items.data && subscription.items.data[0]
    ? subscription.items.data[0].price.id : null;
  const planName = planForPrice(priceId);                 // 'byo' | 'pro' | 'max' | null
  const status   = subscription.status;                   // active|trialing|past_due|canceled|...
  const active   = status === 'active' || status === 'trialing';
  const customerId = subscription.customer;
  const userId = subscription.metadata && subscription.metadata.userId;
  // A declined renewal keeps the paid plan while Stripe retries the card, for
  // the grace window from the FIRST failure (billingState.js). The stored start
  // is read first: a later event while still past due must not restart it.
  let storedFailedAt = null;
  try {
    const { rows: prior } = await pool.query(
      `SELECT payment_failed_at FROM users WHERE ${userId ? 'id = $1' : 'stripe_customer_id = $1'}`, [userId || customerId]);
    storedFailedAt = prior[0] ? prior[0].payment_failed_at : null;
  } catch { /* before the column exists: the window starts now */ }
  const failedSince = paymentFailedSince(status, storedFailedAt);
  const effectivePlan = planForSubscription({ status, planName, failedSince });
  // current_period_end/start moved from the subscription to its items in API
  // 2025-03-31.basil (the SDK pins a newer version; the webhook endpoint's
  // version is chosen in the dashboard). Read whichever the payload carries.
  const _item = subscription.items && subscription.items.data && subscription.items.data[0];
  const _periodEndTs   = subscription.current_period_end   || (_item && _item.current_period_end)   || null;
  const _periodStartTs = subscription.current_period_start || (_item && _item.current_period_start) || null;
  const periodEnd   = _periodEndTs   ? new Date(_periodEndTs * 1000)   : null;
  const periodStart = _periodStartTs ? new Date(_periodStartTs * 1000) : null;
  // Cancelled, still paid up: the plan stays until it ends (planChange.endsAt
  // reads cancel_at_period_end or, on flexible billing, cancel_at).
  const _ends = effectivePlan !== 'free' ? endsAt(subscription) : null;

  // Prefer the userId we stamped in metadata; fall back to the customer id.
  // Each way passes exactly the parameters it names: Postgres refuses one it
  // cannot type, so an unused $8 would fail every update by customer.
  const cols = [effectivePlan, customerId, subscription.id, status, periodEnd, _ends, failedSince];
  const { rows } = await pool.query(
    `UPDATE users SET
       plan = $1,
       stripe_customer_id = COALESCE(stripe_customer_id, $2),
       stripe_subscription_id = $3,
       subscription_status = $4,
       current_period_end = $5,
       subscription_cancel_at = $6,
       payment_failed_at = $7
     WHERE ${userId ? 'id = $8' : 'stripe_customer_id = $2'}
     RETURNING id`,
    userId ? [...cols, userId] : cols
  );
  const uid = rows[0] && rows[0].id;
  if (uid) { try { require('../planGate').bustPlan(uid); } catch {} }

  // Record this billing period so credits/cost reset on the SUBSCRIBER's
  // renewal date, not the calendar month (server/planGate.js currentPeriodStart).
  // Only for an ACTIVE/trialing subscription with both boundaries present — a
  // canceled/incomplete one has nothing to anchor a period to, and the account
  // is 'free' anyway (downgradeCustomer separately handles deletion). Keyed on
  // (user_id, period_start): fires on every .updated too, but a renewal is the
  // only event that changes period_start, so a mid-period webhook (e.g. a plan
  // swap that keeps the same period) is a harmless no-op via ON CONFLICT.
  if (uid && active && periodStart && periodEnd) {
    try {
      await pool.query(
        `INSERT INTO billing_periods (user_id, plan, period_start, period_end)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, period_start) DO UPDATE SET plan = EXCLUDED.plan, period_end = EXCLUDED.period_end`,
        [uid, effectivePlan, periodStart, periodEnd]
      );
      try { require('../planGate').bustUsage(uid); } catch {}
    } catch (e) { logger.warn('stripe', `billing_periods upsert failed for user ${uid}: ${e.message}`); }
  }
  logger.info('stripe', `subscription ${subscription.id} → ${effectivePlan} (${status}${failedSince ? `, payment failing since ${failedSince.toISOString()}` : ''}) for user ${uid || userId || customerId}`);
}

// Record a PAID one-off credit-pack Checkout. Credits/usd come from OUR pack
// table, never from Stripe metadata (a client can't inflate a pack); the Stripe
// session id is UNIQUE so a redelivered webhook is a no-op. Only a session that
// Stripe says is paid counts — an async payment method that later fails never
// reaches here as 'paid'.
async function recordTopup(session) {
  const { getTopupPack } = require('../config');
  const userId = session.metadata && session.metadata.userId;
  const pack = getTopupPack(session.metadata && session.metadata.pack);
  if (!userId || !pack) { logger.warn('stripe', `topup session ${session.id} ignored: userId=${userId || '-'} pack=${(session.metadata && session.metadata.pack) || '-'}`); return; }
  if (session.payment_status !== 'paid') { logger.info('stripe', `topup session ${session.id} not paid yet (${session.payment_status}) — waiting`); return; }
  const { rowCount } = await pool.query(
    `INSERT INTO credit_topups (user_id, pack, credits, usd, stripe_session_id, stripe_payment_intent)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (stripe_session_id) DO NOTHING`,
    [userId, pack.key, pack.credits, pack.usd, session.id, typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent && session.payment_intent.id) || null]
  );
  if (rowCount === 0) { logger.info('stripe', `topup session ${session.id} already recorded`); return; }
  try { require('../planGate').bustUsage(userId); } catch {}
  try { require('../analytics').track(userId, 'credits_topped_up', { pack: pack.key, credits: pack.credits, usd: pack.usd }); } catch {}
  logger.info('stripe', `topup ${pack.key}: +${pack.credits} credits ($${pack.usd}) for user ${userId}`);
}

async function downgradeCustomer(customerId) {
  const { rows } = await pool.query(
    `UPDATE users SET plan = 'free', subscription_status = 'canceled', stripe_subscription_id = NULL,
       subscription_cancel_at = NULL, payment_failed_at = NULL
     WHERE stripe_customer_id = $1 RETURNING id`, [customerId]);
  const uid = rows[0] && rows[0].id;
  if (uid) { try { require('../planGate').bustPlan(uid); } catch {} }
  logger.info('stripe', `customer ${customerId} downgraded to free (subscription deleted)`);
}

async function handleStripeWebhook(req, res) {
  if (!stripe) return res.status(503).send('billing not configured');
  const sig = req.headers['stripe-signature'];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, secret);
  } catch (err) {
    logger.warn('stripe', `webhook signature verification failed: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        if (session.mode === 'payment' && session.metadata && session.metadata.kind === 'topup') {
          await recordTopup(session);
        } else if (session.subscription) {
          const sub = await stripe.subscriptions.retrieve(session.subscription);
          // carry the session's metadata (userId/plan) onto the subscription object
          sub.metadata = { ...(sub.metadata || {}), ...(session.metadata || {}) };
          await applySubscription(sub);
          // Conversion analytics — the moment a free user becomes paying.
          try {
            const _uid = (session.metadata && session.metadata.userId) || sub.metadata.userId;
            const _plan = (session.metadata && session.metadata.plan) || sub.metadata.plan || 'pro';
            if (_uid) require('../analytics').track(_uid, 'subscription_activated', { plan: String(_plan), $set: { plan: String(_plan) } });
          } catch {}
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await applySubscription(event.data.object);
        break;
      case 'customer.subscription.deleted':
        await downgradeCustomer(event.data.object.customer);
        // Churn analytics. The Stripe customer id stands in for identity here
        // (no user UUID in this event) — counts are what matter for the trend.
        try {
          const _uid2 = (event.data.object.metadata && event.data.object.metadata.userId) || `stripe:${event.data.object.customer}`;
          require('../analytics').track(_uid2, 'subscription_cancelled', { $set: { plan: 'free' } });
        } catch {}
        break;
      default:
        // ignore other event types
        break;
    }
    res.json({ received: true });
  } catch (e) {
    logger.error('stripe', `webhook handler error (${event.type}): ${e.message}`);
    res.status(500).send('handler error');
  }
}

module.exports = { handleStripeWebhook };
