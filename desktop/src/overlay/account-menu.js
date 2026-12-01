/* ══ ACCOUNT MENU: what the photo beside the bell opens (2026-10-23) ══ */
// You, your plan at a glance, two shortcuts, and your account: the design
// canvas's AcctMenu and AcctPlans boards. Every part is a door to something
// that already exists. The plan's button is profile.js's own (data-plan-cta,
// data-billing-portal, run by its planButton), so a plan change goes the one
// way it always goes (ADR 0029). The rows open Profile, Settings → Connect and
// the Insights share card. Nothing billable is decided or shown here that the
// server didn't send.
//
// The menu is a window of its own on the app's glass (ipc/accountWindow.js,
// account-window.html), as the bell's popup is, not a div in this page: a div
// can only imitate the glass, and it read as a solid panel over it. This page
// renders the menu and runs what is clicked; the window shows it and relays.
import { $, esc, escA } from './utils.js';
import { resetDayLabel } from '../shared/credits-state.js';
import { spendText } from './own-key.js';

const SHORT = { free: 'Free', byo: 'BYO', pro: 'Pro', max: 'Max' };

const ICON = {
  plug:  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7V2M15 7V2"/><path d="M6 7h12v4a6 6 0 0 1-12 0z"/><path d="M12 17v5"/></svg>',
  share: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>',
  user:  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  out:   '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
  chev:  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  gear:  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  help:  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
};

/**
 * The plan part, from what /api/subscription sends the Plans page. Free counts
 * the day (its two caps); Pro and Max count only premium credits (Auto answers
 * are unlimited); Bring Your Own shows what ran on the user's own key. The
 * button is the next step on that plan: Upgrade, Manage plan, Keep <plan>,
 * Update card after a declined renewal, or adding the key Bring Your Own
 * cannot work without. null when there is no subscription to read yet.
 */
export function planView(sub, { day = resetDayLabel } = {}) {
  if (!sub || !sub.plan) return null;
  const plans = sub.plans || {};
  const cur = plans[sub.plan] || {};
  const name = cur.name || sub.planName || sub.plan;
  const billing = sub.billing || {};
  const m = sub.meters || {};
  // A declined renewal: Stripe's card form is the one step, on any plan
  // (server/billingState.js keeps the paid plan until billing.graceEndsAt).
  const failed = !!(billing.hasSubscription && billing.paymentFailed);
  const updateCard = { label: 'Update card', primary: true, attrs: { 'data-billing-portal': 'card' } };
  if (sub.plan === 'free') {
    const pro = plans.pro || {};
    const forSale = billing.configured === false || !Array.isArray(billing.purchasable) || billing.purchasable.includes('pro');
    return {
      name, badge: 'Free', free: true,
      note: failed ? 'Last payment didn’t go through' : 'Resets at midnight UTC', ending: failed,
      meters: [
        { label: 'AI commands today', used: m.aiCommands?.used || 0, limit: m.aiCommands?.limit },
        { label: 'Dictation today', used: m.dictationMin?.used || 0, limit: m.dictationMin?.limit, unit: ' min' },
      ].filter((x) => x.limit != null),
      button: failed ? updateCard
        : forSale
          ? { label: `Upgrade to Pro${pro.price ? ` · $${pro.price}/mo` : ''}`, primary: true, attrs: { 'data-plan-cta': 'pro' } }
          : { label: 'See plans', act: 'plans' },
    };
  }
  const ends = billing.cancelAt ? day(billing.cancelAt) : null;
  const renews = !ends && billing.currentPeriodEnd ? day(billing.currentPeriodEnd) : null;
  const note = failed ? 'Payment failed' : ends ? `Ends ${ends}, then Free` : renews ? `Renews ${renews}` : '';
  const button = failed ? updateCard
    : ends && billing.hasSubscription
      ? { label: `Keep ${name}`, primary: true, attrs: { 'data-billing-portal': 'renew' } }
      : { label: 'Manage plan', act: 'plans' };
  const view = { name, badge: SHORT[sub.plan] || name, note, ending: !!ends || failed, meters: [], button };
  const failHint = failed ? `Update it${billing.graceEndsAt ? ` by ${day(billing.graceEndsAt)}` : ''} to keep ${name}.` : null;
  if (cur.ownKeyRequired) {
    const key = sub.ownKey || {};
    if (failed) return { ...view, hint: failHint };
    if (!key.provider) {
      return { ...view, line: { label: 'No AI key added', value: 'AI is paused', warn: true },
        hint: 'Bring Your Own runs on your own key.', button: { label: 'Add your key', primary: true, act: 'aimodel' } };
    }
    return { ...view, line: { label: 'AI on your own key this month', value: spendText(key.estCostUsd) || '$0.00' },
      hint: 'Billed by your key’s provider, not QuickMind.' };
  }
  const bd = sub.creditBreakdown;
  if (bd) view.meters.push({ label: 'Premium credits', used: bd.used || 0, limit: Math.max(bd.pool || 0, bd.available || 0) });
  view.hint = failHint || (ends ? 'Auto answers stay unlimited until then.' : 'Auto answers stay unlimited.');
  return view;
}

// Credits are fractional (a premium answer costs part of one): a tenth at most,
// as the Plans page counts them (profile.js _fmtNum), never 302.77.
const fmt = (n) => (Math.round((Number(n) || 0) * 10) / 10).toLocaleString();

function meterHTML({ label, used, limit, unit = '' }) {
  const frac = limit > 0 ? Math.min(1, used / limit) : 0;
  return `<div class="acct-pop__meter"><div class="acct-pop__meter-row"><span>${esc(label)}</span><em>${fmt(used)} of ${fmt(limit)}${unit}</em></div>`
    + `<div class="acct-pop__bar${frac >= 1 ? ' is-out' : ''}"><i style="width:${Math.round(frac * 100)}%"></i></div></div>`;
}

function planHTML(v) {
  if (!v) return '<div class="acct-pop__sec"><div class="acct-pop__loading">Loading your plan…</div></div>';
  const attrs = Object.entries(v.button.attrs || {}).map(([k, val]) => ` ${k}="${escA(val)}"`).join('');
  const act = v.button.act ? ` data-acct="${v.button.act}"` : '';
  return `<div class="acct-pop__sec">
    <div class="acct-pop__plan-h"><b>${esc(v.name)}</b>${v.note ? `<span${v.ending ? ' class="is-ending"' : ''}>${esc(v.note)}</span>` : ''}</div>
    ${(v.meters || []).map(meterHTML).join('')}
    ${v.line ? `<div class="acct-pop__meter"><div class="acct-pop__meter-row${v.line.warn ? ' is-warn' : ''}"><span>${esc(v.line.label)}</span><em>${esc(v.line.value)}</em></div></div>` : ''}
    ${v.hint ? `<div class="acct-pop__hint">${esc(v.hint)}</div>` : ''}
    <button type="button" class="acct-pop__btn${v.button.primary ? ' is-primary' : ''}"${attrs}${act}>${esc(v.button.label)}</button>
  </div>`;
}

function whoHTML(user, badge) {
  const email = (user && user.email) || '';
  // A name that is only the address again (an account that never set one)
  // shows as the address's first part, so the address is not read twice.
  const given = user && user.name && user.name !== email ? user.name : '';
  const name = given || email.split('@')[0] || '';
  const initials = name.split(' ').map((w) => w[0]).join('').toUpperCase().slice(0, 2) || '?';
  // The photo's address rides in a data attribute; the window sets it on the
  // element's style (account-window.js), never through a style attribute.
  const photo = user && user.avatar_url
    ? `<span class="acct-pop__photo" data-photo-url="${escA(String(user.avatar_url))}"></span>`
    : `<span class="acct-pop__photo">${esc(initials)}</span>`;
  return `<div class="acct-pop__sec acct-pop__who">${photo}
    <div class="acct-pop__id"><b>${esc(name)}</b><span>${esc(email)}</span></div>
    ${badge && badge.text ? `<span class="acct-pop__badge${badge.quiet ? ' is-free' : ''}">${esc(badge.text)}</span>` : ''}
  </div>`;
}

const LICENSE_LINE = {
  license_paused: 'Access is paused. Ask your admin.',
  license_ended: 'The license has ended. Ask your admin.',
  license_not_started: 'Access hasn’t started yet.',
};
// An admin is the one others ask: theirs says what happened, not whom to ask.
const ADMIN_LICENSE_LINE = {
  license_paused: 'Your organization’s access is paused.',
  license_ended: 'Your organization’s license has ended.',
  license_not_started: 'Your organization’s access hasn’t started yet.',
};

/**
 * A company's own app (ADR 0037): the company where QuickMind shows the plan.
 * Nobody in a company is billed, so there is no plan, meter or button to buy;
 * an admin gets the way to the company's people, and a license that stopped
 * says so. `me` is GET /api/enterprise/me through the app (null while it loads
 * or offline), `brand` the app's brand (lib/brand.js, window.qmBrand).
 */
export function companyView(me, brand = {}) {
  const ok = !!(me && me.ok !== false && (me.role || me.company));
  const role = ok ? (me.role === 'admin' ? 'admin' : 'member') : null;
  const lic = ok ? me.license : null;
  const stopped = !!(lic && lic.ok === false);
  let line = '';
  if (stopped) {
    line = role === 'admin'
      ? ADMIN_LICENSE_LINE[lic.reason] || 'Your organization’s access isn’t active.'
      : LICENSE_LINE[lic.reason] || 'Access isn’t active. Ask your admin.';
  }
  else if (role === 'admin' && me.seats) {
    const s = me.seats;
    line = `${s.members} of ${s.total} seats used${s.invited ? ` · ${s.invited} invited` : ''}`;
  } else if (role === 'member') line = 'Your organization manages this account.';
  return {
    name: (ok && me.company && me.company.name) || brand.name || '',
    logo: brand.logoDataUrl || null,
    role,
    badge: role === 'admin' ? { text: 'Admin' } : role === 'member' ? { text: 'Member', quiet: true } : null,
    line,
    warn: stopped,
    // The server refuses the people page while the license is off.
    manage: role === 'admin' && !stopped,
  };
}

function companyHTML(c) {
  const logo = c.logo ? `<img class="acct-pop__logo" src="${escA(c.logo)}" alt="">` : '';
  return `<div class="acct-pop__sec">
    <div class="acct-pop__org">${logo}<div class="acct-pop__org-id"><b>${esc(c.name)}</b>${c.line ? `<span${c.warn ? ' class="is-warn"' : ''}>${esc(c.line)}</span>` : ''}</div></div>
    ${c.manage ? '<button type="button" class="acct-pop__btn" data-acct="org">Manage people</button>' : ''}
  </div>`;
}

// A tag (a plan the row needs) takes the arrow's place, so the label keeps one line.
const row = (act, icon, label, { chevron = false, tag = '' } = {}) =>
  `<button type="button" class="acct-pop__row" data-acct="${act}">${ICON[icon]}<span class="acct-pop__label">${esc(label)}</span>${tag ? `<span class="acct-pop__tag">${esc(tag)}</span>` : chevron ? `<span class="acct-pop__chev">${ICON.chev}</span>` : ''}</button>`;

/**
 * The whole menu for a user and a subscription (either may still be loading).
 * `company` (companyView) makes it a company's menu: the company instead of
 * the plan, Settings and Help instead of QuickMind's two shortcuts.
 */
export function menuHTML(user, sub, company = null) {
  if (company) {
    return whoHTML(user, company.badge) + companyHTML(company)
      + `<div class="acct-pop__rows">${row('settings', 'gear', 'Settings', { chevron: true })}${row('help', 'help', 'Help', { chevron: true })}</div>`
      + `<div class="acct-pop__rows">${row('account', 'user', 'Manage account')}${row('signout', 'out', 'Sign out')}</div>`;
  }
  const v = planView(sub);
  // Claude & ChatGPT is Pro, Max and Bring Your Own (plans[].aiApps); Free sees the tag.
  const cur = (sub && sub.plans && sub.plans[sub.plan]) || {};
  const locked = !!sub && (cur.aiApps === false || (cur.aiApps === undefined && sub.plan === 'free'));
  return whoHTML(user, v ? { text: v.badge, quiet: !!v.free } : null) + planHTML(v)
    + `<div class="acct-pop__rows">${row('connect', 'plug', 'Use QuickMind in Claude & ChatGPT', { chevron: true, tag: locked ? 'Pro' : '' })}${row('share', 'share', 'Share your year', { chevron: true })}</div>`
    + `<div class="acct-pop__rows">${row('account', 'user', 'Manage account')}${row('signout', 'out', 'Sign out')}</div>`;
}

// ── Open, close, act ──
let _open = false, _user = null, _me = null;
// A company's own app (ADR 0037): the brand the session preload exposes.
const _brand = () => (window.qmBrand && typeof window.qmBrand.get === 'function' && window.qmBrand.get()) || { enterprise: false };

function _button() { return $('topbarProfile'); }
const _api = () => window.electronAPI || {};

export function closeAccountMenu() {
  const was = _open;
  _open = false;
  _button()?.setAttribute('aria-expanded', 'false');
  if (was) { try { _api().accountMenuClose?.(); } catch { /* already gone */ } }
}

// Open or re-render the window under the photo, with what is known now.
function _render() {
  const btn = _button();
  if (!_open || !btn) return;
  const r = btn.getBoundingClientRect();
  try {
    _api().accountMenuRender?.({
      anchorRel: { x: r.left, y: r.top, width: r.width, height: r.height },
      html: _brand().enterprise
        ? menuHTML(_user, null, companyView(_me, _brand()))
        : menuHTML(_user, window.__qmPlan || null),
    });
  } catch { /* no window to show it in */ }
}

export async function openAccountMenu() {
  const btn = _button();
  if (!btn) return;
  _open = true;
  btn.setAttribute('aria-expanded', 'true');
  _render();   // at once, from what is already known
  if (_brand().enterprise) {
    // A company's people have no plan to read: who they are in the company.
    const [user, me] = await Promise.all([
      Promise.resolve().then(() => _api().getAuthUser?.()).catch(() => null),
      Promise.resolve().then(() => _api().entMe?.()).catch(() => null),
    ]);
    if (user) _user = user;
    if (me && me.ok) _me = me;
    _render();
    return;
  }
  // Then fresh: the photo may have changed, and usage moves all day.
  const [user, sub] = await Promise.all([
    Promise.resolve().then(() => _api().getAuthUser?.()).catch(() => null),
    Promise.resolve().then(() => _api().getSubscription?.()).catch(() => null),
  ]);
  if (user) _user = user;
  const fresh = sub && (sub.subscription || sub);
  // The Plans page caches the same object for profile.js's plan buttons.
  if (fresh && fresh.plan) window.__qmPlan = fresh;
  _render();   // nothing, if it was closed meanwhile
}

function _go(act) {
  const show = (view) => { if (typeof window._qm_switchView === 'function') window._qm_switchView(view); };
  const tab = (sel) => document.querySelector(sel)?.click();
  switch (act) {
    case 'plans':   show('profileView'); tab('[data-acc-tab="subscription"]'); break;
    case 'account': show('profileView'); tab('[data-acc-tab="profile"]'); break;
    case 'aimodel': show('settingsView'); tab('[data-settings-tab="aimodel"]'); break;
    case 'connect':
      show('settingsView'); tab('[data-settings-tab="connect"]');
      setTimeout(() => { $('aiAppsSection')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 120);
      break;
    case 'share':   window._qm_shareYear?.(); break;
    // A company's menu (ADR 0037).
    case 'org':      show('adminPeopleView'); break;
    case 'settings': show('settingsView'); break;
    case 'help':     show('helpView'); break;
    case 'signout': window._qm_signOut?.(); break;
  }
}

/** A click in the menu's window, relayed here: the menu closes, and it runs. */
export function onMenuAction(p) {
  if (!p || !p.action) return;
  closeAccountMenu();
  if (p.action === 'go') _go(p.to);
  // The plan's button runs as it does on the Plans page (profile.js planButton).
  else if (p.action === 'plan') window._qm_planButton?.({ planCta: p.planCta, billingPortal: p.billingPortal });
}

// ── Wiring ──
_button()?.addEventListener('click', () => {
  if (_open) closeAccountMenu(); else openAccountMenu();
});
window.electronAPI?.onAccountMenuAction?.(onMenuAction);
// It went by itself: a click outside QuickMind, or the window hid.
window.electronAPI?.onAccountMenuClosed?.(() => {
  _open = false;
  _button()?.setAttribute('aria-expanded', 'false');
});
// A press anywhere else in the app closes it (a click in the menu's window
// never reaches this page), and so do Escape and a resize, which would leave it
// hanging away from the photo. Capture phase, as the bell's: a control that
// stops its click still counts as away.
document.addEventListener('pointerdown', (e) => {
  if (!_open) return;
  const btn = _button();
  if (btn && btn.contains(e.target)) return;   // the photo toggles itself
  closeAccountMenu();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && _open) closeAccountMenu(); });
window.addEventListener('resize', () => { if (_open) closeAccountMenu(); });
