import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 2026-10-29, "will this behave properly for a real customer?" The Billing
// page knew one state, a paying customer with a renewal date, and said it of
// everyone: a Pro given by hand read "Auto-renews monthly" beside a dash; a
// declined renewal showed Stripe's raw "past_due" (and the account had already
// dropped to Free); the price was the plan table's, not what Stripe charges
// after a coupon; the email was the account's, not where receipts go. These
// drive the real profile.js in the real Subscription and Billing markup.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ROOT = path.resolve(DESKTOP, '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');
const html = src('desktop/overlay.html');
const PANELS = html.slice(html.indexOf('<!-- ── Subscription panel ── -->'), html.indexOf('</p>', html.indexOf('id="qmBillFooter"')) + 4);

vi.mock('../dialog.js', () => ({ qmConfirm: vi.fn(async () => true) }));
vi.mock('../utils.js', async (orig) => ({ ...(await orig()), showOk: vi.fn(), showErr: vi.fn() }));

const PLANS = {
  free: { name: 'Free', price: 0, period: 'day' },
  byo: { name: 'Bring Your Own', price: 10, period: 'month', ownKeyRequired: true },
  pro: { name: 'Pro', price: 20, period: 'month' },
  max: { name: 'Max', price: 40, period: 'month' },
};
const subscription = (over = {}, billing = {}) => ({
  plan: 'pro', planName: 'Pro', price: 20, period: 'month', plans: PLANS, meters: {}, creditBreakdown: null, topups: null,
  billing: { configured: true, status: null, hasSubscription: false, currentPeriodEnd: null, cancelAt: null, paymentFailed: false, graceEndsAt: null, purchasable: ['byo', 'pro', 'max'], ...billing },
  ...over,
});
const FREE = { plan: 'free', planName: 'Free', price: 0 };
const PERIOD_END = '2026-11-22T12:00:00.000Z';
const GRACE_END = '2026-11-12T12:00:00.000Z';
const RETRY = '2026-11-03T12:00:00.000Z';
const day = (d) => new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const shortDay = (d) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(d));
const CARD = { kind: 'card', brand: 'visa', last4: '4242', expMonth: 8, expYear: 2027 };
const PRICE = { amount: 2000, currency: 'usd', interval: 'month', intervalCount: 1 };

let profile, utils, api, money;
const $ = (sel) => document.querySelector(sel);
const text = (id) => $(`#${id}`).textContent;
const visible = (id) => { const el = $(`#${id}`); return !el.hidden && el.style.display !== 'none'; };
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

beforeAll(async () => {
  document.body.innerHTML = `<div class="qm-account">${PANELS}</div>`;
  api = window.electronAPI = {};
  utils = await import('../utils.js');
  ({ money } = await import('../billing-view.js'));
  profile = await import('../profile.js');   // once: it listens on the document
});

beforeEach(() => {
  document.body.innerHTML = `<div class="qm-account">${PANELS}</div>`;
  Object.assign(api, {
    getSubscription: vi.fn(async () => ({ subscription: subscription() })),
    getBillingDetails: vi.fn(async () => ({ ok: true, billed: false })),
    openBillingPortal: vi.fn(async () => ({ ok: true })),
    changePlan: vi.fn(),
    getAuthUser: vi.fn(async () => ({ email: 'sami@example.com' })),
  });
  vi.mocked(utils.showOk).mockReset();
  vi.mocked(utils.showErr).mockReset();
});

const load = async (sub, details) => {
  api.getSubscription.mockResolvedValue({ subscription: sub });
  if (details !== undefined) api.getBillingDetails.mockResolvedValue(details);
  await profile.loadSubscription();
  await settle();
};

describe('a paid plan nothing is billed for (given by hand, or the beta\'s)', () => {
  it('says so: not billed, no card, no renewal, nothing to manage, and Stripe is not asked', async () => {
    await load(subscription());
    expect(text('qmBillPlan')).toBe('QuickMind Pro · not billed');
    expect(text('qmBillStatus')).toBe('No card on file. Nothing renews or charges.');
    expect(visible('qmBillManage')).toBe(false);
    expect(visible('qmBillFooter')).toBe(false);
    expect(visible('qmBillCardRow')).toBe(false);
    expect(text('qmBillRenew')).toBe('No charges');
    expect(text('qmBillRenewSub')).toBe('Nothing is billed for this plan.');
    expect(text('qmBillingEmail')).toBe('sami@example.com');
    expect(api.getBillingDetails).not.toHaveBeenCalled();
  });
});

describe('a subscriber', () => {
  const billing = { hasSubscription: true, status: 'active', currentPeriodEnd: PERIOD_END };

  it('the page fills in with what Stripe bills: a coupon\'s next charge, the card, the receipt email', async () => {
    await load(subscription({}, billing), { ok: true, billed: true, status: 'active', plan: 'pro', email: 'billing@acme.com',
      paymentMethod: CARD, price: PRICE, nextCharge: { amount: 1000, currency: 'usd', at: PERIOD_END, retry: false } });
    expect(text('qmBillPlan')).toBe(`QuickMind Pro · ${money(2000, 'usd')}/mo`);
    expect(text('qmBillStatus')).toBe('Active. Card, invoices and plan changes are handled by Stripe.');
    expect(text('qmBillCard')).toBe('Visa •••• 4242 · expires 08/27');
    expect(text('qmBillingEmail')).toBe('billing@acme.com');
    expect(text('qmBillRenewLabel')).toBe('Renews / next charge');
    expect(text('qmBillRenew')).toBe(`${day(PERIOD_END)} · ${money(1000, 'usd')}`);
    expect(text('qmBillRenewSub')).toBe('Auto-renews monthly.');
    expect(visible('qmBillManage') && visible('qmBillFooter') && visible('qmBillCardRow')).toBe(true);
    expect(text('qmBillManage')).toBe('Manage billing');
    expect($('#qmBillStatus').classList.contains('is-warn')).toBe(false);
  });

  it('Stripe unreachable: the page keeps what the subscription said', async () => {
    await load(subscription({}, billing), { ok: false });
    expect(text('qmBillPlan')).toBe('QuickMind Pro · $20/mo');
    expect(text('qmBillCard')).toBe('—');
    expect(text('qmBillingEmail')).toBe('sami@example.com');
    expect(text('qmBillRenew')).toBe(day(PERIOD_END));
  });

  it('an answer from an earlier load never paints over a newer one', async () => {
    let late;
    api.getBillingDetails
      .mockImplementationOnce(() => new Promise((r) => { late = r; }))
      .mockResolvedValueOnce({ ok: true, billed: true, email: 'new@acme.com', price: PRICE, paymentMethod: CARD });
    api.getSubscription.mockResolvedValue({ subscription: subscription({}, billing) });
    await profile.loadSubscription();
    await profile.loadSubscription();
    await settle();
    late({ ok: true, billed: true, email: 'old@acme.com', price: PRICE, paymentMethod: CARD });
    await settle();
    expect(text('qmBillingEmail')).toBe('new@acme.com');
  });

  it('never shows Stripe\'s own status words', async () => {
    for (const status of ['active', 'trialing', 'past_due', 'unpaid']) {
      await load(subscription({}, { ...billing, status, paymentFailed: status === 'past_due' || status === 'unpaid' }), { ok: false });
      expect(document.body.textContent, status).not.toMatch(/past_due|trialing|unpaid|Subscription: /);
    }
  });
});

describe('a declined renewal, inside the grace window', () => {
  const billing = { hasSubscription: true, status: 'past_due', currentPeriodEnd: PERIOD_END, paymentFailed: true, graceEndsAt: GRACE_END };
  const details = { ok: true, billed: true, status: 'past_due', plan: 'pro', email: 'billing@acme.com', paymentMethod: CARD, price: PRICE,
    nextCharge: { amount: 2000, currency: 'usd', at: RETRY, retry: true } };

  it('the plan stays, and both pages ask for one thing by a date: Update card', async () => {
    await load(subscription({}, billing), details);
    expect(text('qmSubMeta')).toBe(`Payment failed · update your card by ${shortDay(GRACE_END)}`);
    expect($('#qmSubActions [data-billing-portal]').dataset.billingPortal).toBe('card');
    expect($('#qmSubActions [data-billing-portal]').textContent).toBe('Update card');
    expect(text('qmBillPlan')).toBe(`QuickMind Pro · ${money(2000, 'usd')}/mo`);
    expect(text('qmBillStatus')).toBe(`Your last payment didn’t go through. Update your card by ${day(GRACE_END)} to keep Pro.`);
    expect($('#qmBillStatus').classList.contains('is-warn')).toBe(true);
    expect(text('qmBillManage')).toBe('Update card');
    expect($('#qmBillManage').dataset.billingPortal).toBe('card');
    expect(visible('qmBillFooter')).toBe(false);   // it points at "Manage billing"
    expect(text('qmBillRenewLabel')).toBe('Next try');
    expect(text('qmBillRenew')).toBe(`${day(RETRY)} · ${money(2000, 'usd')}`);
    expect(text('qmBillRenewSub')).toBe('Stripe tries your card again then.');
  });

  it('Update card opens Stripe on its card form, from either page', async () => {
    await load(subscription({}, billing), details);
    $('#qmSubActions [data-billing-portal]').click();
    await settle();
    $('#qmBillManage').click();
    await settle();
    expect(api.openBillingPortal.mock.calls).toEqual([['card'], ['card']]);
    expect(utils.showOk).toHaveBeenCalledWith('Opened Stripe in your browser — update your card there.');
  });

  it('when Stripe has stopped trying, the page says so', async () => {
    await load(subscription({}, billing), { ...details, nextCharge: { amount: 2000, currency: 'usd', at: null, retry: true } });
    expect(text('qmBillRenew')).toBe(`${money(2000, 'usd')} due`);
    expect(text('qmBillRenewSub')).toBe('Stripe won’t try again on its own. Update your card to pay it.');
  });
});

describe('a declined renewal past its window', () => {
  it('Free, and the page says what paying brings back', async () => {
    await load(subscription(FREE, { hasSubscription: true, status: 'past_due', paymentFailed: true, graceEndsAt: '2026-10-01T12:00:00.000Z' }),
      { ok: true, billed: true, status: 'past_due', plan: 'pro', paymentMethod: CARD, price: PRICE, nextCharge: { amount: 2000, currency: 'usd', at: RETRY, retry: true } });
    expect(text('qmSubMeta')).toBe('Free plan · your last payment didn’t go through');
    expect($('#qmSubActions [data-billing-portal]').textContent).toBe('Update card');
    expect(text('qmBillPlan')).toBe('QuickMind Free');
    expect(text('qmBillStatus')).toBe('Your last payment didn’t go through, so you’re on Free. Update your card to get Pro back.');
    expect(text('qmBillRenewLabel')).toBe('Payment due');
    expect(text('qmBillRenew')).toBe(`${money(2000, 'usd')} · next try ${day(RETRY)}`);
    expect(text('qmBillRenewSub')).toBe('Paying it brings Pro back.');
  });
});

describe('Free, never subscribed', () => {
  it('nothing to manage, no card, and the way to upgrade', async () => {
    await load(subscription(FREE));
    expect(text('qmBillPlan')).toBe('QuickMind Free');
    expect(text('qmBillStatus')).toBe('You’re on the Free plan. Upgrade from the Subscription tab.');
    expect(visible('qmBillManage') || visible('qmBillCardRow') || visible('qmBillFooter')).toBe(false);
    expect(text('qmBillEmailSub')).toBe('Receipts go here once you subscribe.');
  });
});

describe('the wiring', () => {
  it('renderer → main → API: the details, and the portal with its card flow', () => {
    const preload = src('desktop/preload.js');
    expect(preload).toMatch(/openBillingPortal: \(flow\)\s+=> ipcRenderer\.invoke\("billing:portal", flow\)/);
    expect(preload).toMatch(/getBillingDetails: \(\)\s+=> ipcRenderer\.invoke\("billing:details"\)/);
    const auth = noComments(src('desktop/ipc/auth.js'));
    expect(auth).toMatch(/ipcMain\.handle\("billing:portal", async \(_, flow\) => \{/);
    expect(auth).toMatch(/createBillingPortal\(flow === 'card' \? 'card' : null\)/);
    expect(auth).toMatch(/if \(!\/\^https:\\\/\\\/\/i\.test\(url\)\) return \{ ok: false/);
    expect(auth).toMatch(/ipcMain\.handle\("billing:details", async \(\) => \{\s*try \{ return \(await getBillingDetails\(\)\) \|\| \{ ok: false \}; \}/);
  });
});
