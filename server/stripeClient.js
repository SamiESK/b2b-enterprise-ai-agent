'use strict';

// ── Stripe client + plan/price mapping ────────────────────────────────────────
// Initialised ONLY from env — the secret key never lives in code. If
// STRIPE_SECRET_KEY is unset, `stripe` is null and the billing routes 503, so the
// app runs fine without billing configured (measurement/manual-plan mode).
//
// Required env to enable billing:
//   STRIPE_SECRET_KEY        sk_test_... (or sk_live_...)
//   STRIPE_WEBHOOK_SECRET    whsec_...   (from the webhook endpoint you create)
//   STRIPE_PRICE_PRO         price_...   (the $20/mo recurring Price id)
//   STRIPE_PRICE_MAX         price_...   (the $40/mo recurring Price id)
//   STRIPE_PRICE_BYO         price_...   (the $10/mo Bring Your Own Price id)
//   PUBLIC_BASE_URL          https://api.tryquickmind.com  (for return URLs)
// Optional — credit top-up packs (ONE-TIME prices; amounts in config TOPUP_PACKS):
//   STRIPE_PRICE_TOPUP_SMALL / _MEDIUM / _LARGE   price_...   ($10 / $25 / $50)

const Stripe = require('stripe');
const logger = require('./logger');

const SECRET = process.env.STRIPE_SECRET_KEY || '';
const stripe = SECRET ? new Stripe(SECRET) : null;
if (!stripe) logger.warn('stripe', 'STRIPE_SECRET_KEY not set — billing disabled (manual plans only)');

function isConfigured() { return !!stripe; }

// Paid plan → Stripe Price id. Only these two plans are purchasable.
const PRICE_IDS = {
  pro: process.env.STRIPE_PRICE_PRO || '',
  max: process.env.STRIPE_PRICE_MAX || '',
  byo: process.env.STRIPE_PRICE_BYO || '',
};
function priceForPlan(plan) { return PRICE_IDS[plan] || null; }

// Stripe Price id → our plan name (reverse of above), for webhook sync.
function planForPrice(priceId) {
  if (priceId && priceId === PRICE_IDS.pro) return 'pro';
  if (priceId && priceId === PRICE_IDS.max) return 'max';
  if (priceId && priceId === PRICE_IDS.byo) return 'byo';
  return null;
}

// Credit top-up pack → Stripe ONE-TIME Price id. A pack with no price configured
// is simply not purchasable (the /topup route 400s, the client hides it).
const TOPUP_PRICE_IDS = {
  small:  process.env.STRIPE_PRICE_TOPUP_SMALL  || '',
  medium: process.env.STRIPE_PRICE_TOPUP_MEDIUM || '',
  large:  process.env.STRIPE_PRICE_TOPUP_LARGE  || '',
};
function priceForPack(pack) { return TOPUP_PRICE_IDS[pack] || null; }
function packForPrice(priceId) {
  if (!priceId) return null;
  for (const [k, v] of Object.entries(TOPUP_PRICE_IDS)) if (v && v === priceId) return k;
  return null;
}
/** Packs that can actually be bought right now (have a Price id). */
function purchasablePacks() { return Object.keys(TOPUP_PRICE_IDS).filter(k => !!TOPUP_PRICE_IDS[k]); }

// Base URL Stripe redirects the browser back to after checkout / portal.
function baseUrl(req) {
  return (process.env.PUBLIC_BASE_URL
    || process.env.API_BASE_URL
    || (req ? `${req.protocol}://${req.get('host')}` : '')).replace(/\/$/, '');
}

module.exports = { stripe, isConfigured, priceForPlan, planForPrice, PRICE_IDS, baseUrl, TOPUP_PRICE_IDS, priceForPack, packForPrice, purchasablePacks };
