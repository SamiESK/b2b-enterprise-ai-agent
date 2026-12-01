'use strict';

// ── Changing plan: which way it goes ─────────────────────────────────────────
// Every plan card calls POST /api/billing/change (routes/billing.js); this is
// the decision, pure so the tests can walk every case. It reads what STRIPE
// says is behind the account, never the users row alone: the row's
// subscription id can be a test-mode leftover from before the live switch, and
// every account the measurement phase put on Pro has no subscription at all.
// For those, "Downgrade" used to open a billing page with nothing in it.
//
//   live subscription, to Free          → Stripe's cancel page (ends at period end)
//   live subscription, to another plan  → Stripe's switch page for that price
//   live subscription, its own plan     → the portal (a card to fix, say)
//   live subscription already ending    → Free: say when; a plan: the portal, to renew first
//   no subscription, to a paid plan     → a new Checkout (never a second subscription)
//   no subscription, to Free            → Free now, once the user has agreed to it
//
// Nothing here gives a plan away: the one change made without Stripe is down
// to Free. Every paid plan still arrives through the webhook, after payment.

// Statuses Stripe still bills, or still tries to. An incomplete subscription
// (first payment never made) expires on its own and is not one of them.
const LIVE = ['active', 'trialing', 'past_due', 'unpaid'];

/** The subscription to act on: billed first (active, trialing), then newest. */
function pickLive(subs) {
  const live = (subs || []).filter((s) => s && LIVE.includes(s.status));
  return live.find((s) => s.status === 'active' || s.status === 'trialing') || live[0] || null;
}

/** When a subscription set to end will end, or null. Classic billing marks it
 *  cancel_at_period_end; flexible billing (newer subscriptions) cancel_at. */
function endsAt(sub) {
  if (!sub) return null;
  const item = sub.items && sub.items.data && sub.items.data[0];
  const periodEnd = sub.current_period_end || (item && item.current_period_end) || null;
  const ts = sub.cancel_at || (sub.cancel_at_period_end ? periodEnd : null);
  return ts ? new Date(ts * 1000) : null;
}

/**
 * @param {object} a
 * @param {string} a.target            the plan asked for: free | byo | pro | max
 * @param {string} a.current           users.plan
 * @param {object|null} a.live         the live Stripe subscription (pickLive), or null
 * @param {string|null} a.targetPrice  the Stripe price of a paid target, null if none is set
 * @param {boolean} a.now              the user agreed to a change that applies at once
 * @returns {{ way: string, itemId?: string, endsAt?: Date }}
 */
function planChangeWay({ target, current, live, targetPrice, now }) {
  if (target !== 'free' && !targetPrice) return { way: 'unavailable' };
  if (!live) {
    if (target === current) return { way: 'same' };
    if (target !== 'free') return { way: 'checkout' };
    return now ? { way: 'free_now' } : { way: 'confirm_now' };
  }
  const items = (live.items && live.items.data) || [];
  const ending = endsAt(live);
  if (target === 'free') return ending ? { way: 'already_ending', endsAt: ending } : { way: 'cancel' };
  if (items[0] && items[0].price && items[0].price.id === targetPrice) return { way: 'portal' };
  // Stripe's switch page takes one item, on a subscription that is paid up
  // and not already ending. Anything else is sorted out in the portal first.
  const billed = live.status === 'active' || live.status === 'trialing';
  if (ending || !billed || items.length !== 1) return { way: 'portal' };
  return { way: 'switch', itemId: items[0].id };
}

/** flow_data for Stripe's cancel page; back at /api/billing/return?status=ends. */
function cancelFlow(subscriptionId, base) {
  return {
    type: 'subscription_cancel',
    subscription_cancel: { subscription: subscriptionId },
    after_completion: { type: 'redirect', redirect: { return_url: `${base}/api/billing/return?status=ends` } },
  };
}

/** flow_data for Stripe's switch page, one item to one price; back at ?status=switched. */
function switchFlow(subscriptionId, itemId, price, base) {
  return {
    type: 'subscription_update_confirm',
    subscription_update_confirm: { subscription: subscriptionId, items: [{ id: itemId, price, quantity: 1 }] },
    after_completion: { type: 'redirect', redirect: { return_url: `${base}/api/billing/return?status=switched` } },
  };
}

module.exports = { planChangeWay, pickLive, endsAt, cancelFlow, switchFlow, LIVE };
