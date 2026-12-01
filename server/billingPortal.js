'use strict';

// ── The Customer Portal QuickMind opens ───────────────────────────────────────
// What Stripe's billing page offers is defined HERE, not in the dashboard. The
// dashboard's default offered no plan to switch to, and Stripe's switch page
// refuses a price the configuration does not list, so "Downgrade" landed on a
// page with nothing to do (2026-10-22). As code it is reviewed and tested:
//
//   - cancel at the END of the period: paid time is kept, then Free
//   - switch between Bring Your Own, Pro and Max, invoiced at once with
//     proration. An upgrade is paid before it applies (Stripe's page handles a
//     declined card and 3D Secure); a downgrade leaves a credit on the next bill
//   - NO schedule_at_period_end: a subscription with a scheduled change can be
//     neither switched nor cancelled in the portal again
//   - card, invoices and billing details, as before
//
// Ours is found by its metadata mark and brought up to date once per process
// (the price ids are env, so a new price arrives with a restart), and created
// the first time. Stripe cannot delete a configuration, only deactivate it, so
// finding it again matters more than making it.

const { stripe, PRICE_IDS } = require('./stripeClient');
const logger = require('./logger');

const MARK = 'plans';   // metadata.quickmind on our configuration

const SITE = 'https://tryquickmind.com';

/** [{ id, product }] → features.subscription_update.products, prices grouped by product. */
function productsFor(prices) {
  const byProduct = new Map();
  for (const { id, product } of prices) {
    if (!byProduct.has(product)) byProduct.set(product, []);
    byProduct.get(product).push(id);
  }
  return [...byProduct].map(([product, ids]) => ({ product, prices: ids }));
}

/** The whole configuration, from the products the plans' prices belong to. */
function portalParams(products) {
  return {
    business_profile: {
      privacy_policy_url: `${SITE}/privacy-policy`,
      terms_of_service_url: `${SITE}/terms-of-service`,
    },
    features: {
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ['email', 'name', 'address'] },
      subscription_cancel: {
        enabled: true,
        mode: 'at_period_end',
        proration_behavior: 'none',
        cancellation_reason: { enabled: true, options: ['too_expensive', 'missing_features', 'switched_service', 'unused', 'other'] },
      },
      // Off without a price to switch to: Stripe refuses it enabled and empty.
      subscription_update: products.length
        ? { enabled: true, default_allowed_updates: ['price'], products, proration_behavior: 'always_invoice' }
        : { enabled: false },
    },
  };
}

async function _plansPrices() {
  const out = [];
  for (const plan of ['byo', 'pro', 'max']) {
    const id = PRICE_IDS[plan];
    if (!id) continue;
    const price = await stripe.prices.retrieve(id);
    out.push({ id, product: typeof price.product === 'string' ? price.product : price.product.id });
  }
  return out;
}

async function _ensure() {
  const params = portalParams(productsFor(await _plansPrices()));
  const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const ours = data.find((c) => c.metadata && c.metadata.quickmind === MARK);
  if (ours) {
    await stripe.billingPortal.configurations.update(ours.id, params);
    return ours.id;
  }
  const made = await stripe.billingPortal.configurations.create({ ...params, metadata: { quickmind: MARK } });
  logger.info('billing', `portal configuration ${made.id} created`);
  return made.id;
}

let _ready = null;   // Promise of our configuration's id, once per process

/** Our portal configuration's id: found and brought up to date, or created. */
function portalConfigurationId() {
  if (!_ready) _ready = _ensure().catch((e) => { _ready = null; throw e; });
  return _ready;
}

function _resetForTests() { _ready = null; }

module.exports = { portalConfigurationId, portalParams, productsFor, MARK, _resetForTests };
