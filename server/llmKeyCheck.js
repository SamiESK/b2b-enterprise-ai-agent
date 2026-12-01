'use strict';

/**
 * llmKeyCheck.js — ask the provider whether a key works, before it is saved
 * (ADR 0022). Each check is one cheap read on the provider's own fixed host,
 * so there is no user-supplied address and no SSRF surface:
 *
 *   OpenRouter  GET https://openrouter.ai/api/v1/key — the key's details,
 *               including the credit left under its own cap
 *               (limit_remaining; null means no cap).
 *   OpenAI      GET https://api.openai.com/v1/models
 *   Anthropic   models.list through the official SDK (@anthropic-ai/sdk).
 *
 * Returns { outcome } where outcome is ok | no_credit | invalid | retry
 * (llmKeyRules.checkOutcome), or, for Anthropic: needs_workspace (a key made
 * outside any workspace, checked without one) and workspace_rejected (the
 * workspace given was refused). Never throws, never logs the key.
 *
 * A `retry` (the user sees "couldn't be reached to check the key") logs WHY:
 * the provider's status, or the network error and what caused it. It used to
 * log nothing, so the first one in production could not be told apart from a
 * firewall, a timeout or an overloaded provider. Scrubbed, and never the key.
 */

const R = require('./llmKeyRules');
const logger = require('./logger');
const { scrub } = require('./secretScrub');

const CHECK_TIMEOUT_MS = 10_000;

// An error and the chain of causes under it, e.g. "APIConnectionError
// Connection error. <- TypeError fetch failed <- Error ENOTFOUND getaddrinfo ...".
function _why(err) {
  const parts = [];
  for (let e = err, i = 0; e && i < 4; e = e.cause, i++) {
    parts.push([e.name, e.code, e.message].filter(Boolean).join(' '));
  }
  return parts.join(' <- ') || String(err);
}

function _noAnswer(provider, why, apiKey) {
  try {
    const text = scrub(String(why)).split(String(apiKey || '\u0000')).join('[key]');
    logger.warn('ai-keys', `${provider} key check got no answer: ${text.slice(0, 300)}`);
  } catch { /* logging must never fail the check */ }
  return { outcome: 'retry' };
}

function _errText(err) {
  let body = '';
  try { body = JSON.stringify(err.error || ''); } catch { /* unreadable body */ }
  return `${body} ${err.message || ''}`;
}
function _needsWorkspace(err) {
  return /not scoped to a workspace|anthropic-workspace-id/i.test(_errText(err));
}
function _mentionsWorkspace(err) {
  return /workspace/i.test(_errText(err));
}

/** An HTTP status as an outcome; an unexpected one is logged like no answer. */
function _fromStatus(provider, status, body, apiKey) {
  const outcome = R.checkOutcome(provider, status, body);
  return outcome === 'retry' ? _noAnswer(provider, `HTTP ${status}`, apiKey) : { outcome };
}

async function _bodyText(res) {
  try { return (await res.text()).slice(0, 2000); } catch { return ''; }
}

async function checkOpenRouter(apiKey, fetchImpl = fetch) {
  try {
    const res = await fetchImpl('https://openrouter.ai/api/v1/key', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) return _fromStatus('openrouter', res.status, await _bodyText(res), apiKey);
    const body = await res.json().catch(() => ({}));
    const left = body && body.data ? body.data.limit_remaining : null;
    // A key with a spending cap it has used up is real but cannot pay.
    return { outcome: typeof left === 'number' && left <= 0 ? 'no_credit' : 'ok' };
  } catch (err) {
    return _noAnswer('openrouter', _why(err), apiKey);
  }
}

async function checkOpenAI(apiKey, fetchImpl = fetch) {
  try {
    const res = await fetchImpl('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (res.ok) return { outcome: 'ok' };
    return _fromStatus('openai', res.status, await _bodyText(res), apiKey);
  } catch (err) {
    return _noAnswer('openai', _why(err), apiKey);
  }
}

// opts.fetch reaches the SDK's own `fetch` option, which is how the tests drive
// the real SDK (its typed errors included) without a network.
async function checkAnthropic(apiKey, opts = {}) {
  const sdk = require('@anthropic-ai/sdk');
  const Anthropic = sdk.default || sdk;
  // authToken: null, so an ANTHROPIC_AUTH_TOKEN in the server's environment can
  // never ride along with the user's key (the API rejects both together). The
  // host is pinned: the SDK otherwise honours ANTHROPIC_BASE_URL or a local
  // profile, either of which would send the user's key somewhere else.
  const client = new Anthropic({
    apiKey, authToken: null, baseURL: 'https://api.anthropic.com', maxRetries: 0, timeout: CHECK_TIMEOUT_MS,
    logLevel: 'warn',
    // A key made outside any workspace names one on every request.
    ...(opts.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': opts.workspaceId } } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  try {
    await client.models.list({ limit: 1 });
    return { outcome: 'ok' };
  } catch (err) {
    // Connection trouble (timeouts included) is a subclass of APIError with no
    // status, so it is told apart first.
    if (err instanceof Anthropic.APIConnectionError) return _noAnswer('anthropic', _why(err), apiKey);
    // A real key that is not scoped to a workspace: Anthropic answers 400 and
    // asks for an anthropic-workspace-id header. It is the key's setup, not a
    // missing answer, so it gets its own outcome and sentence.
    if (err instanceof Anthropic.APIError && err.status === 400 && _needsWorkspace(err)) return { outcome: 'needs_workspace' };
    // A workspace was given and Anthropic refused it (wrong ID, or one this key
    // cannot use): about the workspace, not the key.
    if (opts.workspaceId && err instanceof Anthropic.APIError && [400, 403, 404].includes(err.status) && _mentionsWorkspace(err)) {
      return { outcome: 'workspace_rejected' };
    }
    if (err instanceof Anthropic.APIError) return _fromStatus('anthropic', err.status, '', apiKey);
    return _noAnswer('anthropic', _why(err), apiKey);
  }
}

/** Check `apiKey` with `provider`. */
function checkKey(provider, apiKey, opts = {}) {
  if (provider === 'openrouter') return checkOpenRouter(apiKey, opts.fetch);
  if (provider === 'openai') return checkOpenAI(apiKey, opts.fetch);
  if (provider === 'anthropic') return checkAnthropic(apiKey, opts);
  return Promise.resolve({ outcome: 'invalid' });
}

module.exports = { checkKey, checkOpenRouter, checkOpenAI, checkAnthropic, CHECK_TIMEOUT_MS };
