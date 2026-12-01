import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 2026-10-22: Downgrade (Pro or Max to Free, or to Bring Your Own) opened a
// Stripe page with nothing on it. The plan cards now ask the server
// (billing:change), which picks the way (server/planChange.js), and a plan
// nothing is billed for moves to Free only after the user agrees here. These
// drive the real profile.js in the real Subscription and Billing markup.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ROOT = path.resolve(DESKTOP, '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');
const html = src('desktop/overlay.html');
const PANELS = html.slice(html.indexOf('<!-- ── Subscription panel ── -->'), html.indexOf('<p class="qm-sub__note" id="qmBillFooter"'));

vi.mock('../dialog.js', () => ({ qmConfirm: vi.fn(async () => true) }));
vi.mock('../utils.js', async (orig) => ({ ...(await orig()), showOk: vi.fn(), showErr: vi.fn() }));

// The plan table as config.js defaults it (plan-copy.test.js).
const FREE = { name: 'Free', price: 0, period: 'day', dailyAiCommands: 15, dailyDictationMin: 10, meetingsPerDay: 1, meetingMaxMinutes: 10, connectedApps: 1, modelSelection: false, premiumModels: false, chatImport: false, memory: false, rules: false, monthlyPremiumCredits: 0, fairUseAiCommands: null, fairUseDictationMin: null, scheduledTasks: 0 };
const PRO = { name: 'Pro', price: 20, period: 'month', dailyAiCommands: null, dailyDictationMin: null, meetingsPerDay: null, meetingMaxMinutes: null, connectedApps: null, modelSelection: true, premiumModels: true, chatImport: true, memory: true, rules: true, monthlyPremiumCredits: 2000, fairUseAiCommands: 500, fairUseDictationMin: 300, scheduledTasks: 10 };
const MAX = { ...PRO, name: 'Max', price: 40, monthlyPremiumCredits: 4000, fairUseAiCommands: 1000, fairUseDictationMin: 600, scheduledTasks: 25 };
const BYO = { ...PRO, name: 'Bring Your Own', price: 10, premiumModels: false, monthlyPremiumCredits: 0, ownKey: true, ownKeyRequired: true };
const PLANS = { free: FREE, byo: BYO, pro: PRO, max: MAX };

const subscription = (over = {}, billing = {}) => ({
  plan: 'pro', planName: 'Pro', price: 20, period: 'month', plans: PLANS, meters: {}, creditBreakdown: null, topups: null,
  billing: { configured: true, status: null, hasSubscription: false, currentPeriodEnd: null, cancelAt: null, purchasable: ['byo', 'pro', 'max'], ...billing },
  ...over,
});
const ENDS = '2026-11-22T12:00:00.000Z';

let profile, dialog, utils, api;
const $ = (sel) => document.querySelector(sel);
const cta = (plan) => $(`.qm-plan-card[data-plan="${plan}"] [data-plan-cta]`);
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

beforeAll(async () => {
  document.body.innerHTML = `<div class="qm-account">${PANELS}</div>`;
  api = window.electronAPI = {};
  dialog = await import('../dialog.js');
  utils = await import('../utils.js');
  profile = await import('../profile.js');   // once: it listens on the document
});

beforeEach(() => {
  document.body.innerHTML = `<div class="qm-account">${PANELS}</div>`;
  Object.assign(api, {
    getSubscription: vi.fn(async () => ({ subscription: subscription() })),
    changePlan: vi.fn(),
    openBillingPortal: vi.fn(async () => ({ ok: true })),
    getAuthUser: vi.fn(async () => ({ email: 'sami@example.com' })),
  });
  vi.mocked(dialog.qmConfirm).mockReset().mockResolvedValue(true);
  vi.mocked(utils.showOk).mockReset();
  vi.mocked(utils.showErr).mockReset();
});

describe('Downgrade on a plan nothing is billed for (the beta’s Pro)', () => {
  it('asks first, in words that say it is now and for good, then moves to Free and shows it', async () => {
    api.changePlan
      .mockResolvedValueOnce({ ok: false, code: 'confirm_now', plan: 'pro', error: 'Nothing is billed for your Pro plan, so moving to Free applies now.' })
      .mockResolvedValueOnce({ ok: true, way: 'free_now', plan: 'free', opened: false });
    await profile.loadSubscription();
    expect(cta('free').textContent).toBe('Downgrade');

    api.getSubscription.mockResolvedValue({ subscription: subscription({ plan: 'free', planName: 'Free', price: 0 }) });
    cta('free').click();
    await settle();

    expect(api.changePlan.mock.calls).toEqual([['free'], ['free', true]]);
    const asked = dialog.qmConfirm.mock.calls[0][0];
    expect(asked).toMatchObject({ title: 'Move to Free now?', confirmText: 'Move to Free', danger: true });
    expect(asked.body).toBe('Nothing is billed for your Pro plan, so there’s no subscription to cancel. Moving to Free applies right away, and getting Pro back means subscribing.');
    expect(utils.showOk).toHaveBeenCalledWith('You’re on Free now.');
    expect($('#qmSubPlanName').textContent).toBe('QuickMind Free');
  });

  it('saying no changes nothing', async () => {
    api.changePlan.mockResolvedValueOnce({ ok: false, code: 'confirm_now', plan: 'pro' });
    dialog.qmConfirm.mockResolvedValueOnce(false);
    await profile.loadSubscription();
    cta('free').click();
    await settle();
    expect(api.changePlan).toHaveBeenCalledTimes(1);
    expect(utils.showOk).not.toHaveBeenCalled();
    expect(cta('free').textContent).toBe('Downgrade');
    expect(cta('free').disabled).toBe(false);
  });
});

describe('a subscriber: Stripe’s own page, straight to the change', () => {
  it('to Free: the cancel page; to Bring Your Own: the switch page; no question asked here', async () => {
    await profile.loadSubscription();
    api.changePlan.mockResolvedValueOnce({ ok: true, way: 'cancel', opened: true });
    cta('free').click();
    await settle();
    expect(utils.showOk).toHaveBeenLastCalledWith('Opened Stripe in your browser — confirm the cancellation there.');

    api.changePlan.mockResolvedValueOnce({ ok: true, way: 'switch', opened: true });
    cta('byo').click();
    await settle();
    expect(api.changePlan.mock.calls).toEqual([['free'], ['byo']]);
    expect(utils.showOk).toHaveBeenLastCalledWith('Opened Stripe in your browser — confirm the change there.');
    expect(dialog.qmConfirm).not.toHaveBeenCalled();
  });

  it('a refusal is shown as the server said it, and the card is usable again', async () => {
    await profile.loadSubscription();
    api.changePlan.mockResolvedValueOnce({ ok: false, code: 'billing_unreachable', error: 'Billing couldn’t be reached, so nothing changed. Try again in a moment.' });
    cta('max').click();
    await settle();
    expect(utils.showErr).toHaveBeenCalledWith('Billing couldn’t be reached, so nothing changed. Try again in a moment.');
    expect(cta('max').textContent).toBe('Upgrade');
    expect(cta('max').disabled).toBe(false);
  });
});

describe('cancelled, still paid up', () => {
  beforeEach(() => {
    api.getSubscription.mockResolvedValue({ subscription: subscription({}, { hasSubscription: true, status: 'active', cancelAt: ENDS, currentPeriodEnd: ENDS }) });
  });

  it('says when the plan ends, Free reads “From” that day, and Keep Pro opens Stripe to renew', async () => {
    await profile.loadSubscription();
    expect($('#qmSubMeta').textContent).toBe('Ends Nov 22 · then Free');
    expect(cta('free').textContent).toBe('From Nov 22');
    expect(cta('free').disabled).toBe(true);
    expect($('#qmBillRenewSub').textContent).toBe('Your plan ends then — no more charges.');
    expect($('#qmBillRenew').closest('.qm-bill-row').querySelector('.qm-bill-row__label').textContent).toBe('Plan ends');
    const keep = $('#qmSubActions [data-billing-portal]');
    expect(keep.textContent).toBe('Keep Pro');
    keep.click();
    await settle();
    expect(api.openBillingPortal).toHaveBeenCalledTimes(1);
    expect(utils.showOk).toHaveBeenCalledWith('Opened Stripe in your browser — choose Renew to keep your plan.');
  });

  it('switching plan first goes to the portal to renew, and says so', async () => {
    await profile.loadSubscription();
    api.changePlan.mockResolvedValueOnce({ ok: true, way: 'portal', opened: true });
    cta('max').click();
    await settle();
    expect(utils.showOk).toHaveBeenCalledWith('Opened Stripe in your browser — renew your plan there, then switch.');
  });
});

describe('a plan that cannot be bought yet', () => {
  it('reads Not available yet and asks nothing of the server', async () => {
    api.getSubscription.mockResolvedValue({ subscription: subscription({}, { purchasable: ['pro', 'max'] }) });
    await profile.loadSubscription();
    expect(cta('byo').textContent).toBe('Not available yet');
    expect(cta('byo').disabled).toBe(true);
    cta('byo').click();
    await settle();
    expect(api.changePlan).not.toHaveBeenCalled();
    expect(cta('max').textContent).toBe('Upgrade');
  });
});

describe('the wiring', () => {
  it('renderer → main → API: one channel, an https link only, never queued for replay', () => {
    expect(src('desktop/preload.js')).toMatch(/changePlan:\s+\(plan, now\)\s+=> ipcRenderer\.invoke\("billing:change", \{ plan, now: now === true \}\)/);
    const auth = noComments(src('desktop/ipc/auth.js'));
    expect(auth).toMatch(/ipcMain\.handle\("billing:change", async \(_, \{ plan, now \} = \{\}\) => \{/);
    expect(auth).toMatch(/if \(!\/\^https:\\\/\\\/\/i\.test\(r\.url\)\) return \{ ok: false/);
    expect(auth).not.toMatch(/billing:checkout/);
    expect(noComments(src('server/apiClient.js'))).toMatch(/request\('POST', '\/api\/billing\/change', \{ plan, now: now === true \}, \{ noQueue: true \}\)/);
    // The card no longer decides Checkout vs portal itself.
    const p = noComments(src('desktop/src/overlay/profile.js'));
    expect(p).not.toMatch(/startCheckout/);
    expect(p).toMatch(/await planButton\(\{ planCta: cta\.dataset\.planCta \}, cta\);/);
    expect(p).toMatch(/await _changePlan\(planCta, cta\);/);   // one way, for the cards and the account menu
  });
});
