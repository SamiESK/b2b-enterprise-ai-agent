'use strict';

const VERSIONS = Object.freeze([
  Object.freeze({
    version: '2026-12-04',
    from: '2026-12-04',
    source: 'Anthropic list prices from the Claude API model and prompt caching docs, read 2026-12-04',
    webSearchPer1000: { anthropic: 10 },
    models: Object.freeze({
      'anthropic:claude-sonnet-5-5': { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50 },
      'anthropic:claude-opus-5-5': { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00 },
      'anthropic:claude-haiku-5-5': {
        input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125,
        long: { above: 100000, input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625 },
        unconfirmed: ['cacheRead', 'cacheWrite'],
      },
      'anthropic:claude-sonnet-4-6': null,
      'anthropic:claude-haiku-4-5': null,
      'local:embedding': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  }),
]);

const PER_M = 1_000_000;

function current(at = new Date()) {
  const day = (at instanceof Date ? at : new Date(at)).toISOString().slice(0, 10);
  let pick = VERSIONS[0];
  for (const v of VERSIONS) if (v.from <= day) pick = v;
  return pick;
}

function byVersion(version) {
  return VERSIONS.find((v) => v.version === version) || null;
}

function key(provider, model) {
  return `${String(provider || '').toLowerCase()}:${String(model || '').toLowerCase()}`;
}

function rateFor(provider, model, version = current()) {
  const v = typeof version === 'string' ? byVersion(version) : version;
  if (!v) return null;
  return v.models[key(provider, model)] || null;
}

function costOf({ provider, model, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, webSearches = 0 } = {}, version = current()) {
  const v = typeof version === 'string' ? byVersion(version) : version;
  if (!v) return null;
  const searchRate = (v.webSearchPer1000 || {})[String(provider || '').toLowerCase()];
  const searchUsd = webSearches > 0 && searchRate != null ? (webSearches * searchRate) / 1000 : 0;
  if (webSearches > 0 && searchRate == null) return null;
  const base = rateFor(provider, model, v);
  if (!base) return null;
  const prompt = (input || 0) + (cacheRead || 0) + (cacheWrite || 0);
  const r = base.long && prompt > base.long.above ? { ...base, ...base.long } : base;
  const usd = ((input || 0) * r.input + (output || 0) * r.output + (cacheRead || 0) * r.cacheRead + (cacheWrite || 0) * r.cacheWrite) / PER_M + searchUsd;
  return Math.round(usd * 1e8) / 1e8;
}

module.exports = { VERSIONS, current, byVersion, rateFor, costOf, key };
