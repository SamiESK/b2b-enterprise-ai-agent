import { describe, it, expect } from 'vitest';
import { billingView, money, paymentMethodLabel, statusWord } from '../billing-view.js';

// The Billing page's words for the states billing-page.test.js does not walk
// through the real page: a trial, a yearly price, other ways to pay, and a
// status a paid plan is not normally in. Pure (billing-view.js).

const PLANS = { free: { name: 'Free' }, pro: { name: 'Pro' }, max: { name: 'Max' } };
const sub = (billing = {}, over = {}) => ({ plan: 'pro', planName: 'Pro', price: 20, plans: PLANS,
  billing: { hasSubscription: true, status: 'active', currentPeriodEnd: '2026-11-22T12:00:00Z', ...billing }, ...over });
const day = (d) => new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const billed = (extra) => ({ ok: true, billed: true, ...extra });

describe('billingView', () => {
  it('a trial: until when, and the first charge', () => {
    const v = billingView(sub({ status: 'trialing' }), billed({ nextCharge: { amount: 2000, currency: 'usd', at: '2026-11-22T12:00:00Z' } }));
    expect(v.status).toBe(`Free trial until ${day('2026-11-22T12:00:00Z')}.`);
    expect(v.renewLabel).toBe('First charge');
    expect(v.renew).toBe(`${day('2026-11-22T12:00:00Z')} · ${money(2000)}`);
    expect(v.renewSub).toBe('Then renews monthly.');
  });

  it('a yearly price reads per year and renews yearly; every three months says so', () => {
    const y = billingView(sub(), billed({ price: { amount: 19200, currency: 'usd', interval: 'year', intervalCount: 1 } }));
    expect(y.plan).toBe(`QuickMind Pro · ${money(19200)}/yr`);
    expect(y.renewSub).toBe('Auto-renews yearly.');
    const q = billingView(sub(), billed({ price: { amount: 5400, currency: 'usd', interval: 'month', intervalCount: 3 } }));
    expect(q.plan).toBe(`QuickMind Pro · ${money(5400)} every 3 months`);
    expect(q.renewSub).toBe('Auto-renews every 3 months.');
  });

  it('a status a paid plan is not normally in is named, never shown raw', () => {
    const v = billingView(sub({ status: 'paused' }));
    expect(v.status).toBe('Paused. Manage billing has the details.');
    expect(JSON.stringify(v)).not.toMatch(/paused|past_due|incomplete/);
  });

  it('the account email until Stripe names the one receipts go to', () => {
    expect(billingView(sub(), null, { accountEmail: 'me@x.com' }).email).toBe('me@x.com');
    expect(billingView(sub(), billed({ email: 'billing@x.com' }), { accountEmail: 'me@x.com' }).email).toBe('billing@x.com');
    expect(billingView(sub(), { ok: false }, { accountEmail: 'me@x.com' }).email).toBe('me@x.com');
  });

  it('details that say "not billed" change nothing', () => {
    expect(billingView(sub(), { ok: true, billed: false })).toEqual(billingView(sub(), null));
  });
});

describe('the parts', () => {
  it('money in minor units, whole amounts without cents', () => {
    expect(money(2000, 'usd')).toBe(new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(20));
    expect(money(1650, 'usd')).toBe(new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(16.5));
    expect(money(NaN)).toBe('');
  });

  it('a card by brand, last four and expiry; other ways to pay by name', () => {
    expect(paymentMethodLabel({ kind: 'card', brand: 'amex', last4: '0005', expMonth: 12, expYear: 2030 })).toBe('American Express •••• 0005 · expires 12/30');
    expect(paymentMethodLabel({ kind: 'card', brand: 'eftpos_au', last4: '1111' })).toBe('Eftpos_au •••• 1111');
    expect(paymentMethodLabel({ kind: 'link' })).toBe('Link');
    expect(paymentMethodLabel({ kind: 'us_bank_account' })).toBe('Bank account');
    expect(paymentMethodLabel(null)).toBe(null);
  });

  it('Stripe\'s statuses in words', () => {
    expect(statusWord('past_due')).toBe('Payment failed');
    expect(statusWord('incomplete')).toBe('Waiting for the first payment');
    expect(statusWord('something_new')).toBe('Active');
  });
});
