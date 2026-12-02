'use strict';


const LIVE = ['active', 'trialing', 'past_due', 'unpaid'];

function pickLive(subs) {
  const live = (subs || []).filter((s) => s && LIVE.includes(s.status));
  return live.find((s) => s.status === 'active' || s.status === 'trialing') || live[0] || null;
}

function endsAt(sub) {
  if (!sub) return null;
  const item = sub.items && sub.items.data && sub.items.data[0];
  const periodEnd = sub.current_period_end || (item && item.current_period_end) || null;
  const ts = sub.cancel_at || (sub.cancel_at_period_end ? periodEnd : null);
  return ts ? new Date(ts * 1000) : null;
}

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
  const billed = live.status === 'active' || live.status === 'trialing';
  if (ending || !billed || items.length !== 1) return { way: 'portal' };
  return { way: 'switch', itemId: items[0].id };
}

function cancelFlow(subscriptionId, base) {
  return {
    type: 'subscription_cancel',
    subscription_cancel: { subscription: subscriptionId },
    after_completion: { type: 'redirect', redirect: { return_url: `${base}/api/billing/return?status=ends` } },
  };
}

function switchFlow(subscriptionId, itemId, price, base) {
  return {
    type: 'subscription_update_confirm',
    subscription_update_confirm: { subscription: subscriptionId, items: [{ id: itemId, price, quantity: 1 }] },
    after_completion: { type: 'redirect', redirect: { return_url: `${base}/api/billing/return?status=switched` } },
  };
}

module.exports = { planChangeWay, pickLive, endsAt, cancelFlow, switchFlow, LIVE };
