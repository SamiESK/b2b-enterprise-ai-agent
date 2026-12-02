'use strict';


const { stripe, planForPrice } = require('../stripeClient');
const { endsAt } = require('../planChange');
const { planForSubscription, paymentFailedSince } = require('../billingState');
const { pool } = require('../db');
const logger = require('../logger');

async function applySubscription(subscription) {
  const priceId  = subscription.items && subscription.items.data && subscription.items.data[0]
    ? subscription.items.data[0].price.id : null;
  const planName = planForPrice(priceId);
  const status   = subscription.status;
  const active   = status === 'active' || status === 'trialing';
  const customerId = subscription.customer;
  const userId = subscription.metadata && subscription.metadata.userId;
  let storedFailedAt = null;
  try {
    const { rows: prior } = await pool.query(
      `SELECT payment_failed_at FROM users WHERE ${userId ? 'id = $1' : 'stripe_customer_id = $1'}`, [userId || customerId]);
    storedFailedAt = prior[0] ? prior[0].payment_failed_at : null;
  } catch { }
  const failedSince = paymentFailedSince(status, storedFailedAt);
  const effectivePlan = planForSubscription({ status, planName, failedSince });
  const _item = subscription.items && subscription.items.data && subscription.items.data[0];
  const _periodEndTs   = subscription.current_period_end   || (_item && _item.current_period_end)   || null;
  const _periodStartTs = subscription.current_period_start || (_item && _item.current_period_start) || null;
  const periodEnd   = _periodEndTs   ? new Date(_periodEndTs * 1000)   : null;
  const periodStart = _periodStartTs ? new Date(_periodStartTs * 1000) : null;
  const _ends = effectivePlan !== 'free' ? endsAt(subscription) : null;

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
          sub.metadata = { ...(sub.metadata || {}), ...(session.metadata || {}) };
          await applySubscription(sub);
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
        try {
          const _uid2 = (event.data.object.metadata && event.data.object.metadata.userId) || `stripe:${event.data.object.customer}`;
          require('../analytics').track(_uid2, 'subscription_cancelled', { $set: { plan: 'free' } });
        } catch {}
        break;
      default:
        break;
    }
    res.json({ received: true });
  } catch (e) {
    logger.error('stripe', `webhook handler error (${event.type}): ${e.message}`);
    res.status(500).send('handler error');
  }
}

module.exports = { handleStripeWebhook };
