'use strict';


const { BILLING } = require('./config');

const DAY_MS = 24 * 60 * 60 * 1000;

function planForSubscription({ status, planName, failedSince = null, now = Date.now(), graceDays = BILLING.pastDueGraceDays } = {}) {
  if (!planName) return 'free';
  if (status === 'active' || status === 'trialing') return planName;
  if (status === 'past_due') {
    const since = failedSince ? new Date(failedSince).getTime() : now;
    return now < since + graceDays * DAY_MS ? planName : 'free';
  }
  return 'free';
}

function paymentFailedSince(status, stored, now = Date.now()) {
  if (status !== 'past_due') return null;
  return stored ? new Date(stored) : new Date(now);
}

function graceEndsAt(failedSince, graceDays = BILLING.pastDueGraceDays) {
  if (!failedSince) return null;
  return new Date(new Date(failedSince).getTime() + graceDays * DAY_MS);
}

const _iso = (unix) => (unix ? new Date(unix * 1000).toISOString() : null);
const _obj = (v) => (v && typeof v === 'object' ? v : null);

function _paymentMethod(pm) {
  pm = _obj(pm);
  if (!pm || !pm.type) return null;
  if (pm.type === 'card' && pm.card) {
    return { kind: 'card', brand: pm.card.brand || null, last4: pm.card.last4 || null,
      expMonth: pm.card.exp_month || null, expYear: pm.card.exp_year || null };
  }
  return { kind: pm.type, brand: null, last4: null, expMonth: null, expYear: null };
}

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
