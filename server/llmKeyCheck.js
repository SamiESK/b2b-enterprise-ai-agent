'use strict';


const R = require('./llmKeyRules');
const logger = require('./logger');
const { scrub } = require('./secretScrub');

const CHECK_TIMEOUT_MS = 10_000;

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
  } catch { }
  return { outcome: 'retry' };
}

function _errText(err) {
  let body = '';
  try { body = JSON.stringify(err.error || ''); } catch { }
  return `${body} ${err.message || ''}`;
}
function _needsWorkspace(err) {
  return /not scoped to a workspace|anthropic-workspace-id/i.test(_errText(err));
}
function _mentionsWorkspace(err) {
  return /workspace/i.test(_errText(err));
}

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

async function checkAnthropic(apiKey, opts = {}) {
  const sdk = require('@anthropic-ai/sdk');
  const Anthropic = sdk.default || sdk;
  const client = new Anthropic({
    apiKey, authToken: null, baseURL: 'https://api.anthropic.com', maxRetries: 0, timeout: CHECK_TIMEOUT_MS,
    logLevel: 'warn',
    ...(opts.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': opts.workspaceId } } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  try {
    await client.models.list({ limit: 1 });
    return { outcome: 'ok' };
  } catch (err) {
    if (err instanceof Anthropic.APIConnectionError) return _noAnswer('anthropic', _why(err), apiKey);
    if (err instanceof Anthropic.APIError && err.status === 400 && _needsWorkspace(err)) return { outcome: 'needs_workspace' };
    if (opts.workspaceId && err instanceof Anthropic.APIError && [400, 403, 404].includes(err.status) && _mentionsWorkspace(err)) {
      return { outcome: 'workspace_rejected' };
    }
    if (err instanceof Anthropic.APIError) return _fromStatus('anthropic', err.status, '', apiKey);
    return _noAnswer('anthropic', _why(err), apiKey);
  }
}

function checkKey(provider, apiKey, opts = {}) {
  if (provider === 'openrouter') return checkOpenRouter(apiKey, opts.fetch);
  if (provider === 'openai') return checkOpenAI(apiKey, opts.fetch);
  if (provider === 'anthropic') return checkAnthropic(apiKey, opts);
  return Promise.resolve({ outcome: 'invalid' });
}

module.exports = { checkKey, checkOpenRouter, checkOpenAI, checkAnthropic, CHECK_TIMEOUT_MS };
