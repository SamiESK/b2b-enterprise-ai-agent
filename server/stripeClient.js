'use strict';


const Stripe = require('stripe');
const logger = require('./logger');

const SECRET = process.env.STRIPE_SECRET_KEY || '';
const stripe = SECRET ? new Stripe(SECRET) : null;
if (!stripe) logger.warn('stripe', 'STRIPE_SECRET_KEY not set — billing disabled (manual plans only)');

function isConfigured() { return !!stripe; }

const PRICE_IDS = {
  pro: process.env.STRIPE_PRICE_PRO || '',
  max: process.env.STRIPE_PRICE_MAX || '',
  byo: process.env.STRIPE_PRICE_BYO || '',
};
function priceForPlan(plan) { return PRICE_IDS[plan] || null; }

function planForPrice(priceId) {
  if (priceId && priceId === PRICE_IDS.pro) return 'pro';
  if (priceId && priceId === PRICE_IDS.max) return 'max';
  if (priceId && priceId === PRICE_IDS.byo) return 'byo';
  return null;
}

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
function purchasablePacks() { return Object.keys(TOPUP_PRICE_IDS).filter(k => !!TOPUP_PRICE_IDS[k]); }

function baseUrl(req) {
  return (process.env.PUBLIC_BASE_URL
    || process.env.API_BASE_URL
    || (req ? `${req.protocol}://${req.get('host')}` : '')).replace(/\/$/, '');
}

module.exports = { stripe, isConfigured, priceForPlan, planForPrice, PRICE_IDS, baseUrl, TOPUP_PRICE_IDS, priceForPack, packForPrice, purchasablePacks };
