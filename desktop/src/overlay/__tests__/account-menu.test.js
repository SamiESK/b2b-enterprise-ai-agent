/**
 * The account menu (src/overlay/account-menu.js): what the photo beside the
 * bell opens, 2026-10-23 (the design canvas's AcctMenu and AcctPlans boards).
 * You, your plan at a glance, Use QuickMind in Claude & ChatGPT, Share your
 * year, Manage account, Sign out. Every part is a door to something that
 * exists: the plan's button is profile.js's own (data-plan-cta /
 * data-billing-portal, run by planButton), the rows open Profile, Settings →
 * Connect, the share card and the sign-out confirm.
 *
 * It is a window of its own on the app's glass, as the bell's popup is
 * (ipc/accountWindow.js, account-window.html): "I want this window for the
 * profile to be the liquid glass, like the other windows". The overlay
 * renders it and runs what is clicked; the window shows it and relays.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
const TOPBAR = html.slice(html.indexOf('<div class="topbar">'), html.indexOf('<!-- ══════ HOME ══════ -->'));
const day = () => 'Nov 22';

// /api/subscription as the Plans page reads it (server/routes/subscription.js)
const PLANS = {
  free: { name: 'Free', price: 0, aiApps: false },
  byo: { name: 'Bring Your Own', price: 10, aiApps: true, ownKeyRequired: true },
  pro: { name: 'Pro', price: 20, aiApps: true },
  max: { name: 'Max', price: 40, aiApps: true },
};
const sub = (plan, extra = {}) => ({ plan, planName: PLANS[plan].name, price: PLANS[plan].price, plans: PLANS, billing: { configured: true, purchasable: ['byo', 'pro', 'max'], hasSubscription: plan !== 'free', currentPeriodEnd: '2026-11-22T00:00:00Z' }, ...extra });
const FREE = sub('free', { meters: { aiCommands: { used: 9, limit: 15 }, dictationMin: { used: 4, limit: 10 }, meetings: { used: 0, limit: 1 } } });
const PRO = sub('pro', { creditBreakdown: { used: 640, pool: 2000, available: 2000 } });

let mod;
beforeAll(async () => {
  document.body.innerHTML = `<main class="main">${TOPBAR}</main>
    <button data-acc-tab="profile"></button><button data-acc-tab="subscription"></button>
    <button data-settings-tab="connect"></button><button data-settings-tab="aimodel"></button>`;
  window.electronAPI = {};
  mod = await import('../account-menu.js');
});

describe('the plan part, per plan', () => {
  it('Free: today’s two caps, and Upgrade through the Plans page’s own button', () => {
    const v = mod.planView(FREE, { day });
    expect(v).toMatchObject({ badge: 'Free', free: true, note: 'Resets at midnight UTC' });
    expect(v.meters).toEqual([
      { label: 'AI commands today', used: 9, limit: 15 },
      { label: 'Dictation today', used: 4, limit: 10, unit: ' min' },
    ]);
    expect(v.button).toEqual({ label: 'Upgrade to Pro · $20/mo', primary: true, attrs: { 'data-plan-cta': 'pro' } });
    // Pro with no Stripe price can't be bought: the Plans page, not a dead button
    expect(mod.planView({ ...FREE, billing: { ...FREE.billing, purchasable: [] } }, { day }).button).toEqual({ label: 'See plans', act: 'plans' });
  });

  it('Pro: the premium credits are the one meter; Manage plan opens Subscription', () => {
    const v = mod.planView(PRO, { day });
    expect(v).toMatchObject({ badge: 'Pro', note: 'Renews Nov 22', ending: false, hint: 'Auto answers stay unlimited.' });
    expect(v.meters).toEqual([{ label: 'Premium credits', used: 640, limit: 2000 }]);
    expect(v.button).toEqual({ label: 'Manage plan', act: 'plans' });
    expect(mod.planView(sub('max', { creditBreakdown: { used: 10, pool: 4000 } }), { day })).toMatchObject({ badge: 'Max', meters: [{ limit: 4000 }] });
  });

  it('Pro set to end: when, then Free, and Keep Pro through the portal’s Renew', () => {
    const ending = { ...PRO, billing: { ...PRO.billing, cancelAt: '2026-11-22T00:00:00Z' } };
    const v = mod.planView(ending, { day });
    expect(v).toMatchObject({ note: 'Ends Nov 22, then Free', ending: true, hint: 'Auto answers stay unlimited until then.' });
    expect(v.button).toEqual({ label: 'Keep Pro', primary: true, attrs: { 'data-billing-portal': 'renew' } });
    // nothing billed behind it (a beta plan): nothing to renew in the portal
    expect(mod.planView({ ...ending, billing: { ...ending.billing, hasSubscription: false } }, { day }).button).toEqual({ label: 'Manage plan', act: 'plans' });
  });

  it('Bring Your Own: what ran on the key; with no key, the way to add one', () => {
    const v = mod.planView(sub('byo', { ownKey: { provider: 'openrouter', estCostUsd: 3.12 } }), { day });
    expect(v).toMatchObject({ badge: 'BYO', line: { label: 'AI on your own key this month', value: '$3.12' }, hint: 'Billed by your key’s provider, not QuickMind.' });
    expect(v.meters).toEqual([]);
    const none = mod.planView(sub('byo', { ownKey: null }), { day });
    expect(none.line).toEqual({ label: 'No AI key added', value: 'AI is paused', warn: true });
    expect(none.button).toEqual({ label: 'Add your key', primary: true, act: 'aimodel' });
  });

  it('nothing to read yet: null, and the menu says it is loading', () => {
    expect(mod.planView(null)).toBe(null);
    expect(mod.menuHTML({ name: 'Sami', email: 'sami@example.com' }, null)).toContain('Loading your plan…');
  });

  // 2026-10-29: a declined renewal keeps the plan while Stripe retries the
  // card, until graceEndsAt (server/billingState.js); the menu said "Renews".
  it('a declined renewal: Payment failed, by when, and Update card (Stripe\'s card form) on any plan', () => {
    const failing = (s) => ({ ...s, billing: { ...s.billing, status: 'past_due', paymentFailed: true, graceEndsAt: '2026-11-12T00:00:00Z' } });
    const card = { label: 'Update card', primary: true, attrs: { 'data-billing-portal': 'card' } };
    const v = mod.planView(failing(PRO), { day });
    expect(v).toMatchObject({ note: 'Payment failed', ending: true, hint: 'Update it by Nov 22 to keep Pro.' });
    expect(v.button).toEqual(card);
    // Bring Your Own with no key still asks for the card first: no plan, no key to add.
    const byo = mod.planView(failing(sub('byo', { ownKey: null })), { day });
    expect(byo.button).toEqual(card);
    expect(byo.hint).toBe('Update it by Nov 22 to keep Bring Your Own.');
    // Past the window the account is Free; paying brings the plan back.
    const free = mod.planView({ ...FREE, billing: { ...FREE.billing, hasSubscription: true, status: 'past_due', paymentFailed: true } }, { day });
    expect(free).toMatchObject({ note: 'Last payment didn’t go through', ending: true, button: card });
    // No subscription behind it, nothing to update.
    expect(mod.planView({ ...FREE, billing: { ...FREE.billing, paymentFailed: true } }, { day }).button.label).toMatch(/^Upgrade to Pro/);
  });
});

describe('the menu', () => {
  const user = { name: 'Sami', email: 'sami@example.com' };
  const text = (s) => { const d = document.createElement('div'); d.innerHTML = s; return d; };

  it('you, the plan, the two shortcuts, then your account, in that order', () => {
    const d = text(mod.menuHTML(user, PRO));
    expect(d.querySelector('.acct-pop__id').textContent).toContain('sami@example.com');
    expect(d.querySelector('.acct-pop__badge').textContent).toBe('Pro');
    expect([...d.querySelectorAll('[data-acct]')].map((b) => b.dataset.acct)).toEqual(['plans', 'connect', 'share', 'account', 'signout']);
    expect([...d.querySelectorAll('.acct-pop__row')].map((b) => b.textContent.trim())).toEqual(['Use QuickMind in Claude & ChatGPT', 'Share your year', 'Manage account', 'Sign out']);
  });

  it('Free sees Claude & ChatGPT tagged Pro (aiApps is a paid feature); Pro does not', () => {
    expect(text(mod.menuHTML(user, FREE)).querySelector('[data-acct="connect"] .acct-pop__tag')?.textContent).toBe('Pro');
    expect(text(mod.menuHTML(user, PRO)).querySelector('[data-acct="connect"] .acct-pop__tag')).toBe(null);
  });

  it('the plan button is the Plans page’s own: data-plan-cta for an upgrade', () => {
    const btn = text(mod.menuHTML(user, FREE)).querySelector('.acct-pop__btn');
    expect(btn.getAttribute('data-plan-cta')).toBe('pro');
    expect(btn.classList.contains('is-primary')).toBe(true);
  });

  it('a photo rides in a data attribute, never in a style attribute', () => {
    const url = "https://x.test/a.png');background:red;(\"";
    const s = mod.menuHTML({ ...user, avatar_url: url }, PRO);
    expect(s.split('x.test').length).toBe(2);   // once: in the data attribute
    const ph = text(s).querySelector('.acct-pop__photo');
    expect(ph.dataset.photoUrl).toBe(url);   // escaped in, read back whole
    expect(ph.getAttribute('style')).toBe(null);
  });

  it('credits read to a tenth at most, as the Plans page counts them (never 302.77)', () => {
    const d = text(mod.menuHTML(user, sub('pro', { creditBreakdown: { used: 302.77, pool: 2000, available: 2000 } })));
    expect(d.querySelector('.acct-pop__meter-row em').textContent).toBe('302.8 of 2,000');
    expect(text(mod.menuHTML(user, PRO)).querySelector('.acct-pop__meter-row em').textContent).toBe('640 of 2,000');
  });
});

describe('open, act, close', () => {
  const photo = () => document.getElementById('topbarProfile');
  const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  let api, renders;
  const shown = () => { const d = document.createElement('div'); d.innerHTML = renders.at(-1).html; return d; };

  beforeEach(() => {
    mod.closeAccountMenu();
    window.__qmPlan = undefined;
    renders = [];
    api = window.electronAPI = {
      getAuthUser: vi.fn(async () => ({ name: 'Sami', email: 'sami@example.com' })),
      getSubscription: vi.fn(async () => ({ subscription: PRO })),
      accountMenuRender: vi.fn((p) => renders.push(p)),
      accountMenuClose: vi.fn(),
    };
    window._qm_switchView = vi.fn();
    window._qm_shareYear = vi.fn();
    window._qm_signOut = vi.fn();
    window._qm_planButton = vi.fn();
  });

  it('the photo opens it in its window, under itself, then fresh, and caches the plan for the plan buttons', async () => {
    photo().click();
    expect(photo().getAttribute('aria-expanded')).toBe('true');
    expect(renders).toHaveLength(1);
    expect(Object.keys(renders[0].anchorRel)).toEqual(['x', 'y', 'width', 'height']);   // the photo's own rect
    expect(shown().textContent).toContain('Loading your plan…');
    await flush();
    expect(renders).toHaveLength(2);
    expect(shown().textContent).toContain('640 of 2,000');
    expect(window.__qmPlan).toBe(PRO);   // profile.js's _changePlan reads it
    photo().click();   // again: closes
    expect(api.accountMenuClose).toHaveBeenCalledTimes(1);
    expect(photo().getAttribute('aria-expanded')).toBe('false');
  });

  it('each row goes where it says, and the menu closes', async () => {
    const clicked = [];
    document.querySelectorAll('[data-acc-tab],[data-settings-tab]').forEach((b) => { b.onclick = () => clicked.push(b.dataset.accTab || b.dataset.settingsTab); });
    const go = async (to) => {
      photo().click(); await flush();
      api.accountMenuClose.mockClear();
      mod.onMenuAction({ action: 'go', to });   // what account-window.js relays
      expect(api.accountMenuClose).toHaveBeenCalledTimes(1);
      expect(photo().getAttribute('aria-expanded')).toBe('false');
    };
    await go('account');
    expect(window._qm_switchView).toHaveBeenLastCalledWith('profileView');
    await go('plans');
    await go('connect');
    expect(window._qm_switchView).toHaveBeenLastCalledWith('settingsView');
    expect(clicked).toEqual(['profile', 'subscription', 'connect']);
    await go('share');
    expect(window._qm_shareYear).toHaveBeenCalledTimes(1);
    await go('signout');
    expect(window._qm_signOut).toHaveBeenCalledTimes(1);
  });

  it('the plan button runs the Plans page’s own planButton', async () => {
    photo().click(); await flush();
    mod.onMenuAction({ action: 'plan', planCta: 'pro' });
    expect(window._qm_planButton).toHaveBeenLastCalledWith({ planCta: 'pro', billingPortal: undefined });
    photo().click(); await flush();
    mod.onMenuAction({ action: 'plan', billingPortal: 'renew' });
    expect(window._qm_planButton).toHaveBeenLastCalledWith({ planCta: undefined, billingPortal: 'renew' });
    expect(api.accountMenuClose).toHaveBeenCalledTimes(2);
  });

  it('Escape, a press anywhere else in the app, and a resize close it; a press on the photo only toggles', async () => {
    photo().click(); await flush();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(api.accountMenuClose).toHaveBeenCalledTimes(1);
    photo().click(); await flush();
    photo().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(api.accountMenuClose).toHaveBeenCalledTimes(1);   // the photo's own click decides
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(api.accountMenuClose).toHaveBeenCalledTimes(2);
    photo().click(); await flush();
    window.dispatchEvent(new Event('resize'));
    expect(api.accountMenuClose).toHaveBeenCalledTimes(3);
  });
});

describe('a company’s own app (ADR 0037): the company where the plan is', () => {
  const user = { name: 'focav48853@hiringview.com', email: 'focav48853@hiringview.com' };
  const text = (s) => { const d = document.createElement('div'); d.innerHTML = s; return d; };
  const LOGO = 'data:image/png;base64,iVBORw0KGgo=';
  const ME = { ok: true, company: { id: 'c1', name: 'GOFSCO' }, role: 'admin', license: { ok: true, reason: null }, seats: { total: 10, members: 1, invited: 1 } };

  it('an admin: Admin, the company with its seats, Manage people, Settings and Help, then the account', () => {
    const d = text(mod.menuHTML(user, null, mod.companyView(ME, { name: 'GOFSCO', logoDataUrl: LOGO })));
    expect(d.querySelector('.acct-pop__badge').textContent).toBe('Admin');
    expect(d.querySelector('.acct-pop__org-id b').textContent).toBe('GOFSCO');
    expect(d.querySelector('.acct-pop__org-id span').textContent).toBe('1 of 10 seats used · 1 invited');
    expect(d.querySelector('.acct-pop__logo').getAttribute('src')).toBe(LOGO);
    expect([...d.querySelectorAll('[data-acct]')].map((b) => b.dataset.acct)).toEqual(['org', 'settings', 'help', 'account', 'signout']);
    expect([...d.querySelectorAll('.acct-pop__row')].map((b) => b.textContent.trim())).toEqual(['Settings', 'Help', 'Manage account', 'Sign out']);
    // Nothing of QuickMind's plan: a company's people are never billed.
    expect(d.textContent).not.toMatch(/plan|Upgrade|credits|Claude|Share your year|Loading/i);
    expect(d.querySelector('[data-plan-cta],[data-billing-portal]')).toBe(null);
  });

  it('a name that is only the address shows the address once', () => {
    const d = text(mod.menuHTML(user, null, mod.companyView(ME, {})));
    expect(d.querySelector('.acct-pop__id b').textContent).toBe('focav48853');
    expect(d.querySelector('.acct-pop__id span').textContent).toBe('focav48853@hiringview.com');
    // A real name is still the name.
    expect(text(mod.menuHTML({ name: 'Layla', email: 'l@gofsco.com.kw' }, null, mod.companyView(ME, {}))).querySelector('.acct-pop__id b').textContent).toBe('Layla');
  });

  it('a member: a quiet badge, no Manage people, and who manages the account', () => {
    const d = text(mod.menuHTML(user, null, mod.companyView({ ok: true, company: { name: 'GOFSCO' }, role: 'member', license: { ok: true } }, {})));
    expect(d.querySelector('.acct-pop__badge').textContent).toBe('Member');
    expect(d.querySelector('.acct-pop__badge').classList.contains('is-free')).toBe(true);
    expect(d.querySelector('[data-acct="org"]')).toBe(null);
    expect(d.querySelector('.acct-pop__org-id span').textContent).toBe('Your organization manages this account.');
  });

  it('a license that stopped says so, in the warning colour; an admin is not told to ask an admin', () => {
    const paused = { ok: false, reason: 'license_paused' };
    const member = mod.companyView({ ok: true, company: { name: 'GOFSCO' }, role: 'member', license: paused }, {});
    expect(member).toMatchObject({ line: 'Access is paused. Ask your admin.', warn: true });
    expect(text(mod.menuHTML(user, null, member)).querySelector('.acct-pop__org-id span').classList.contains('is-warn')).toBe(true);
    const admin = mod.companyView({ ...ME, license: paused }, {});
    expect(admin).toMatchObject({ line: 'Your organization’s access is paused.', warn: true, manage: false });
    // Manage people would open a page the server refuses while the license is off.
    expect(text(mod.menuHTML(user, null, admin)).querySelector('[data-acct="org"]')).toBe(null);
  });

  it('while /me loads, or offline: the app’s name, no badge and no button', () => {
    expect(mod.companyView(null, { name: 'GOFSCO' })).toMatchObject({ name: 'GOFSCO', role: null, badge: null, manage: false, line: '' });
    expect(mod.companyView({ ok: false, error: 'offline' }, { name: 'GOFSCO' })).toMatchObject({ name: 'GOFSCO', role: null });
  });

  describe('opened in a company’s app', () => {
    const photo = () => document.getElementById('topbarProfile');
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    let api, renders;
    const shown = () => { const d = document.createElement('div'); d.innerHTML = renders.at(-1).html; return d; };

    beforeEach(() => {
      mod.closeAccountMenu();
      renders = [];
      window.qmBrand = { get: () => ({ enterprise: true, name: 'GOFSCO', logoDataUrl: LOGO }) };
      api = window.electronAPI = {
        getAuthUser: vi.fn(async () => user),
        getSubscription: vi.fn(async () => ({ subscription: PRO })),
        entMe: vi.fn(async () => ME),
        accountMenuRender: vi.fn((p) => renders.push(p)),
        accountMenuClose: vi.fn(),
      };
      window._qm_switchView = vi.fn();
      window._qm_signOut = vi.fn();
    });
    afterEach(() => { delete window.qmBrand; });

    it('reads who the person is in the company, never the subscription', async () => {
      photo().click();
      expect(shown().querySelector('.acct-pop__org-id b').textContent).toBe('GOFSCO');   // at once, from the brand
      await flush();
      expect(api.entMe).toHaveBeenCalledTimes(1);
      expect(api.getSubscription).not.toHaveBeenCalled();
      expect(shown().querySelector('.acct-pop__org-id span').textContent).toBe('1 of 10 seats used · 1 invited');
      expect(shown().textContent).not.toMatch(/Loading your plan/);
    });

    it('Manage people opens Admin › People & invites; Settings and Help open their pages', async () => {
      // Settings › Organization became the sidebar's Admin group (ADR 0037 addendum 2026-11-06).
      const go = async (to) => { photo().click(); await flush(); mod.onMenuAction({ action: 'go', to }); };
      await go('org');
      expect(window._qm_switchView).toHaveBeenLastCalledWith('adminPeopleView');
      await go('settings');
      expect(window._qm_switchView).toHaveBeenLastCalledWith('settingsView');
      await go('help');
      expect(window._qm_switchView).toHaveBeenLastCalledWith('helpView');
      expect(api.accountMenuClose).toHaveBeenCalledTimes(3);
    });
  });

  it('the window is no taller than the shortest menu, and the company app no longer hides parts of it', () => {
    expect(read('ipc/accountWindow.js')).toMatch(/minHeight: 120,/);
    const pre = read('brand-preload.js');
    expect(pre).not.toMatch(/acct-pop__sec:not/);
    expect(pre).not.toMatch(/\.acct-pop__badge,/);
    const page = read('account-window.html');
    for (const sel of ['.acct-pop__org', '.acct-pop__logo', '.acct-pop__org-id span.is-warn']) expect(page).toContain(sel);
  });
});

describe('the window it opens in', () => {
  it('an instance of the bell’s popover, cut to its page’s corner, registered and packaged', () => {
    const ctl = read('ipc/accountWindow.js');
    expect(ctl).toContain("const { createAnchoredPopover } = require('./popoverWindow');");
    expect(ctl).toContain("htmlFile: 'account-window.html',");
    expect(ctl).toContain("preloadFile: 'preload-account-window.js',");
    expect(ctl).toContain("render: 'acct:render', close: 'acct:close', action: 'acct:action', closed: 'acct:closed',");
    const main = read('main.js');
    expect(main).toContain("const ipcAccountWindow    = require('./ipc/accountWindow');");
    expect(main).toContain('ipcAccountWindow.register();');
    const pre = read('preload.js');
    expect(pre).toContain('accountMenuRender:   (payload) => ipcRenderer.send("acct:render", payload),');
    expect(pre).toContain('onAccountMenuAction: (cb)      => ipcRenderer.on("acct:action", (_, p) => cb(p)),');
    expect(read('preload-account-window.js')).toContain("contextBridge.exposeInMainWorld('acctAPI', {");
    for (const f of ['account-window.html', 'account-window.js', 'preload-account-window.js']) expect(ships(f), f).toBe(true);
    // the tint slider and the Windows z-order loops reach it, as they reach the bell's
    const wm = read('lib/windowManager.js');
    expect(wm).toContain('for (const w of [state.notifWindow, state.contextPickerWindow, state.transformsWindow, state.accountWindow]) {');
    expect(wm).toContain('state.notifWindow, state.transformsWindow, state.accountWindow]) {');
    expect(read('lib/appState.js')).toMatch(/accountWindow: null,/);
  });

  it('shows what it is sent, sets the photo through the element’s style, and relays each click', async () => {
    const page = read('account-window.html');
    document.body.innerHTML = page.slice(page.indexOf('<body>') + 6, page.indexOf('<script src="account-window.js">'));
    let render; const sent = [];
    window.acctAPI = { onRender: (cb) => { render = cb; }, action: (p) => sent.push(p), setHeight: vi.fn(), dismiss: vi.fn() };
    window.eval(read('account-window.js'));
    render({ html: mod.menuHTML({ name: 'Sami', email: 'sami@example.com', avatar_url: 'https://x.test/a.png' }, FREE) });
    const root = document.getElementById('acctRoot');
    const ph = root.querySelector('.acct-pop__photo');
    expect(ph.style.backgroundImage).toBe('url("https://x.test/a.png")');
    expect(window.acctAPI.setHeight).not.toHaveBeenCalledWith(0);
    root.querySelector('[data-acct="connect"]').click();
    root.querySelector('[data-plan-cta="pro"]').click();
    expect(sent).toEqual([{ action: 'go', to: 'connect' }, { action: 'plan', planCta: 'pro' }]);
    render({ html: mod.menuHTML({ name: 'Sami', email: 'sami@example.com' }, { ...PRO, billing: { ...PRO.billing, cancelAt: '2026-11-22T00:00:00Z' } }) });
    root.querySelector('[data-billing-portal]').click();
    expect(sent.at(-1)).toEqual({ action: 'plan', billingPortal: 'renew' });
  });

  it('its page: the bell’s glass recipe, and the menu’s own styles', () => {
    const page = read('account-window.html');
    expect(page.indexOf('<script src="platform-detect.js"></script>')).toBeLessThan(page.indexOf('<style>'));
    expect(page).toMatch(/#acctRoot\.acct-pop \{[\s\S]*?background: var\(--qm-glass-shade, rgba\(22,22,30,0\.5\)\);[\s\S]*?border-radius: 16px;/);
    expect(page).toContain('.platform-mac #acctRoot.acct-pop { background: transparent; border-radius: 0; }');
    expect(page).not.toMatch(/background: #1d1e24/);   // the solid panel it was
  });
});

describe('wired in', () => {
  it('imported by the overlay; its styles live in its window’s page, not the overlay’s', () => {
    expect(read('src/overlay/main.js')).toMatch(/import '\.\/account-menu\.js';/);
    expect(read('overlay.css')).not.toContain('34-account.css');
    expect(read('account-window.html')).toContain('.acct-pop__row {');
  });

  it('Share your year and Sign out are the same functions their own buttons use', () => {
    const ins = read('src/overlay/insights.js');
    expect(ins).toMatch(/export function shareYear\(\) \{\s*openShare\(_model \|\| buildInsightsModel\(\{ stats: getStats\(\), now: new Date\(\) \}\)\);/);
    expect(ins).toContain("document.querySelector('.qm-ins__share')?.addEventListener('click', shareYear);");
    expect(ins).toContain('window._qm_shareYear = shareYear;');
    const prof = read('src/overlay/profile.js');
    expect(prof).toMatch(/export async function signOut\(\) \{\s*if \(!await qmConfirm\(\{/);
    expect(prof).toContain("$('qmSignOut')?.addEventListener('click', signOut);");
    expect(prof).toContain('window._qm_signOut = signOut;');
    // the plan buttons on the Plans page and the menu's go through one function
    expect(prof).toContain('window._qm_planButton = planButton;');
    expect(prof).toContain("if (manage) { await planButton({ billingPortal: manage.dataset.billingPortal }); return; }");
    expect(prof).toContain('await planButton({ planCta: cta.dataset.planCta }, cta);');
  });
});
