'use strict';


const { OPENROUTER } = require('./config');
const MODEL_TABLE = require('./modelTable');

const M = OPENROUTER.models;

const TIER_OF_KEY = Object.freeze(MODEL_TABLE.tierOfKey());

const _TIER_BY_ID = new Map();
for (const [key, tier] of Object.entries(TIER_OF_KEY)) if (M[key]) _TIER_BY_ID.set(M[key], tier);
if (OPENROUTER.webModel) _TIER_BY_ID.set(OPENROUTER.webModel, 'fast');

const TARGETS = {
  anthropic: {
    fast: process.env.ANTHROPIC_FAST_MODEL || MODEL_TABLE.DEFAULTS.companyFast,
    smart: process.env.ANTHROPIC_SMART_MODEL || MODEL_TABLE.DEFAULTS.companySmart,
    top: process.env.ANTHROPIC_TOP_MODEL || MODEL_TABLE.DEFAULTS.companyTop,
  },
  openai: {
    fast: process.env.OPENAI_FAST_MODEL || M['gpt-mini'],
    smart: process.env.OPENAI_SMART_MODEL || M['gpt'],
    top: process.env.OPENAI_TOP_MODEL || M['gpt'],
  },
};

const PREFIX = { anthropic: 'anthropic/', openai: 'openai/' };

function tierOf(id) {
  const s = String(id || '');
  if (_TIER_BY_ID.has(s)) return _TIER_BY_ID.get(s);
  if (/opus/i.test(s)) return 'top';
  if (/sonnet|-pro\b|gpt-[56](?![.\d]*-(mini|nano|luna))|gpt-4o(?!-mini)|gpt-4\.1(?!-(mini|nano))/i.test(s)) return 'smart';
  return 'fast';
}

function nativeId(provider, id) {
  const bare = String(id || '').replace(/^[^/]+\//, '');
  if (provider !== 'anthropic') return bare;
  return MODEL_TABLE.anthropicId(id) || bare.replace(/\./g, '-');
}

function _qualified(provider, id) {
  const s = String(id || '');
  return s.includes('/') ? s : PREFIX[provider] + s;
}

function ownModel(provider, id) {
  const s = String(id || '');
  if (!PREFIX[provider] || !s.startsWith(PREFIX[provider])) return false;
  return !(provider === 'openai' && /gpt-oss/i.test(s));
}

function directModel(provider, id) {
  if (!TARGETS[provider]) throw new Error(`no direct models for ${provider}`);
  const own = ownModel(provider, id) ? (provider === 'anthropic' && MODEL_TABLE.successorOf(id)) || String(id) : null;
  const chosen = own || _qualified(provider, TARGETS[provider][tierOf(id)]);
  return { id: chosen, native: nativeId(provider, chosen) };
}

module.exports = { directModel, tierOf, nativeId, ownModel, TARGETS, TIER_OF_KEY };
