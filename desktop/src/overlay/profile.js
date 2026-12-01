/* ══ PROFILE / ACCOUNT ══ */
import { qmConfirm } from './dialog.js';
import { $, esc, showOk, showErr } from './utils.js';
// The two-step QR is drawn HERE from the otpauth:// URI, not taken from the
// auth server: GoTrue's `qr_code` field has changed shape across versions
// (raw SVG, XML-prefixed SVG, data URL) and the first build guessed wrong and
// showed nothing. The URI is the one stable thing, and it is what the QR
// encodes anyway.
import QRCode from 'qrcode';
// The plan cards' feature lines, computed from the plan table the API sends
// so a card promises exactly what planGate enforces (shared/plan-copy.js).
import { planFeatures, planFeaturesRelativeTo, planFeaturesOwnKey } from '../shared/plan-copy.js';
// The own-key usage row, from the Settings → AI Model module (ADR 0022).
import { ownKeyUsageRow } from './own-key.js';
// When the card offers credit packs at all (under 80% it doesn't): shared/credits-state.js
import { creditState, resetDayLabel } from '../shared/credits-state.js';
// What the Billing page says in each state a subscription can be in.
import { billingView } from './billing-view.js';

const CHECK_SVG = '<span class="qm-plan-card__check"><svg width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M2.5 7.5L5.5 10.5L11.5 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
function renderPlanFeatures(plans) {
  if (!plans || !plans.free || !plans.pro) return; // an older API: the static lines in overlay.html stand
  const lines = { free: planFeatures(plans.free), pro: planFeatures(plans.pro), max: planFeaturesRelativeTo(plans.max, plans.pro) };
  // Bring Your Own (ADR 0022): the wide card under the three. An API without
  // the plan has no price for it, so the card is not offered at all.
  const byoCard = document.querySelector('.qm-plan-card[data-plan="byo"]');
  if (byoCard) byoCard.hidden = !plans.byo;
  if (plans.byo) lines.byo = planFeaturesOwnKey(plans.byo, plans.pro);
  for (const [key, list] of Object.entries(lines)) {
    // The price too — it is the server's number (config.js PLANS, env-tunable),
    // and a card that says $25 over a Stripe price of $20 is a refund request.
    const priceEl = document.querySelector(`.qm-plan-card[data-plan="${key}"] .qm-plan-card__price`);
    const price = plans[key] && Number(plans[key].price);
    if (priceEl && Number.isFinite(price)) priceEl.textContent = `$${Number.isInteger(price) ? price : price.toFixed(2)}`;
    const box = document.querySelector(`.qm-plan-card[data-plan="${key}"] .qm-plan-card__features`);
    if (!box || !list.length) continue;
    box.textContent = '';
    for (const text of list) {
      const row = document.createElement('div');
      row.className = 'qm-plan-card__feature';
      row.innerHTML = CHECK_SVG;
      row.appendChild(document.createTextNode(text));
      box.appendChild(row);
    }
  }
}

const ACC_TABS = { profile: 'qmAccProfile', subscription: 'qmAccSubscription', billing: 'qmAccBilling' };
const ACC_TITLES = { profile: 'Profile', subscription: 'Subscription', billing: 'Billing' };

function setAvatar(el, avatarUrl, initials) {
  if (!el) return;
  if (avatarUrl) {
    el.textContent = '';
    el.style.backgroundImage = `url(${avatarUrl})`;
    el.style.backgroundSize = 'cover';
    el.style.backgroundPosition = 'center';
  } else {
    el.style.backgroundImage = '';
    el.textContent = (initials || '?').toUpperCase();
  }
}

// Tab switching
document.querySelectorAll('[data-acc-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.accTab;
    document.querySelectorAll('.qm-account .qm-rail-item').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    document.querySelectorAll('.qm-account__panel').forEach(p => p.classList.remove('is-active'));
    const panel = $(ACC_TABS[tab]);
    if (panel) panel.classList.add('is-active');
    const titleEl = $('qmAccTitle');
    if (titleEl) titleEl.textContent = ACC_TITLES[tab] || tab;
    if (tab === 'subscription' || tab === 'billing') loadSubscription();
  });
});

// ── Subscription panel (real data) ───────────────────────────────────────────
// The renderer's single source of truth for the user's plan. Cached on
// window.__qmPlan so the Free-tier gates (model lock, create limits) can read it
// synchronously without another round trip; refreshed each time the tab opens.
function _fmtNum(n) { return (Math.round(n * 10) / 10).toLocaleString(); }

// softMax: for UNLIMITED meters (no hard cap), the bar grows against this soft
// visual reference so it starts empty at 0 and fills gradually with real usage
// (it never claims a limit — the label still says "unlimited").
function _meterHTML(label, used, limit, unit, color, softMax) {
  const unlimited = limit == null;
  let pct;
  if (unlimited) {
    pct = (used > 0 && softMax) ? Math.min(92, (used / softMax) * 100) : 0;
  } else {
    pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;   // empty at 0 usage
  }
  const value = unlimited
    ? `${_fmtNum(used)} ${unit} &middot; unlimited`
    : `${_fmtNum(used)} / ${_fmtNum(limit)} ${unit}`;
  const over = !unlimited && used >= limit;
  const fill = over ? '#f87171' : color;   // over-limit always reads red
  return `<div class="qm-meter">
    <div class="qm-meter__head">
      <span class="qm-meter__label">${label}</span>
      <span class="qm-meter__value"${over ? ' style="color:#f87171"' : ''}>${value}</span>
    </div>
    <div class="qm-meter__track"><div class="qm-meter__fill" style="width:${pct}%;background:${fill}"></div></div>
  </div>`;
}

// One row of the Bring Your Own usage box: a label and what was used.
function _rowHTML(label, valueText) {
  return `<div class="qm-ok-use"><span class="qm-ok-use__name">${label}</span><span class="qm-ok-use__value">${valueText}</span></div>`;
}

// A label + value with NO bar — used for unlimited metrics (e.g. Max connected apps).
function _simpleLineHTML(label, valueText) {
  return `<div class="qm-meter">
    <div class="qm-meter__head">
      <span class="qm-meter__label">${label}</span>
      <span class="qm-meter__value">${valueText}</span>
    </div>
  </div>`;
}

// The unified credit bar: one stacked track whose coloured segments (Commands,
// Dictation, Memory, Meetings) show what's consuming the shared monthly pool,
// plus a legend.
//
// ── PACKS ONLY WHEN THEY MATTER ─────────────────────────────────────────────
// Three pack buttons used to sit under the bar for everyone, at 21% used as
// much as at 99%, and read as an upsell. Now (shared/credits-state.js):
//   ok    < 80%   the bar, the legend, what credits are for, the reset day
//   near  80–99%  one amber line and an "Add credits" link that opens the packs
//   out   100%    one red line, packs already open, Max offered beside them
function _creditBarHTML(bd, colors, topups, { resetsAt, plan } = {}) {
  const pool = bd.pool || 0;
  const used = bd.used || 0;
  // Bought credits extend the month's allowance: the bar is scaled to what the
  // user may actually reach (pool + carried-in top-ups), so buying a pack
  // visibly makes room instead of leaving the bar pinned at "full".
  const balance = Math.max(0, bd.topupBalance || 0);
  const available = Math.max(pool, bd.available || pool);
  const { state, frac } = creditState({ used, available });
  const resetDay = resetDayLabel(resetsAt);
  const w = c => (available > 0 ? Math.min(100, (c / available) * 100) : 0);
  const segs = (bd.categories || []).map(cat => {
    const width = w(cat.used || 0);
    const bg = state === 'out' ? '#f87171' : (colors[cat.key] || '#3b82f6');
    return width > 0
      ? `<div style="width:${width}%;height:100%;background:${bg};" title="${cat.label}: ${_fmtNum(cat.used || 0)}"></div>`
      : '';
  }).join('');
  const legend = (bd.categories || []).map(cat =>
    `<span style="display:inline-flex;align-items:center;gap:7px;font-size:12px;color:rgba(255,255,255,0.72);">
       <span style="width:9px;height:9px;border-radius:3px;background:${colors[cat.key] || '#3b82f6'};display:inline-block;flex-shrink:0;"></span>
       ${cat.label}<span style="color:rgba(255,255,255,0.4);font-variant-numeric:tabular-nums;">${_fmtNum(cat.used || 0)}</span>
     </span>`).join('');

  // Packs (one-off, paid plans, only when the server has a Stripe price for them).
  const packs = (topups && topups.available && Array.isArray(topups.packs)) ? topups.packs : [];
  const maxOffer = state === 'out' && plan === 'pro';
  const packTiles = packs.map((p, i) => `
    <button data-topup-pack="${p.key}" title="${_fmtNum(p.credits)} credits for $${p.usd}"
      style="text-align:left;display:grid;gap:2px;padding:11px 12px;border-radius:12px;cursor:pointer;font:inherit;color:#f0f2f8;
             background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.14);position:relative;">
      ${i === packs.length - 1 && packs.length > 1 ? '<span style="position:absolute;top:8px;right:10px;font-size:9.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#b7f7cd;">Best value</span>' : ''}
      <b style="font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;">+${_fmtNum(p.credits)}</b>
      <span style="font-size:12px;color:rgba(255,255,255,0.55);">$${p.usd} · never expire</span>
    </button>`).join('');
  const packsBlock = (packs.length || maxOffer) ? `
    <div data-credit-packs style="display:grid;gap:10px;margin-top:12px;"${state === 'out' ? '' : ' hidden'}>
      ${packs.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;">${packTiles}</div>` : ''}
      ${maxOffer ? `<div><button class="qm-btn-ghost" data-plan-cta="max" style="padding:7px 12px;font-size:12.5px;">Switch to Max · twice the monthly credits</button></div>` : ''}
    </div>` : '';

  // The one line under the legend.
  const until = resetDay ? ` until ${resetDay}` : '';
  let line;
  if (state === 'out') {
    line = `<div role="status" style="display:flex;align-items:center;gap:10px;margin-top:14px;padding:9px 12px;border-radius:10px;font-size:12.5px;color:rgba(255,255,255,0.82);background:rgba(248,113,113,0.08);border:1px solid rgba(248,113,113,0.28);">
      <span style="width:7px;height:7px;border-radius:50%;background:#f87171;flex:0 0 auto;"></span>
      <span style="flex:1;min-width:0;">You’ve used all your premium credits. Auto answers stay unlimited${until}.</span></div>`;
  } else if (state === 'near') {
    line = `<div role="status" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px;padding:9px 12px;border-radius:10px;font-size:12.5px;color:rgba(255,255,255,0.78);background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.22);">
      <span style="width:7px;height:7px;border-radius:50%;background:#f59e0b;flex:0 0 auto;"></span>
      <span style="flex:1 1 220px;min-width:0;">${Math.floor(frac * 100)}% of this month’s premium credits used. Auto answers stay unlimited.</span>
      ${packs.length ? '<button data-credits-toggle style="background:none;border:0;padding:0;font:inherit;font-weight:500;color:#8fb4ff;cursor:pointer;">Add credits</button>' : ''}</div>`;
  } else {
    line = `<p style="margin:12px 0 0;font-size:12px;color:rgba(255,255,255,0.5);">Used when you pick Claude, GPT or Gemini yourself. Auto is always included.${resetDay ? ` Resets ${resetDay}.` : ''}</p>`;
  }
  const bought = balance > 0
    ? `<p style="margin:8px 0 0;font-size:12px;color:rgba(255,255,255,0.5);"><b style="color:rgba(255,255,255,0.85);font-weight:600;">${_fmtNum(balance)}</b> bought credits left · never expire</p>`
    : '';

  return `<div class="qm-meter">
    <div class="qm-meter__head">
      <span class="qm-meter__label">Premium credits</span>
      <span class="qm-meter__value"${state === 'out' ? ' style="color:#f87171"' : ''}>${_fmtNum(used)} / ${_fmtNum(pool)}${balance > 0 ? ` <span style="color:rgba(255,255,255,0.45);">+${_fmtNum(balance)} bought</span>` : ''}</span>
    </div>
    <div class="qm-meter__track" style="display:flex;">${segs}</div>
    <div style="display:flex;flex-wrap:wrap;gap:16px;margin-top:12px;">${legend}</div>
    ${line}
    ${bought}
    ${packsBlock}
  </div>`;
}

// The Billing page, from billingView's answer.
let _billSeq = 0;
function _renderBilling(v) {
  const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  set('qmBillPlan', v.plan);
  const status = $('qmBillStatus');
  if (status) { status.textContent = v.status; status.classList.toggle('is-warn', v.warn); }
  const manage = $('qmBillManage');
  if (manage) {
    manage.style.display = v.manage ? '' : 'none';
    manage.textContent = v.manageLabel;
    manage.dataset.billingPortal = v.manageFlow;
  }
  const footer = $('qmBillFooter');
  if (footer) footer.hidden = !v.footer;
  set('qmBillingEmail', v.email);
  set('qmBillEmailSub', v.emailSub);
  const cardRow = $('qmBillCardRow');
  if (cardRow) cardRow.hidden = v.card == null;
  set('qmBillCard', v.card || '—');
  set('qmBillRenewLabel', v.renewLabel);
  set('qmBillRenew', v.renew);
  set('qmBillRenewSub', v.renewSub);
}

export async function loadSubscription() {
  const metersEl = $('qmSubMeters');
  try {
    const res = await window.electronAPI.getSubscription();
    const sub = res && (res.subscription || res);
    if (!sub || !sub.plan) throw new Error('no subscription');
    window.__qmPlan = sub;   // cache for gates elsewhere
    document.dispatchEvent(new CustomEvent('qm-plan-loaded', { detail: sub }));

    const isFree = sub.plan === 'free';
    // A cancelled paid plan runs to the end of its period, then Free.
    const endsDay = !isFree && sub.billing && sub.billing.cancelAt ? resetDayLabel(sub.billing.cancelAt) : null;
    // A declined renewal: the plan stays while Stripe retries the card, until
    // graceEndsAt, then Free until it is paid (server/billingState.js).
    const failed = !!(sub.billing && sub.billing.hasSubscription && sub.billing.paymentFailed);
    const graceDay = failed && !isFree && sub.billing.graceEndsAt ? resetDayLabel(sub.billing.graceEndsAt) : null;
    // Banner
    const nameEl = $('qmSubPlanName'), metaEl = $('qmSubMeta');
    if (nameEl) nameEl.textContent = `QuickMind ${sub.planName || sub.plan}`;
    if (metaEl) metaEl.textContent = failed
      ? (isFree ? 'Free plan · your last payment didn’t go through' : `Payment failed · update your card${graceDay ? ` by ${graceDay}` : ''}`)
      : isFree ? 'Free plan · limits reset daily at midnight UTC'
        : endsDay ? `Ends ${endsDay} · then Free` : `$${sub.price}/month`;
    const headEl = $('qmSubPeriodHeading');
    if (headEl) headEl.textContent = isFree ? 'Today' : 'This billing period';
    // Banner actions + note: a paying customer gets "Manage subscription" (Stripe
    // Customer Portal), "Keep <plan>" once cancelled (the portal's Renew), or
    // "Update card" (the portal's card form) after a declined renewal; copy
    // reflects whether billing is live on the server.
    const actionsEl = $('qmSubActions');
    if (actionsEl) actionsEl.innerHTML = (sub.billing && sub.billing.hasSubscription)
      ? (failed
        ? '<button class="qm-btn-primary" data-billing-portal="card">Update card</button>'
        : endsDay
          ? `<button class="qm-btn-ghost" data-billing-portal="renew">Keep ${esc(sub.planName || sub.plan)}</button>`
          : '<button class="qm-btn-ghost" data-billing-portal>Manage subscription</button>')
      : '';
    const noteEl = $('qmSubNote');
    if (noteEl) noteEl.textContent = (sub.billing && sub.billing.configured === false)
      ? 'Billing isn’t live yet — plan changes are managed manually during the beta.'
      : 'Secure checkout by Stripe. Manage or cancel anytime.';

    // ── Billing tab (billing-view.js) ─────────────────────────────────────────
    // Drawn at once from the subscription, then again with Stripe's own facts:
    // the card, the price and next charge it really bills, the receipt email.
    // Those are asked for only when there is a subscription, and an answer
    // that arrives after a newer load is dropped.
    const seq = ++_billSeq;
    let accountEmail = null;
    try { const u = await window.electronAPI.getAuthUser(); accountEmail = (u && u.email) || null; } catch {}
    _renderBilling(billingView(sub, null, { accountEmail }));
    if (sub.billing && sub.billing.hasSubscription && window.electronAPI.getBillingDetails) {
      window.electronAPI.getBillingDetails()
        .then((details) => { if (seq === _billSeq) _renderBilling(billingView(sub, details, { accountEmail })); })
        .catch(() => { /* the page keeps what it shows */ });
    }

    // One distinct hue per category (all readable on the dark card).
    const C = { command: '#3b82f6', dictation: '#10b981', memory: '#f59e0b', meetings: '#8b5cf6', apps: '#ec4899' };
    const m = sub.meters || {};
    let html = '';
    // Bring Your Own (ADR 0022): no credit pool and no daily caps, so the box is
    // what was used, as rows — the key's spend first, billed by its provider.
    const curPlan = (sub.plans && sub.plans[sub.plan]) || {};
    const ca = m.connectedApps;
    if (curPlan.ownKeyRequired) {
      html += ownKeyUsageRow(sub.ownKey, { required: true });
      html += _rowHTML('Dictation', `${_fmtNum(m.dictationMin?.used || 0)} minutes`);
      html += _rowHTML('Meetings', `${_fmtNum(m.meetings?.used || 0)} recorded`);
      if (ca) html += _rowHTML('Connected apps', `${_fmtNum(ca.used || 0)} connected`);
    } else if (sub.creditBreakdown) {
      // A Pro or Max key in use this period: its spend sits over the credits,
      // which it does not touch.
      html += ownKeyUsageRow(sub.ownKey);
      // Paid: ONE shared credit pool → a single stacked bar (Commands → Dictation
      // → Memory → Meetings), colour-coded, with a legend below.
      html += _creditBarHTML(sub.creditBreakdown, C, sub.topups, { resetsAt: sub.billing && sub.billing.currentPeriodEnd, plan: sub.plan });
    } else {
      // Free: per-category daily caps (no shared pool). softMax only affects
      // unlimited meters (none here, all Free meters are capped).
      html += _meterHTML('AI commands', m.aiCommands?.used || 0, m.aiCommands?.limit, 'commands', C.command, 300);
      html += _meterHTML('Dictation', m.dictationMin?.used || 0, m.dictationMin?.limit, 'min', C.dictation, 300);
      html += _meterHTML('Meetings', m.meetings?.used || 0, m.meetings?.limit, 'meetings', C.meetings, 30);
    }
    // Connected apps — a bar when the plan caps them (Free 1, Pro 20); on Max
    // (unlimited) show just the count with no bar.
    if (ca && !curPlan.ownKeyRequired) {
      html += ca.limit != null
        ? _meterHTML('Connected apps', ca.used || 0, ca.limit, 'apps', C.apps)
        : _simpleLineHTML('Connected apps', `${_fmtNum(ca.used || 0)} connected`);
    }
    if (metersEl) {
      metersEl.innerHTML = html;
      metersEl.classList.toggle('qm-usage--rows', !!curPlan.ownKeyRequired);
    }

    // Highlight the current plan (its CURRENT badge marks it — no CTA button on it).
    // Other cards read Upgrade/Downgrade relative to the current tier's rank.
    const RANK = _PLAN_RANK;
    const curRank = RANK[sub.plan] ?? 0;
    renderPlanFeatures(sub.plans);
    document.querySelectorAll('.qm-plan-card[data-plan]').forEach(card => {
      const isCurrent = card.dataset.plan === sub.plan;
      card.classList.toggle('qm-plan-card--highlight', isCurrent);
      const badge = card.querySelector('[data-current-badge]');
      if (badge) badge.hidden = !isCurrent;
      const cta = card.querySelector('[data-plan-cta]');
      const ctaWrap = cta ? cta.closest('.qm-plan-card__cta') : null;
      if (isCurrent) {
        if (ctaWrap) ctaWrap.style.display = 'none';   // active plan → no button
      } else if (cta) {
        if (ctaWrap) ctaWrap.style.display = '';
        cta.disabled = false;
        const isDown = (RANK[card.dataset.plan] ?? 0) < curRank;
        cta.textContent = isDown ? 'Downgrade' : 'Upgrade';
        // Downgrade = subtle ghost (like the Free card); Upgrade = primary blue.
        cta.classList.toggle('qm-btn-ghost', isDown);
        cta.classList.toggle('qm-btn-primary', !isDown);
        // A paid plan with no Stripe price can't be bought: say so, not a dead end.
        const forSale = card.dataset.plan === 'free' || !sub.billing || sub.billing.configured === false
          || !Array.isArray(sub.billing.purchasable) || sub.billing.purchasable.includes(card.dataset.plan);
        if (!forSale) { cta.textContent = 'Not available yet'; cta.disabled = true; }
        // Cancelled: Free is where the plan goes, the day it ends.
        else if (card.dataset.plan === 'free' && endsDay) { cta.textContent = `From ${endsDay}`; cta.disabled = true; }
      }
    });
  } catch (e) {
    if (metersEl) metersEl.innerHTML = '<div class="qm-meter"><div class="qm-meter__head"><span class="qm-meter__label">Couldn’t load usage. Check your connection.</span></div></div>';
    console.error('[SUBSCRIPTION] Load error:', e);
  }
}

// Plan-change CTAs → the server, which picks the way (_changePlan). The
// Manage / Keep button opens the Customer Portal. (Delegated so it covers
// cards re-rendered on each load.)
const _PLAN_RANK = { free: 0, byo: 1, pro: 2, max: 3 };
document.addEventListener('click', async (e) => {
  // "Add a key" on Bring Your Own's usage box → Settings → AI Model.
  const openView = e.target.closest('[data-open-view]');
  if (openView && typeof window._qm_switchView === 'function') { window._qm_switchView(openView.dataset.openView); return; }
  const manage = e.target.closest('[data-billing-portal]');
  if (manage) { await planButton({ billingPortal: manage.dataset.billingPortal }); return; }
  // "Add credits" on the 80% notice opens (or closes) the packs in place.
  const toggle = e.target.closest('[data-credits-toggle]');
  if (toggle) {
    const packsEl = toggle.closest('.qm-meter')?.querySelector('[data-credit-packs]');
    if (packsEl) { packsEl.hidden = !packsEl.hidden; toggle.textContent = packsEl.hidden ? 'Add credits' : 'Hide'; }
    return;
  }
  // Credit pack → one-off Checkout in the browser. The webhook records the
  // purchase; the next Subscription load shows the new balance.
  const packBtn = e.target.closest('[data-topup-pack]');
  if (packBtn) {
    if (packBtn.disabled) return;
    // innerHTML, not textContent: a pack tile holds its own markup (credits,
    // price, "Best value"), and restoring plain text would flatten it.
    const prev = packBtn.innerHTML; packBtn.disabled = true; packBtn.textContent = 'Opening…';
    try {
      const r = await window.electronAPI.startTopup(packBtn.dataset.topupPack);
      if (!r || !r.ok) showErr((r && r.error) || 'Could not start checkout.');
      else showOk('Opened checkout in your browser — finish there, then come back.');
    } catch (err) { showErr(err.message || 'Billing error.'); }
    finally { packBtn.disabled = false; packBtn.innerHTML = prev; }
    return;
  }
  const cta = e.target.closest('[data-plan-cta]');
  if (!cta || cta.disabled) return;
  await planButton({ planCta: cta.dataset.planCta }, cta);
});

/**
 * What a plan button does: Manage / Keep opens the Customer Portal, and a plan
 * goes to the server, which picks the way (_changePlan). The buttons on this
 * page call it from the handler above; the account menu's (account-menu.js)
 * call it through window._qm_planButton, since that menu is a window of its
 * own and its clicks never reach this document. `cta`, when there is one,
 * says "Opening…" while it waits.
 */
const _PORTAL_OK = {
  renew: 'Opened Stripe in your browser — choose Renew to keep your plan.',
  card:  'Opened Stripe in your browser — update your card there.',
};
async function planButton({ planCta, billingPortal } = {}, cta = null) {
  if (billingPortal != null) {
    // "card" opens Stripe on its card form: a declined renewal's one step.
    await _openPortal(_PORTAL_OK[billingPortal], billingPortal === 'card' ? 'card' : undefined);
    return;
  }
  if (!planCta) return;
  const sub = window.__qmPlan;
  if (sub && sub.billing && sub.billing.configured === false) {
    showOk("Billing isn’t live yet — plan changes are handled manually during the beta.");
    return;
  }
  await _changePlan(planCta, cta);
}

// Every plan card asks the server, which knows what is behind the plan (a
// Stripe subscription, or a plan from the beta that nothing is billed for)
// and picks the way (server/planChange.js): Stripe's cancel or switch page, a
// new Checkout, or Free at once for a plan nothing is billed for, once the
// user agrees here. Before this, a subscriber's Downgrade opened the portal's
// home page and everyone else's opened a portal with nothing in it.
const _OPENED = {
  cancel:   'Opened Stripe in your browser — confirm the cancellation there.',
  switch:   'Opened Stripe in your browser — confirm the change there.',
  checkout: 'Opened checkout in your browser — finish there, then return.',
  portal:   'Opened your billing portal in the browser.',
};
async function _changePlan(target, cta) {
  const sub = window.__qmPlan || {};
  const planName = (key) => (sub.plans && sub.plans[key] && sub.plans[key].name) || key;
  const prev = cta ? cta.textContent : '';
  if (cta) { cta.disabled = true; cta.textContent = 'Opening…'; }
  try {
    let r = await window.electronAPI.changePlan(target);
    if (r && !r.ok && r.code === 'confirm_now') {
      const from = planName(r.plan || sub.plan);
      const agreed = await qmConfirm({
        title: 'Move to Free now?',
        body: `Nothing is billed for your ${from} plan, so there’s no subscription to cancel. Moving to Free applies right away, and getting ${from} back means subscribing.`,
        confirmText: 'Move to Free',
        danger: true,
        icon: 'alert',
      });
      if (!agreed) return;
      r = await window.electronAPI.changePlan(target, true);
    }
    if (!r || !r.ok) { showErr((r && r.error) || 'Could not change your plan.'); return; }
    if (r.opened) {
      const ending = r.way === 'portal' && sub.billing && sub.billing.cancelAt;
      showOk(ending ? 'Opened Stripe in your browser — renew your plan there, then switch.' : (_OPENED[r.way] || _OPENED.portal));
    } else if (r.endsAt) {
      showOk(`Your plan already ends on ${resetDayLabel(r.endsAt)}. You move to Free then.`);
    } else if (r.plan) {
      showOk(`You’re on ${planName(r.plan)} now.`);
      await loadSubscription();
    }
  } catch (err) { showErr(err.message || 'Billing error.'); }
  finally {
    if (cta) {
      cta.disabled = false;
      if (cta.textContent === 'Opening…') cta.textContent = prev;
    }
  }
}

async function _openPortal(okText, flow) {
  try {
    const r = await window.electronAPI.openBillingPortal(flow);
    if (!r || !r.ok) showErr((r && r.error) || 'Could not open billing. Add a plan first.');
    else showOk(okText || 'Opened your billing portal in the browser.');
  } catch (err) { showErr(err.message || 'Billing error.'); }
}

// Load profile
export async function loadProfile() {
  try {
    const user = await window.electronAPI.getAuthUser();
    if (!user) return;
    const name = user.name || '';
    const email = user.email || '';
    const parts = name.split(' ');
    const first = parts[0] || '';
    const last = parts.slice(1).join(' ') || '';
    const initials = (first[0] || '') + (last[0] || first[1] || '');

    const avatarEl = $('qmProfileAvatar');
    const nameEl = $('qmProfileName');
    const emailEl = $('qmProfileEmail');
    const firstEl = $('qmProfileFirstName');
    const lastEl = $('qmProfileLastName');
    const emailInput = $('qmProfileEmailInput');

    setAvatar(avatarEl, user.avatar_url, initials);
    // And the photo in the top bar
    setAvatar($('profileAvatarSmall'), user.avatar_url, initials);
    if (nameEl) nameEl.textContent = name || 'Unknown';
    if (emailEl) emailEl.textContent = email;
    if (firstEl) firstEl.value = first;
    if (lastEl) lastEl.value = last;
    if (emailInput) emailInput.value = email;
  } catch (e) {
    console.error('[PROFILE] Load error:', e);
  }
  refreshMfaRow();
}

// Save profile
$('qmSaveProfile')?.addEventListener('click', async () => {
  const first = ($('qmProfileFirstName')?.value || '').trim();
  const last = ($('qmProfileLastName')?.value || '').trim();
  const name = [first, last].filter(Boolean).join(' ');
  if (!name) { showErr('Please enter your name.'); return; }

  const btn = $('qmSaveProfile');
  btn.disabled = true; btn.textContent = 'Saving\u2026';
  try {
    await window.electronAPI.updateProfile({ name });
    $('qmProfileName').textContent = name;
    const initials = (first[0] || '') + (last[0] || first[1] || '');
    // Preserve photo if set, otherwise show initials
    const currentUser = await window.electronAPI.getAuthUser();
    setAvatar($('qmProfileAvatar'), currentUser?.avatar_url, initials);
    setAvatar($('profileAvatarSmall'), currentUser?.avatar_url, initials);
    // The top bar shows only the photo; its tooltip carries the new name.
    const topbarProfile = $('topbarProfile');
    if (topbarProfile) topbarProfile.title = [name, currentUser?.email].filter(Boolean).join('\n');
    showOk('Profile updated');
  } catch (e) {
    showErr(e.message || 'Failed to update profile.');
  } finally {
    btn.disabled = false; btn.textContent = 'Save changes';
  }
});

// Change photo
$('qmChangePhoto')?.addEventListener('click', async () => {
  try {
    const user = await window.electronAPI.pickAvatar();
    if (!user) return; // cancelled
    const name = user.name || '';
    const parts = name.split(' ');
    const initials = (parts[0]?.[0] || '') + (parts[1]?.[0] || parts[0]?.[1] || '');
    setAvatar($('qmProfileAvatar'), user.avatar_url, initials);
    setAvatar($('profileAvatarSmall'), user.avatar_url, initials);
    // The photo is saved to the cloud so it syncs across devices. If the server
    // didn't confirm, tell the user it won't appear on other computers yet.
    if (user._cloudSaved === false) {
      showErr("Photo saved on this device, but couldn't sync to the cloud — it won't show on other computers yet. Check your connection and try again.");
    } else {
      showOk('Photo updated');
    }
  } catch (e) {
    showErr(e.message || 'Failed to update photo.');
  }
});

// Change password
$('qmChangePassword')?.addEventListener('click', async () => {
  const pw = prompt('Enter new password (min 6 characters):');
  if (!pw) return;
  if (pw.length < 6) { showErr('Password must be at least 6 characters.'); return; }
  try {
    await window.electronAPI.changePassword({ password: pw });
    showOk('Password updated');
  } catch (e) {
    showErr(e.message || 'Failed to change password.');
  }
});

/* ── Two-step verification (ADR 0010) ─────────────────────────────────────
 *
 * The "Enable 2FA" button had been on this page since it existed, bound to
 * nothing. GoTrue does the authenticator factor; the API refuses a session
 * that skipped it and keeps the recovery codes; this is the UI for turning
 * it on (QR → first code → recovery codes shown once), turning it off (a
 * current code), and minting new recovery codes.
 */
let _mfaEnabled = false;

async function refreshMfaRow() {
  const sub = $('qm2FASub'), btn = $('qmEnable2FA'), codesBtn = $('qm2FACodes');
  if (!btn) return;
  let s = null;
  try { s = await window.electronAPI.mfaStatus(); } catch {}
  if (!s || !s.ok) {
    _mfaEnabled = false;
    if (sub) sub.textContent = 'Add an extra layer of security at sign-in.';
    btn.textContent = 'Turn on'; btn.classList.remove('qm-btn-ghost--danger');
    if (codesBtn) codesBtn.hidden = true;
    return;
  }
  _mfaEnabled = !!s.enabled;
  const rec = s.recovery || { total: 0, remaining: 0 };
  if (_mfaEnabled) {
    if (sub) sub.textContent = rec.total
      ? `On — authenticator app. ${rec.remaining} of ${rec.total} recovery codes left.`
      : 'On — authenticator app. No recovery codes saved yet.';
    btn.textContent = 'Turn off'; btn.classList.add('qm-btn-ghost--danger');
    if (codesBtn) codesBtn.hidden = false;
  } else {
    if (sub) sub.textContent = 'Add an extra layer of security at sign-in.';
    btn.textContent = 'Turn on'; btn.classList.remove('qm-btn-ghost--danger');
    if (codesBtn) codesBtn.hidden = true;
  }
}

/** A dialog with arbitrary content, in the house style (dialog.js classes).
 *  Resolves with the value of the button that closed it; false on Escape/backdrop. */
function mfaDialog({ title, content, buttons, onClose }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'qm-dlg-backdrop';
    const dlg = document.createElement('div');
    dlg.className = 'qm-dlg';
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    const top = document.createElement('div');
    top.className = 'm-top';
    top.innerHTML = `<div class="m-tile blue"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div><div class="m-head"><div class="m-title"></div></div>`;
    top.querySelector('.m-title').textContent = title;
    const actions = document.createElement('div');
    actions.className = 'm-actions';
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = `mbtn ${b.style || 'ghost'}`;
      el.textContent = b.label;
      el.addEventListener('click', async () => {
        if (b.onClick) { const keep = await b.onClick(el); if (keep === false) return; }
        finish(b.value);
      });
      if (b.id) el.id = b.id;
      actions.appendChild(el);
    }
    dlg.append(top, content, actions);
    backdrop.appendChild(dlg);
    const blur = () => document.querySelectorAll('.main, .sidebar');
    blur().forEach(e => e.classList.add('qm-dlg-blurred'));
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (!document.querySelector('.qm-dlg-backdrop')) blur().forEach(e => e.classList.remove('qm-dlg-blurred'));
      if (onClose) { try { onClose(v); } catch {} }
      resolve(v);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } };
    document.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) finish(false); });
    document.body.appendChild(backdrop);
    content.querySelector('input')?.focus();
  });
}

function codeInput({ digits = true } = {}) {
  const inp = document.createElement('input');
  inp.className = digits ? 'qm-2fa-input' : 'qm-2fa-input qm-2fa-input--code';
  inp.setAttribute('inputmode', digits ? 'numeric' : 'text');
  inp.setAttribute('autocomplete', 'one-time-code');
  inp.setAttribute('maxlength', digits ? '6' : '12');
  inp.placeholder = digits ? '000000' : 'xxxx-xxxx';
  if (digits) inp.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 6); });
  return inp;
}

/** Recovery codes, shown ONCE. The dialog's job is to make sure they leave the screen. */
async function showRecoveryCodes(codes, { fresh = true } = {}) {
  const content = document.createElement('div');
  const p = document.createElement('p');
  p.className = 'm-body';
  p.textContent = fresh
    ? 'Two-step verification is on. Save these recovery codes somewhere safe — each one works once, and they are the only way back in if you lose your phone. They will not be shown again.'
    : 'New recovery codes. Your old ones no longer work. Each works once; they will not be shown again.';
  const grid = document.createElement('div');
  grid.className = 'qm-2fa-codes';
  for (const c of codes) { const s = document.createElement('span'); s.textContent = c; grid.appendChild(s); }
  const hint = document.createElement('p');
  hint.className = 'qm-2fa-hint';
  hint.textContent = 'Tip: keep them in your password manager next to your QuickMind login.';
  content.append(p, grid, hint);
  await mfaDialog({
    title: 'Save your recovery codes',
    content,
    buttons: [
      { label: 'Copy all', style: 'ghost', value: 'copy', onClick: async (el) => {
        try { await window.electronAPI.copyToClipboard(codes.join('\n')); } catch { try { await navigator.clipboard.writeText(codes.join('\n')); } catch {} }
        el.textContent = 'Copied'; setTimeout(() => { el.textContent = 'Copy all'; }, 1500);
        return false; // keep the dialog open
      } },
      { label: 'I’ve saved them', style: 'blue', value: true },
    ],
  });
}

async function enableMfa() {
  const btn = $('qmEnable2FA');
  btn.disabled = true;
  let e;
  try { e = await window.electronAPI.mfaEnroll(); } finally { btn.disabled = false; }
  if (!e || !e.ok) { showErr('Couldn’t start two-step verification', e && e.error); return; }

  const content = document.createElement('div');
  content.className = 'qm-2fa';
  const p = document.createElement('p');
  p.className = 'm-body';
  p.textContent = 'Scan this with Google Authenticator, 1Password or Apple Passwords, then enter the 6-digit code the app shows.';

  // The QR, drawn from the otpauth:// URI (see the import). Falls back to
  // whatever the auth server sent only if drawing fails.
  const qr = document.createElement('div');
  qr.className = 'qm-2fa-qr';
  try {
    if (!e.uri) throw new Error('no uri');
    qr.innerHTML = await QRCode.toString(e.uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
  } catch {
    const raw = String(e.qr || '');
    const at = raw.indexOf('<svg');
    if (at >= 0) qr.innerHTML = raw.slice(at);
    else if (/^data:image\//i.test(raw)) { const img = document.createElement('img'); img.src = raw; img.alt = 'QR code'; qr.appendChild(img); }
    else qr.hidden = true;
  }

  // The key, for the phone that cannot scan the screen it is on: its own
  // block — a label line, then the key with Copy beside it. (The first build
  // put the label, the key and the button in one flex row; the label wrapped
  // to a five-line column.)
  const key = document.createElement('div');
  key.className = 'qm-2fa-key';
  const keyLabel = document.createElement('div');
  keyLabel.className = 'qm-2fa-key__label';
  keyLabel.textContent = 'Can’t scan? Enter this key in the app instead';
  const keyRow = document.createElement('div');
  keyRow.className = 'qm-2fa-key__row';
  const code = document.createElement('code');
  code.textContent = e.secret || '';
  const copy = document.createElement('button');
  copy.className = 'qm-2fa-copy'; copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    try { await window.electronAPI.copyToClipboard(e.secret); } catch { try { await navigator.clipboard.writeText(e.secret); } catch {} }
    copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  });
  keyRow.append(code, copy);
  key.append(keyLabel, keyRow);

  const inpLabel = document.createElement('div');
  inpLabel.className = 'qm-2fa-key__label';
  inpLabel.textContent = 'Code from the app';
  const inp = codeInput();
  const err = document.createElement('p');
  err.className = 'qm-2fa-err';
  content.append(p, qr, key, inpLabel, inp, err);

  let codes = null;
  const verify = async (el) => {
    const v = inp.value.trim();
    if (v.length !== 6) { err.textContent = 'Enter the 6-digit code.'; return false; }
    el.disabled = true; el.textContent = 'Verifying…'; err.textContent = '';
    const r = await window.electronAPI.mfaEnrollVerify(e.factorId, v);
    if (!r || !r.ok) { err.textContent = (r && r.error) || 'That code is not right. Try the next one.'; el.disabled = false; el.textContent = 'Verify'; inp.select(); return false; }
    codes = r.codes || [];
    return true;
  };
  inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') document.querySelector('.qm-dlg #qm2FAVerifyBtn')?.click(); });
  const result = await mfaDialog({
    title: 'Set up two-step verification',
    content,
    buttons: [
      { label: 'Cancel', style: 'ghost', value: false },
      { label: 'Verify', style: 'blue', value: true, id: 'qm2FAVerifyBtn', onClick: verify },
    ],
  });
  if (!result) { try { await window.electronAPI.mfaEnrollCancel(e.factorId); } catch {} return; }
  if (codes && codes.length) await showRecoveryCodes(codes, { fresh: true });
  else showOk('Two-step verification is on', 'Recovery codes could not be created — use “Recovery codes” to try again.');
  await refreshMfaRow();
}

async function disableMfa() {
  const content = document.createElement('div');
  const p = document.createElement('p');
  p.className = 'm-body';
  p.textContent = 'Enter the current code from your authenticator app to turn two-step verification off. Your recovery codes will stop working.';
  const inp = codeInput();
  const err = document.createElement('p');
  err.className = 'qm-2fa-err';
  content.append(p, inp, err);
  inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') document.querySelector('.qm-dlg #qm2FAOffBtn')?.click(); });
  const ok = await mfaDialog({
    title: 'Turn off two-step verification?',
    content,
    buttons: [
      { label: 'Keep it on', style: 'ghost', value: false },
      { label: 'Turn off', style: 'danger', value: true, id: 'qm2FAOffBtn', onClick: async (el) => {
        const v = inp.value.trim();
        if (v.length !== 6) { err.textContent = 'Enter the 6-digit code.'; return false; }
        el.disabled = true; el.textContent = 'Turning off…'; err.textContent = '';
        const r = await window.electronAPI.mfaDisable(v);
        if (!r || !r.ok) { err.textContent = (r && r.error) || 'That code is not right.'; el.disabled = false; el.textContent = 'Turn off'; inp.select(); return false; }
        return true;
      } },
    ],
  });
  if (ok) { showOk('Two-step verification is off'); await refreshMfaRow(); }
}

async function regenerateRecoveryCodes() {
  if (!await qmConfirm({
    title: 'New recovery codes?',
    body: 'Your existing recovery codes will stop working the moment the new ones are created.',
    confirmText: 'Create new codes',
  })) return;
  const r = await window.electronAPI.mfaRegenerateCodes();
  if (!r || !r.ok) { showErr('Couldn’t create recovery codes', r && r.error); return; }
  await showRecoveryCodes(r.codes || [], { fresh: false });
  await refreshMfaRow();
}

$('qmEnable2FA')?.addEventListener('click', () => (_mfaEnabled ? disableMfa() : enableMfa()));
$('qm2FACodes')?.addEventListener('click', regenerateRecoveryCodes);

// Sign out
// Sign out, after asking: Profile's button and the account menu's row.
export async function signOut() {
  if (!await qmConfirm({
    title: 'Sign out of QuickMind?',
    body: 'You’ll need to sign back in to access your conversations and settings.',
    confirmText: 'Sign out',
    icon: 'logout',
  })) return;
  try { await window.electronAPI.authLogout(); } catch (e) {
    console.error('[PROFILE] Logout error:', e);
  }
}
$('qmSignOut')?.addEventListener('click', signOut);

// Delete account
$('qmDeleteAccount')?.addEventListener('click', async () => {
  const confirmed = await qmConfirm({
    title: 'Delete your account?',
    body: 'Permanently deletes your account and all data including conversations, memories and settings.',
    confirmText: 'Delete account',
    danger: true,
    badge: 'Double confirm · two-step',
  });
  if (!confirmed) return;
  const doubleConfirm = await qmConfirm({
    title: 'This cannot be undone',
    body: 'This will delete ALL your data including conversations, memories, and settings. Continue?',
    confirmText: 'Delete everything',
    danger: true,
  });
  if (!doubleConfirm) return;
  try {
    await window.electronAPI.deleteAccount();
    showOk('Account deletion requested.');
    // Log out after deletion request
    setTimeout(() => { window.electronAPI.authLogout(); }, 1500);
  } catch (e) {
    showErr(e.message || 'Failed to delete account.');
  }
});

window._qm_loadProfile = loadProfile;
window._qm_signOut = signOut;   // the account menu's Sign out (account-menu.js)
window._qm_planButton = planButton;   // and its plan button
