'use strict';

/**
 * llmModels.js — the model a request runs on when it runs on the user's own
 * Anthropic or OpenAI key (ADR 0022, phase 2).
 *
 * QuickMind routes by OpenRouter model id (config.OPENROUTER.models): Gemini
 * for most quick answers, Claude and GPT for harder ones. A direct key can only
 * run its own provider's models, so every id maps to a TIER, and the tier to
 * that provider's model:
 *
 *   fast   the quick tiers (Flash, Flash-Lite, the fast-reply model, Haiku,
 *          the mini GPT, the Gemini choice, the web-search model)
 *   smart  Sonnet, Gemini Pro, GPT-4o, the GPT choice
 *   top    Opus
 *
 * The tier targets default to the same models QuickMind already uses for
 * those tiers on OpenRouter, so one config change moves both paths. Each is
 * also overridable on its own (ANTHROPIC_FAST_MODEL, OPENAI_SMART_MODEL, ...).
 *
 * A model that is already the provider's own (Claude Sonnet picked in
 * Settings, on an Anthropic key) runs as itself.
 *
 * Ids come back in two forms: `id`, the OpenRouter form QuickMind prices and
 * names models by, and `native`, the form the provider's API takes. Pure.
 */

const { OPENROUTER } = require('./config');

const M = OPENROUTER.models;

// The tier of each routable model, by its config key.
const TIER_OF_KEY = {
  'gemini-flash-lite': 'fast', 'gemini-flash': 'fast', 'fast-reply': 'fast', 'gemini': 'fast',
  'claude-haiku': 'fast', 'gpt-mini': 'fast', 'dictation': 'fast', 'quickdot': 'fast',
  'claude-sonnet': 'smart', 'gemini-pro': 'smart', 'gpt-4o': 'smart', 'gpt': 'smart',
  'claude-opus': 'top',
};

const _TIER_BY_ID = new Map();
for (const [key, tier] of Object.entries(TIER_OF_KEY)) if (M[key]) _TIER_BY_ID.set(M[key], tier);
// Web questions on auto route to the web-search model: short lookups.
if (OPENROUTER.webModel) _TIER_BY_ID.set(OPENROUTER.webModel, 'fast');

const TARGETS = {
  anthropic: {
    fast: process.env.ANTHROPIC_FAST_MODEL || M['claude-haiku'],
    smart: process.env.ANTHROPIC_SMART_MODEL || M['claude-sonnet'],
    top: process.env.ANTHROPIC_TOP_MODEL || M['claude-opus'],
  },
  openai: {
    fast: process.env.OPENAI_FAST_MODEL || M['gpt-mini'],
    smart: process.env.OPENAI_SMART_MODEL || M['gpt'],
    top: process.env.OPENAI_TOP_MODEL || M['gpt'],
  },
};

const PREFIX = { anthropic: 'anthropic/', openai: 'openai/' };

/** fast | smart | top, for any model id. Unknown ids are placed by name. */
function tierOf(id) {
  const s = String(id || '');
  if (_TIER_BY_ID.has(s)) return _TIER_BY_ID.get(s);
  if (/opus/i.test(s)) return 'top';
  if (/sonnet|-pro\b|gpt-[56](?![.\d]*-(mini|nano|luna))|gpt-4o(?!-mini)|gpt-4\.1(?!-(mini|nano))/i.test(s)) return 'smart';
  return 'fast';
}

/** The provider's own id: no prefix, and for Anthropic dashes for dots
 *  (OpenRouter writes claude-opus-5.5, Anthropic's API takes claude-opus-5-5). */
function nativeId(provider, id) {
  const bare = String(id || '').replace(/^[^/]+\//, '');
  return provider === 'anthropic' ? bare.replace(/\./g, '-') : bare;
}

function _qualified(provider, id) {
  const s = String(id || '');
  return s.includes('/') ? s : PREFIX[provider] + s;
}

/** Is `id` already one of this provider's models? (gpt-oss carries the openai/
 *  prefix on OpenRouter but is an open-weight model OpenAI's API does not serve.) */
function ownModel(provider, id) {
  const s = String(id || '');
  if (!PREFIX[provider] || !s.startsWith(PREFIX[provider])) return false;
  return !(provider === 'openai' && /gpt-oss/i.test(s));
}

/**
 * The model a direct `provider` key runs for QuickMind's routed model `id`.
 * Returns { id, native }: the OpenRouter form (pricing, display) and the
 * provider's own.
 */
function directModel(provider, id) {
  if (!TARGETS[provider]) throw new Error(`no direct models for ${provider}`);
  const chosen = ownModel(provider, id) ? String(id) : _qualified(provider, TARGETS[provider][tierOf(id)]);
  return { id: chosen, native: nativeId(provider, chosen) };
}

module.exports = { directModel, tierOf, nativeId, ownModel, TARGETS, TIER_OF_KEY };
