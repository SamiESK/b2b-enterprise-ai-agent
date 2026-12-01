'use strict';

/**
 * billingState.js — what a Stripe subscription means for the account, and the
 * facts the Billing page shows. Pure: the webhook, the grace sweep (jobs.js),
 * GET /api/subscription and GET /api/billing/details take their answers here.
 *
 * A FAILED RENEWAL IS NOT THE END OF A SUBSCRIPTION. Stripe retries a declined
 * card for days (Smart Retries), and the account used to drop to Free at the
 * first failed attempt: declined on the 1st, Free on the 1st, charged on the
 * 3rd for a month it had already lost. Now `past_due` keeps the paid plan for
 * BILLING.pastDueGraceDays from the first failure, then Free, whatever Stripe's
 * own end-of-retries setting is: it cancels (→ deleted → Free), marks unpaid
 * (→ Free here), or leaves the subscription past due (→ the sweep). Paying, in
 * the window or after it, brings the plan back with the next webhook.
 */

const { BILLING } = require('./config');

const DAY_MS = 24 * 60 * 60 * 1000;

/** The plan a subscription in `status` gives, for the plan its price buys. */
function planForSubscription({ status, planName, failedSince = null, now = Date.now(), graceDays = BILLING.pastDueGraceDays } = {}) {
  if (!planName) return 'free';
  if (status === 'active' || status === 'trialing') return planName;
  if (status === 'past_due') {
    const since = failedSince ? new Date(failedSince).getTime() : now;
    return now < since + graceDays * DAY_MS ? planName : 'free';
  }
  return 'free';   // unpaid, incomplete, incomplete_expired, canceled, paused
}

/**
 * When the current run of failed payments began: the stored time while the
 * subscription stays past due (a later event must not restart the window), now
 * when it has just become past due, and null once it is anything else.
 */
function paymentFailedSince(status, stored, now = Date.now()) {
  if (status !== 'past_due') return null;
  return stored ? new Date(stored) : new Date(now);
}

/** The moment a failed payment's grace ends, or null. */
function graceEndsAt(failedSince, graceDays = BILLING.pastDueGraceDays) {
  if (!failedSince) return null;
  return new Date(new Date(failedSince).getTime() + graceDays * DAY_MS);
}

const _iso = (unix) => (unix ? new Date(unix * 1000).toISOString() : null);
const _obj = (v) => (v && typeof v === 'object' ? v : null);

/** A payment method, as the page names it: "Visa •••• 4242", or its kind. */
function _paymentMethod(pm) {
  pm = _obj(pm);
  if (!pm || !pm.type) return null;
  if (pm.type === 'card' && pm.card) {
    return { kind: 'card', brand: pm.card.brand || null, last4: pm.card.last4 || null,
      expMonth: pm.card.exp_month || null, expYear: pm.card.exp_year || null };
  }
  return { kind: pm.type, brand: null, last4: null, expMonth: null, expYear: null };
}

/**
 * The Billing page's live facts, from Stripe's own objects (any may be null):
 *   subscription — expanded with default_payment_method and latest_invoice
 *   customer     — expanded with invoice_settings.default_payment_method
 *   preview      — the next invoice (invoices.createPreview), coupons applied
 *   planOf       — price id → the plan it buys (stripeClient.planForPrice)
 * The amounts are what Stripe will charge, not the plan table's list price.
 * `plan` names what a subscription buys even once a failed payment has moved
 * the account to Free, so the page can say what paying brings back.
 */
function billingDetailsFrom({ subscription, customer = null, preview = null, planOf = () => null }) {
  const s = subscription;
  const item = s && s.items && s.items.data && s.items.data[0];
  const price = item && item.price;
  const periodEnd = (s && s.current_period_end) || (item && item.current_period_end) || null;
  const ending = !!(s && (s.cancel_at_period_end || s.cancel_at));
  const inv = _obj(s && s.latest_invoice);
  const failing = !!s && (s.status === 'past_due' || s.status === 'unpaid');

  let nextCharge = null;
  if (failing && inv && inv.amount_remaining > 0) {
    // The declined invoice is still open: its retry is the next charge.
    nextCharge = { amount: inv.amount_remaining, currency: inv.currency || null, at: _iso(inv.next_payment_attempt), retry: true };
  } else if (!ending && preview && Number.isFinite(preview.amount_due)) {
    nextCharge = { amount: preview.amount_due, currency: preview.currency || null, at: _iso(periodEnd), retry: false };
  }

  const c = customer && !customer.deleted ? customer : null;
  const pm = (s && s.default_payment_method) || (c && c.invoice_settings && c.invoice_settings.default_payment_method) || null;
  return {
    status: (s && s.status) || null,
    plan: (price && planOf(price.id)) || null,
    email: (c && c.email) || null,
    paymentMethod: _paymentMethod(pm),
    price: price && Number.isFinite(price.unit_amount)
      ? { amount: price.unit_amount, currency: price.currency || null,
        interval: (price.recurring && price.recurring.interval) || null,
        intervalCount: (price.recurring && price.recurring.interval_count) || 1 }
      : null,
    nextCharge,
  };
}

module.exports = { planForSubscription, paymentFailedSince, graceEndsAt, billingDetailsFrom, DAY_MS };
