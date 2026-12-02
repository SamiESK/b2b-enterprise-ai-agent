'use strict';


const PROVIDERS = Object.freeze(['openrouter', 'anthropic', 'openai']);
const LABELS = Object.freeze({ openrouter: 'OpenRouter', anthropic: 'Anthropic', openai: 'OpenAI' });

const NEEDS_TRAINING_ACK = Object.freeze(new Set(['anthropic', 'openai']));

const USABLE = Object.freeze(new Set(['openrouter', 'anthropic', 'openai']));

const STATUSES = Object.freeze(['ok', 'invalid', 'no_credit']);

const KEY_MIN = 20;
const KEY_MAX = 512;

const WORKSPACE_RE = /^wrkspc_[A-Za-z0-9]{6,64}$/;

function isProvider(p) {
  return typeof p === 'string' && PROVIDERS.includes(p);
}

function cleanKey(raw) {
  if (typeof raw !== 'string') return null;
  const k = raw.trim();
  return k || null;
}

function cleanWorkspaceId(raw) {
  if (typeof raw !== 'string') return null;
  const w = raw.trim();
  return w || null;
}

function workspaceProblem(provider, workspaceId) {
  if (workspaceId == null) return null;
  if (provider !== 'anthropic') return 'workspace_not_supported';
  if (!WORKSPACE_RE.test(workspaceId)) return 'workspace_malformed';
  return null;
}

function _looksLike(key) {
  if (key.startsWith('sk-or-')) return 'openrouter';
  if (key.startsWith('sk-ant-')) return 'anthropic';
  return null;
}

function keyProblem(provider, key) {
  if (!key) return 'key_missing';
  if (key.length < KEY_MIN || key.length > KEY_MAX) return 'key_malformed';
  if (!/^[\x21-\x7E]+$/.test(key)) return 'key_malformed';
  const looks = _looksLike(key);
  if (looks && looks !== provider) return 'key_wrong_provider';
  return null;
}

function keyHint(key) {
  return '…' + String(key || '').slice(-4);
}

function publicKey(row) {
  return {
    provider: row.provider,
    label: LABELS[row.provider] || row.provider,
    hint: row.key_hint,
    status: row.status,
    active: !!row.active,
    trainingAcknowledged: !!row.training_ack_at,
    workspaceId: row.workspace_id || null,
    checkedAt: row.checked_at || null,
    updatedAt: row.updated_at || null,
  };
}

const BYOK_MESSAGES = Object.freeze({
  byok_unavailable: (p) => `Your ${p} key could not be used. Check it in Settings → AI Model.`,
  byok_key_required: () => 'Your plan runs AI on your own key. Add one in Settings → AI Model.',
  byok_provider_unsupported: (p) => `QuickMind can't use your ${p} key yet. Switch to another key in Settings → AI Model.`,
  byok_invalid_key: (p) => `Your ${p} key was rejected. Update it in Settings → AI Model.`,
  byok_no_credit: (p) => `Your ${p} account is out of credit. Add credit there, or turn off your own key in Settings → AI Model.`,
  byok_rate_limited: (p) => `${p} is rate-limiting your key. Try again in a moment.`,
  byok_model_unavailable: (p) => `Your ${p} account can't use the model this needed. Pick another model in Settings → AI Model.`,
  byok_too_long: (p) => `The model on your ${p} key can't read that much text at once. Try a shorter text, or pick a model that reads more in Settings → AI Model.`,
});

const COMPANY_BYOK_MESSAGES = Object.freeze({
  byok_unavailable: "Your organization's AI key couldn't be used. Let your admin know.",
  byok_key_required: "Your organization's AI key couldn't be used. Let your admin know.",
  byok_provider_unsupported: "Your organization's AI key can't be used yet. Let your admin know.",
  byok_invalid_key: "Your organization's AI key was refused. Let your admin know; AI is paused until it's replaced.",
  byok_no_credit: "Your organization's AI account is out of credit. Let your admin know; AI is paused until it's topped up.",
  byok_rate_limited: "Your organization's AI is busy right now. Try again in a moment.",
  byok_model_unavailable: "Your organization's AI account can't use what this request needed. Let your admin know.",
  byok_too_long: "Your organization's AI can't read that much text at once. Try a shorter text, or ask about part of it.",
});
const COMPANY_ADMIN_BYOK_MESSAGES = Object.freeze({
  byok_unavailable: "Your organization's AI key couldn't be used. Add it again in Admin › AI models & keys.",
  byok_key_required: "Your organization's AI key couldn't be used. Add it again in Admin › AI models & keys.",
  byok_provider_unsupported: "Your organization's AI key can't be used yet. Replace it in Admin › AI models & keys.",
  byok_invalid_key: "Your organization's AI key was refused. Replace it in Admin › AI models & keys; AI on that key is paused until then.",
  byok_no_credit: "Your organization's AI account is out of credit. Top it up, then press Check again in Admin › AI models & keys.",
  byok_rate_limited: "Your organization's AI is busy right now. Try again in a moment.",
  byok_model_unavailable: "Your organization's AI account can't use what this request needed. Check what the account allows, or replace the key in Admin › AI models & keys.",
  byok_too_long: "Your organization's AI can't read that much text at once. Try a shorter text, or choose a model that reads more in Admin › AI models & keys.",
});

function byokError(code, provider, { company = false, admin = false } = {}) {
  const companyMessages = admin ? COMPANY_ADMIN_BYOK_MESSAGES : COMPANY_BYOK_MESSAGES;
  const msg = company
    ? (companyMessages[code] || companyMessages.byok_unavailable)
    : (BYOK_MESSAGES[code] || BYOK_MESSAGES.byok_unavailable)(LABELS[provider] || 'AI provider');
  const err = Object.assign(new Error(msg), { code, provider: provider || null, byok: true, status: 409 });
  if (company) err.company = true;
  if (company && admin) err.admin = true;
  return err;
}

function _openAiQuota(body) {
  return /insufficient_quota|billing|spend_limit|credit_balance/i.test(String(body || ''));
}

function _openAiVerification(body) {
  const s = String(body || '');
  return /organi[sz]ation/i.test(s) && /\bverif(y|ied|ication)\b/i.test(s);
}

function classifyProviderStatus(provider, status, body) {
  if (require('./promptTooLong').isPromptTooLong(status, body)) return 'byok_too_long';
  switch (status) {
    case 400: return provider === 'openai' && _openAiVerification(body) ? 'byok_model_unavailable' : null;
    case 401: return 'byok_invalid_key';
    case 402: return 'byok_no_credit';
    case 403: return provider === 'openrouter' ? null : 'byok_invalid_key';
    case 404: return 'byok_model_unavailable';
    case 429: return provider === 'openai' && _openAiQuota(body) ? 'byok_no_credit' : 'byok_rate_limited';
    default: return null;
  }
}

function checkOutcome(provider, status, body) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'invalid';
  if (status === 402) return 'no_credit';
  if (status === 429 && provider === 'openai' && _openAiQuota(body)) return 'no_credit';
  return 'retry';
}

module.exports = {
  PROVIDERS, LABELS, NEEDS_TRAINING_ACK, USABLE, STATUSES,
  isProvider, cleanKey, keyProblem, keyHint, publicKey, cleanWorkspaceId, workspaceProblem,
  byokError, classifyProviderStatus, checkOutcome, COMPANY_BYOK_MESSAGES, COMPANY_ADMIN_BYOK_MESSAGES,
};
