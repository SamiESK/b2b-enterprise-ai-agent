'use strict';

const MODELS = Object.freeze([
  { id: 'anthropic/claude-opus-5.5', anthropic: 'claude-opus-5-5', label: 'Claude Opus', room: 128000, window: 1000000 },
  { id: 'anthropic/claude-sonnet-5.5', anthropic: 'claude-sonnet-5-5', label: 'Claude Sonnet', room: 128000, window: 1000000, price: { input: 2.00, output: 10.00 } },
  { id: 'anthropic/claude-sonnet-4.6', anthropic: 'claude-sonnet-4-6', label: 'Claude Sonnet', room: 128000, window: 1000000, successor: 'anthropic/claude-sonnet-5.5' },
  { id: 'anthropic/claude-haiku-5.5', anthropic: 'claude-haiku-5-5', label: 'Claude Haiku', room: 128000, window: 1000000 },
  { id: 'anthropic/claude-haiku-4.5', anthropic: 'claude-haiku-4-5', label: 'Claude Haiku', room: 64000, window: 200000, successor: 'anthropic/claude-haiku-5.5' },
  { id: 'openai/gpt-6.1-terra', label: 'GPT-6.1 Terra', room: 128000, window: 922000 },
  { id: 'openai/gpt-6-luna', label: 'GPT-6 Luna', room: 128000, window: 922000 },
  { id: 'openai/gpt-4o', label: 'GPT-4o', room: 16384, window: 128000 },
  { id: 'openai/gpt-oss-120b', label: 'Fast Reply', room: 32768, window: 131072 },
  { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', room: 65536, window: 1048576 },
  { id: 'google/gemini-2.5-flash-lite', label: 'Gemini Flash', room: 65535, window: 1048576 },
  { id: 'google/gemini-3.1-pro-preview', label: 'Gemini Pro', room: 65536, window: 1048576 },
  { id: 'perplexity/sonar', label: 'Web Search', room: 128000, window: 128000 },
].map((m) => Object.freeze(m)));

const KEYS = Object.freeze([
  { key: 'claude-haiku', env: 'OPENROUTER_HAIKU_MODEL', model: 'anthropic/claude-haiku-4.5', tier: 'fast' },
  { key: 'claude-sonnet', env: 'OPENROUTER_SONNET_MODEL', model: 'anthropic/claude-sonnet-4.6', tier: 'smart' },
  { key: 'dictation', env: 'OPENROUTER_DICTATION_MODEL', model: 'anthropic/claude-haiku-5.5', tier: 'fast' },
  { key: 'quickdot', env: 'OPENROUTER_QUICKDOT_MODEL', model: 'anthropic/claude-haiku-5.5', tier: 'fast' },
  { key: 'claude-opus', env: 'OPENROUTER_OPUS_MODEL', model: 'anthropic/claude-opus-5.5', tier: 'top' },
  { key: 'gpt', env: 'OPENROUTER_GPT_MODEL', model: 'openai/gpt-6.1-terra', tier: 'smart' },
  { key: 'gemini', env: 'OPENROUTER_GEMINI_MODEL', model: 'google/gemini-3.8-flash', tier: 'fast' },
  { key: 'gpt-mini', env: 'OPENROUTER_GPT_MINI_MODEL', model: 'openai/gpt-6-luna', tier: 'fast' },
  { key: 'gpt-4o', env: 'OPENROUTER_GPT4O_MODEL', model: 'openai/gpt-4o', tier: 'smart' },
  { key: 'gemini-flash', env: 'OPENROUTER_GEMINI_FLASH', model: 'google/gemini-3.8-flash', tier: 'fast' },
  { key: 'fast-reply', env: 'OPENROUTER_FAST_REPLY_MODEL', model: 'openai/gpt-oss-120b', tier: 'fast' },
  { key: 'gemini-flash-lite', env: 'OPENROUTER_GEMINI_FLASH_LITE', model: 'google/gemini-2.5-flash-lite', tier: 'fast' },
  { key: 'gemini-pro', env: 'OPENROUTER_GEMINI_PRO', model: 'google/gemini-3.1-pro-preview', tier: 'smart' },
].map((k) => Object.freeze(k)));

const WEB = Object.freeze({ env: 'OPENROUTER_WEB_MODEL', model: 'perplexity/sonar', tier: 'fast' });

const DEFAULTS = Object.freeze({
  assistantVision: 'anthropic/claude-sonnet-4.6',
  openrouterFallback: 'anthropic/claude-sonnet-4.6',
  companyFast: 'anthropic/claude-haiku-5.5',
  companySmart: 'anthropic/claude-sonnet-5.5',
  companyTop: 'anthropic/claude-opus-5.5',
});

const PRICES = Object.freeze([
  { key: 'quickdot', inEnv: 'PRICE_QUICKDOT_IN', outEnv: 'PRICE_QUICKDOT_OUT', input: 0.10, output: 0.50 },
  { key: 'claude-sonnet', inEnv: 'PRICE_SONNET_IN', outEnv: 'PRICE_SONNET_OUT', input: 3.00, output: 15.00 },
  { key: 'claude-haiku', inEnv: 'PRICE_HAIKU_IN', outEnv: 'PRICE_HAIKU_OUT', input: 1.00, output: 5.00 },
  { key: 'dictation', inEnv: 'PRICE_DICTATION_IN', outEnv: 'PRICE_DICTATION_OUT', input: 0.10, output: 0.50 },
  { key: 'gemini-flash', inEnv: 'PRICE_GFLASH_IN', outEnv: 'PRICE_GFLASH_OUT', input: 0.825, output: 4.125 },
  { key: 'fast-reply', inEnv: 'PRICE_FASTREPLY_IN', outEnv: 'PRICE_FASTREPLY_OUT', input: 0.15, output: 0.60 },
  { key: 'gemini-flash-lite', inEnv: 'PRICE_GFLASHLITE_IN', outEnv: 'PRICE_GFLASHLITE_OUT', input: 0.10, output: 0.40 },
  { key: 'gemini-pro', inEnv: 'PRICE_GPRO_IN', outEnv: 'PRICE_GPRO_OUT', input: 2.00, output: 12.00 },
  { key: 'gpt', inEnv: 'PRICE_GPT_IN', outEnv: 'PRICE_GPT_OUT', input: 1.00, output: 5.00 },
  { key: 'gpt-mini', inEnv: 'PRICE_GPT_MINI_IN', outEnv: 'PRICE_GPT_MINI_OUT', input: 0.10, output: 0.50 },
  { key: 'gpt-4o', inEnv: 'PRICE_GPT4O_IN', outEnv: 'PRICE_GPT4O_OUT', input: 2.50, output: 10.00 },
  { key: 'gemini', inEnv: 'PRICE_GEMINI_IN', outEnv: 'PRICE_GEMINI_OUT', input: 0.75, output: 3.75 },
  { key: 'claude-opus', inEnv: 'PRICE_OPUS_IN', outEnv: 'PRICE_OPUS_OUT', input: 4.00, output: 20.00 },
  { key: '@web', inEnv: 'PRICE_SONAR_IN', outEnv: 'PRICE_SONAR_OUT', input: 1.00, output: 1.00 },
].map((p) => Object.freeze(p)));

const _bare = (id) => String(id || '').toLowerCase().replace(/^[^/]+\//, '');

const BY_ID = new Map(MODELS.map((m) => [m.id, m]));
const BY_BARE = new Map();
for (const m of MODELS) {
  BY_BARE.set(_bare(m.id), m);
  if (m.anthropic) BY_BARE.set(m.anthropic, m);
}

function routedModels(env = process.env) {
  const out = {};
  for (const k of KEYS) out[k.key] = env[k.env] || k.model;
  return out;
}

function webModel(env = process.env) {
  return env[WEB.env] || WEB.model;
}

function find(id) {
  const s = String(id || '');
  return BY_ID.get(s) || BY_BARE.get(_bare(s)) || null;
}

function anthropicId(id) {
  const m = find(id);
  return m && m.anthropic ? m.anthropic : null;
}

function successorOf(id) {
  const m = find(id);
  return m && m.successor ? m.successor : null;
}

function labelOf(id) {
  const m = find(id);
  return m ? m.label : null;
}

function tierOfKey() {
  const out = {};
  for (const k of KEYS) out[k.key] = k.tier;
  return out;
}

function pricesPerMillion(models, web, env = process.env) {
  const out = {};
  for (const p of PRICES) {
    const id = p.key === '@web' ? web : models[p.key];
    if (!id) continue;
    out[id] = { input: parseFloat(env[p.inEnv]) || p.input, output: parseFloat(env[p.outEnv]) || p.output };
  }
  for (const m of MODELS) if (m.price && !out[m.id]) out[m.id] = { input: m.price.input, output: m.price.output };
  return out;
}

module.exports = { MODELS, KEYS, WEB, DEFAULTS, PRICES, routedModels, webModel, find, anthropicId, successorOf, labelOf, tierOfKey, pricesPerMillion };
