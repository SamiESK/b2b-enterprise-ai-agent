'use strict';


const { stripe, PRICE_IDS } = require('./stripeClient');
const logger = require('./logger');

const MARK = 'plans';

const SITE = 'https://tryquickmind.com';

function productsFor(prices) {
  const byProduct = new Map();
  for (const { id, product } of prices) {
    if (!byProduct.has(product)) byProduct.set(product, []);
    byProduct.get(product).push(id);
  }
  return [...byProduct].map(([product, ids]) => ({ product, prices: ids }));
}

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

let _ready = null;

function portalConfigurationId() {
  if (!_ready) _ready = _ensure().catch((e) => { _ready = null; throw e; });
  return _ready;
}

function _resetForTests() { _ready = null; }

module.exports = { portalConfigurationId, portalParams, productsFor, MARK, _resetForTests };
