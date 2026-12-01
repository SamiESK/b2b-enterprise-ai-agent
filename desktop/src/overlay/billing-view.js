/* ══ BILLING VIEW ══
 * What the Account → Billing page says, for every state a subscription can be
 * in. Pure: profile.js renders it once from GET /api/subscription, then again
 * when Stripe's own facts arrive (GET /api/billing/details: the card, the price
 * and next charge Stripe actually bills, the email receipts go to).
 *
 * The page used to know one state, a paying customer with a renewal date, and
 * said it of everyone (2026-10-29): a Pro plan nothing is billed for read
 * "Auto-renews monthly" beside a dash and pointed at a Manage billing button
 * that was hidden; a declined renewal showed Stripe's raw "past_due"; the price
 * was the plan table's, not what Stripe charges after a coupon; the email was
 * the account's, not the one receipts go to.
 *
 * A declined renewal keeps the paid plan while Stripe retries the card, until
 * billing.graceEndsAt (server/billingState.js), then Free until it is paid. The
 * page's one ask then is Update card, which opens Stripe on the card form.
 */

const BRANDS = {
  visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover',
  jcb: 'JCB', diners: 'Diners Club', unionpay: 'UnionPay', cartes_bancaires: 'Cartes Bancaires',
};
const KINDS = { link: 'Link', us_bank_account: 'Bank account', sepa_debit: 'SEPA Direct Debit', paypal: 'PayPal', cashapp: 'Cash App Pay' };
// Stripe's subscription statuses, as a person would say them.
const STATUS = {
  active: 'Active', trialing: 'Free trial', past_due: 'Payment failed', unpaid: 'Unpaid',
  incomplete: 'Waiting for the first payment', incomplete_expired: 'First payment never made',
  canceled: 'Cancelled', paused: 'Paused',
};
export const statusWord = (status) => STATUS[status] || 'Active';

/** Minor units → "$20" or "$16.50". */
export function money(amount, currency = 'usd') {
  if (!Number.isFinite(amount)) return '';
  const whole = amount % 100 === 0;
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency', currency: String(currency || 'usd').toUpperCase(),
      minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2,
    }).format(amount / 100);
  } catch { return `$${(amount / 100).toFixed(whole ? 0 : 2)}`; }
}

const day = (d) => (d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');

function perInterval(price) {
  const n = price.intervalCount || 1;
  if (n === 1) return { day: '/day', week: '/wk', month: '/mo', year: '/yr' }[price.interval] || '/mo';
  return ` every ${n} ${price.interval}s`;
}
function renews(price) {
  if (!price || !price.interval) return 'monthly';
  const n = price.intervalCount || 1;
  if (n > 1) return `every ${n} ${price.interval}s`;
  return { day: 'daily', week: 'weekly', month: 'monthly', year: 'yearly' }[price.interval] || 'monthly';
}

/** "Visa •••• 4242 · expires 08/27", or the method's kind, or null. */
export function paymentMethodLabel(pm) {
  if (!pm) return null;
  if (pm.kind === 'card') {
    const brand = BRANDS[pm.brand] || (pm.brand ? pm.brand[0].toUpperCase() + pm.brand.slice(1) : 'Card');
    const exp = pm.expMonth && pm.expYear ? ` · expires ${String(pm.expMonth).padStart(2, '0')}/${String(pm.expYear).slice(-2)}` : '';
    return `${brand}${pm.last4 ? ` •••• ${pm.last4}` : ''}${exp}`;
  }
  return KINDS[pm.kind] || pm.kind || null;
}

/**
 * @param sub      the subscription payload (plan, planName, price, plans, billing)
 * @param details  GET /api/billing/details, or null while it loads / when absent
 * @param opts     { accountEmail } — the account's email, until Stripe's arrives
 * @returns the texts and visibility of each part of the Billing page; `card` is
 *          null when the payment-method row has nothing to say (no subscription)
 */
export function billingView(sub, details = null, { accountEmail = null } = {}) {
  const b = (sub && sub.billing) || {};
  const plans = (sub && sub.plans) || {};
  const nameOf = (key) => (plans[key] && plans[key].name) || null;
  const isFree = !sub || sub.plan === 'free';
  const hasSub = !!b.hasSubscription;
  const failed = hasSub && !!b.paymentFailed;
  const d = details && details.ok && details.billed ? details : null;
  const price = (d && d.price) || null;
  const nc = (d && d.nextCharge) || null;
  const name = (sub && (sub.planName || nameOf(sub.plan) || sub.plan)) || 'Free';
  const v = {
    plan: '', status: '', warn: false,
    manage: hasSub,                                   // nothing to manage without a subscription
    manageLabel: failed ? 'Update card' : 'Manage billing',
    manageFlow: failed ? 'card' : '',                 // Stripe opens on the card form
    footer: hasSub && !failed,                        // the note that points at Manage billing
    renewLabel: 'Renews / next charge', renew: '—', renewSub: '',
    email: (d && d.email) || accountEmail || '—',
    emailSub: hasSub ? 'Receipts are sent here.' : 'Receipts go here once you subscribe.',
    card: hasSub ? (paymentMethodLabel(d && d.paymentMethod) || '—') : null,
  };
  const due = nc ? money(nc.amount, nc.currency) : '';

  if (isFree) {
    v.plan = 'QuickMind Free';
    if (failed) {
      // The grace after a declined renewal is over (or Stripe marked it unpaid).
      const lost = (d && nameOf(d.plan)) || 'your plan';
      v.warn = true;
      v.status = `Your last payment didn’t go through, so you’re on Free. Update your card to get ${lost} back.`;
      v.renewLabel = 'Payment due';
      v.renew = nc ? due + (nc.at ? ` · next try ${day(nc.at)}` : '') : '—';
      v.renewSub = `Paying it brings ${lost} back.`;
    } else {
      v.status = 'You’re on the Free plan. Upgrade from the Subscription tab.';
      v.renewSub = 'No paid subscription.';
    }
    return v;
  }

  if (!hasSub) {
    // A paid plan with nothing behind it in Stripe: given by hand, or the beta's.
    v.plan = `QuickMind ${name} · not billed`;
    v.status = 'No card on file. Nothing renews or charges.';
    v.renew = 'No charges';
    v.renewSub = 'Nothing is billed for this plan.';
    return v;
  }

  v.plan = `QuickMind ${name} · ${price ? money(price.amount, price.currency) + perInterval(price) : `$${sub.price}/mo`}`;

  if (failed) {
    v.warn = true;
    v.status = `Your last payment didn’t go through. Update your card${b.graceEndsAt ? ` by ${day(b.graceEndsAt)}` : ''} to keep ${name}.`;
    v.renewLabel = 'Next try';
    v.renew = nc ? (nc.at ? `${day(nc.at)} · ${due}` : `${due} due`) : '—';
    v.renewSub = !nc ? 'Update your card to pay it.'
      : nc.at ? 'Stripe tries your card again then.' : 'Stripe won’t try again on its own. Update your card to pay it.';
    return v;
  }
  if (b.cancelAt) {
    v.status = `Cancelled. You keep ${name} until ${day(b.cancelAt)}.`;
    v.renewLabel = 'Plan ends';
    v.renew = day(b.cancelAt);
    v.renewSub = 'Your plan ends then — no more charges.';
    return v;
  }
  if (b.status && b.status !== 'active' && b.status !== 'trialing') {
    // Not a state a paid plan is normally in (a plan pinned by hand over an old subscription).
    v.status = `${statusWord(b.status)}. Manage billing has the details.`;
    return v;
  }
  const at = (nc && nc.at) || b.currentPeriodEnd;
  const trial = b.status === 'trialing';
  v.status = trial ? `Free trial until ${day(b.currentPeriodEnd)}.` : 'Active. Card, invoices and plan changes are handled by Stripe.';
  v.renewLabel = trial ? 'First charge' : 'Renews / next charge';
  v.renew = at ? day(at) + (nc ? ` · ${due}` : '') : '—';
  v.renewSub = trial ? `Then renews ${renews(price)}.` : `Auto-renews ${renews(price)}.`;
  return v;
}
