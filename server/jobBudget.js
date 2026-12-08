'use strict';

const PRICES = require('./usagePrices');

const CHARS_PER_TOKEN = 4;

function _price(model) {
  try {
    const r = require('./usageLedger').routeOf(model, require('./llmAuth').payerOf());
    if (!r || !r.priceProvider || !r.priceModel) return null;
    return { provider: r.priceProvider, model: r.priceModel };
  } catch { return null; }
}

function priced(model, { version = PRICES.current() } = {}) {
  const p = _price(model);
  if (!p) return null;
  const probe = PRICES.costOf({ ...p, input: 1, output: 1 }, version);
  return probe == null ? null : { ...p, version: version.version };
}

function worstCase(model, inputText, maxTokens) {
  const p = _price(model);
  if (!p) return null;
  const input = Math.ceil(String(inputText || '').length / CHARS_PER_TOKEN);
  return PRICES.costOf({ ...p, input, output: Math.max(0, Number(maxTokens) || 0) });
}

function actual(model, usage, fallback = {}) {
  const p = _price(model);
  if (!p) return null;
  const t = require('./usageLedger').tokensOf(usage, fallback);
  return PRICES.costOf({ ...p, input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, webSearches: t.webSearches });
}

function allows(spent, cap, worst) {
  if (worst == null || !Number.isFinite(Number(worst))) return { ok: false, code: 'unpriced' };
  const s = Number(spent) || 0;
  const c = Number(cap);
  if (!Number.isFinite(c) || c <= 0) return { ok: false, code: 'no_cap' };
  return s + Number(worst) <= c ? { ok: true } : { ok: false, code: 'over_cap' };
}

module.exports = { priced, worstCase, actual, allows, CHARS_PER_TOKEN };
