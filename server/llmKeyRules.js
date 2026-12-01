'use strict';

/**
 * llmKeyRules.js — the rules for a user's own AI provider key (ADR 0022).
 *
 * Pure: no I/O, so every rule here is tested directly. llmKeys.js stores the
 * keys, llmKeyCheck.js asks the provider whether one works, and llmAuth.js
 * decides per request whose key pays.
 */

const PROVIDERS = Object.freeze(['openrouter', 'anthropic', 'openai']);
const LABELS = Object.freeze({ openrouter: 'OpenRouter', anthropic: 'Anthropic', openai: 'OpenAI' });

// Anthropic and OpenAI cannot be told per request not to train on a prompt;
// OpenRouter can (providerPrivacy.js sends data_collection:'deny' on every
// request). Prompts can carry Gmail, Calendar and Drive data, which Google's
// Limited Use rules forbid using for training, so before one of their keys is
// used the user confirms their account does not share API data for training.
const NEEDS_TRAINING_ACK = Object.freeze(new Set(['anthropic', 'openai']));

// The providers QuickMind can send requests to on a user's key. A key for any
// other provider could be saved and checked, but not switched on until its
// connection exists. Since phase 2 of ADR 0022 that is all three.
const USABLE = Object.freeze(new Set(['openrouter', 'anthropic', 'openai']));

const STATUSES = Object.freeze(['ok', 'invalid', 'no_credit']);

const KEY_MIN = 20;
const KEY_MAX = 512;

// An Anthropic workspace ID, e.g. wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ. Only an
// Anthropic key made outside any workspace needs one (anthropic-workspace-id).
const WORKSPACE_RE = /^wrkspc_[A-Za-z0-9]{6,64}$/;

function isProvider(p) {
  return typeof p === 'string' && PROVIDERS.includes(p);
}

/** The pasted key with surrounding whitespace removed, or null. */
function cleanKey(raw) {
  if (typeof raw !== 'string') return null;
  const k = raw.trim();
  return k || null;
}

/** A pasted workspace ID with surrounding whitespace removed, or null. */
function cleanWorkspaceId(raw) {
  if (typeof raw !== 'string') return null;
  const w = raw.trim();
  return w || null;
}

/** Why a workspace ID cannot be used with `provider`, or null when it can (or there is none). */
function workspaceProblem(provider, workspaceId) {
  if (workspaceId == null) return null;
  if (provider !== 'anthropic') return 'workspace_not_supported';
  if (!WORKSPACE_RE.test(workspaceId)) return 'workspace_malformed';
  return null;
}

// The well-known prefixes. Only used to catch a key pasted into the wrong
// provider's field; a key without a known prefix is never refused for it, so a
// provider changing its format cannot lock anyone out.
function _looksLike(key) {
  if (key.startsWith('sk-or-')) return 'openrouter';
  if (key.startsWith('sk-ant-')) return 'anthropic';
  return null;
}

/**
 * Why this key cannot be saved for this provider, or null when its shape is
 * fine. Codes: key_missing, key_malformed, key_wrong_provider.
 */
function keyProblem(provider, key) {
  if (!key) return 'key_missing';
  if (key.length < KEY_MIN || key.length > KEY_MAX) return 'key_malformed';
  if (!/^[\x21-\x7E]+$/.test(key)) return 'key_malformed';   // printable ASCII, no spaces
  const looks = _looksLike(key);
  if (looks && looks !== provider) return 'key_wrong_provider';
  return null;
}

/** What the user sees of a stored key: its last four characters. */
function keyHint(key) {
  return '…' + String(key || '').slice(-4);
}

/** A stored key as the API returns it. Never the key, never its ciphertext. */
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

// ── Errors on a request that runs on the user's key ─────────────────────────
// Each code gets a sentence the clients can show as is, naming the provider.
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

// An organization's own key (ADR 0037 addendum) fails the same ways, with the
// same codes. Its members cannot fix it and see no provider anywhere, so their
// sentence names none and says who can help; its admins set it in Settings ›
// Organization, so theirs says where. The first sentence is the card's title,
// the rest its detail (desktop src/shared/own-key-card.js).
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

// status 409 is what the API answers with. It also keeps these out of Sentry,
// whose Express handler reports only 5xx: a user's key being refused is not a
// fault in QuickMind. `company` marks an organization's key (its sentence, and
// the mark itself, so a context refused on it stays the organization's);
// `admin` picks the sentence for one of its admins.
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

// OpenAI reports an empty balance or a spend cap as a 429, told apart from a
// real rate limit only by the error code in the body.
function _openAiQuota(body) {
  return /insufficient_quota|billing|spend_limit|credit_balance/i.test(String(body || ''));
}

// OpenAI gates some models (streaming them, in particular) behind verifying
// the organisation, and answers an unverified one with a 400 that says so.
function _openAiVerification(body) {
  const s = String(body || '');
  return /organi[sz]ation/i.test(s) && /\bverif(y|ied|ication)\b/i.test(s);
}

/**
 * The BYOK code for a provider's failed answer to a request on the user's key,
 * or null when the failure is not about the key (QuickMind's request was wrong,
 * the provider is down): those keep their ordinary handling.
 */
function classifyProviderStatus(provider, status, body) {
  // Longer than the model reads: a fact about the request, not the key, and
  // never a reason to switch model on the person's own (promptTooLong.js).
  if (require('./promptTooLong').isPromptTooLong(status, body)) return 'byok_too_long';
  switch (status) {
    case 400: return provider === 'openai' && _openAiVerification(body) ? 'byok_model_unavailable' : null;
    case 401: return 'byok_invalid_key';
    case 402: return 'byok_no_credit';
    // OpenRouter answers 403 when its moderation flags the INPUT, which says
    // nothing about the key. Anthropic and OpenAI answer 403 when the key's
    // organisation or project may not do this.
    case 403: return provider === 'openrouter' ? null : 'byok_invalid_key';
    case 404: return 'byok_model_unavailable';
    case 429: return provider === 'openai' && _openAiQuota(body) ? 'byok_no_credit' : 'byok_rate_limited';
    default: return null;
  }
}

/**
 * What a key check's HTTP answer means for saving the key:
 *   ok        — works; save it
 *   no_credit — the key is real but its account cannot pay; save it, flagged
 *   invalid   — rejected; do not save it
 *   retry     — could not tell (rate limit, provider trouble); do not save it
 */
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
