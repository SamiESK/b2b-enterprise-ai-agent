'use strict';

/**
 * llmAuth.js — whose key pays for an AI request (ADR 0022).
 *
 * The answer rides an AsyncLocalStorage context, so the main answer AND every
 * call it spawns (titles, memory extraction after the response, the step loop)
 * use the same key without threading it through a dozen signatures. Requests
 * with no context, and every route that never opts in (dictation, voice,
 * the daily brief), run on QuickMind's key.
 *
 * TWO RULES THIS FILE EXISTS TO KEEP
 *
 *  1. A key is only ever bound with run(), from withLlmAuth, which gives the
 *     request its own fresh context. Never enterWith(): that changes the
 *     context the CALLER is in, and behind a proxy that reuses one upstream
 *     connection for many users, the next request on that socket would inherit
 *     the previous user's key.
 *
 *  2. Fail closed. When a user has switched their own key on, or their
 *     company has set its key (ADR 0037 addendum), and it cannot be used, the
 *     request stops with a clear code. It never quietly runs on QuickMind's
 *     key instead, and never quietly switches model on theirs.
 *     (A request whose point is not AI work, saving a meeting, goes on and
 *     only its AI calls fail with the code: withLlmAuthOrRefusal.)
 */

const { AsyncLocalStorage } = require('async_hooks');
const R = require('./llmKeyRules');
const { getPlan } = require('./config');

const _ctx = new AsyncLocalStorage();
const PLATFORM = Object.freeze({ source: 'platform' });

/** A context on a key that is not QuickMind's. The key is not enumerable: it
 *  cannot end up in a JSON.stringify or a spread by accident.
 *
 *  With `companyId` it is the person's COMPANY's key (ADR 0037 addendum),
 *  `owner: 'company'`. It is still source 'user', on purpose: every rule for
 *  "not QuickMind's key" (never fall back to it, never switch model, nothing
 *  of QuickMind's spent, no cost ceiling) holds for both, and every reader of
 *  paidByUser() keeps it without knowing companies exist. What differs is who
 *  is told (byokError's company sentence), where a provider's verdict is
 *  stored (_markStatus) and what a usage row says paid (payerOf). */
function userAuth({ userId, provider, status, apiKey, workspaceId, companyId, role, keys, models }) {
  // workspaceId: the Anthropic workspace a key made outside any workspace
  // must name on every request. Not a secret.
  const auth = { source: 'user', userId, provider, status: status || 'ok', workspaceId: workspaceId || null };
  if (companyId) {
    auth.owner = 'company'; auth.companyId = companyId; auth.admin = role === 'admin';
    // What the admins chose per task (companyModels); not a secret.
    if (models) auth.models = Object.freeze({ ...models });
  }
  Object.defineProperty(auth, 'apiKey', { value: apiKey, enumerable: false });
  // A company's keys, one per provider (ADR 0037 addendum 2026-11-06, phase
  // 2): each a context of its own, the shape a single key has, so everything
  // that reads one (the adapters, the OpenRouter client, the verdict on the
  // key) works on the one routeFor picks. Not enumerable: never in a spread.
  if (companyId && Array.isArray(keys) && keys.length) {
    const byProvider = new Map();
    for (const k of keys) {
      byProvider.set(k.provider, userAuth({ userId, provider: k.provider, status: k.status, apiKey: k.apiKey, workspaceId: k.workspaceId, companyId, role, models }));
    }
    Object.defineProperty(auth, '_keys', { value: byProvider, enumerable: false });
  }
  return Object.freeze(auth);
}

// The byokError options for a context: an organization's key gets the
// organization's sentence, and one of its admins is told where to fix it.
function _who(auth) {
  return auth && auth.owner === 'company' ? { company: true, admin: !!auth.admin } : undefined;
}

function currentLlmAuth() {
  return _ctx.getStore() || PLATFORM;
}

function runWithLlmAuth(auth, fn) {
  return _ctx.run(auth || PLATFORM, fn);
}

function paidByUser(auth = currentLlmAuth()) {
  return !!auth && auth.source === 'user';
}

/** Who pays for AI work in `auth`'s context, as usage_events.paid_by records
 *  it: 'quickmind', 'user' (their own key) or 'company' (their company's). */
function payerOf(auth = currentLlmAuth()) {
  if (!paidByUser(auth)) return 'quickmind';
  return auth.owner === 'company' ? 'company' : 'user';
}

async function _resolve(subject, keys) {
  if (!subject) return PLATFORM;
  const row = await keys.activeKeyForSubject(subject);
  if (!row) return PLATFORM;
  // A company's key (ADR 0037 addendum): the company chose it for all its
  // people, so the plan's rules for PERSONAL keys (the enterprise plan has
  // none) do not apply to it. The same fail-closed checks do.
  if (row.owner === 'company') {
    const who = { company: true, admin: row.role === 'admin' };
    const keys = Array.isArray(row.keys) && row.keys.length ? row.keys : [row];
    for (const k of keys) if (!R.USABLE.has(k.provider)) throw R.byokError('byok_provider_unsupported', k.provider, who);
    // Every key refused: stop now, as one refused key always did. With one of
    // several refused, only the calls that would run on it stop (routeFor).
    if (keys.every((k) => k.status === 'invalid')) throw R.byokError('byok_invalid_key', row.provider, who);
    return userAuth(row);
  }
  const plan = getPlan(row.plan);
  if (!row.provider) {
    // Bring Your Own has no QuickMind AI to fall back on: without a key
    // switched on, AI requests stop until one is.
    if (plan.ownKeyRequired) throw R.byokError('byok_key_required', null);
    return PLATFORM;
  }
  // A key saved on a paid plan, after a move to Free: Free's AI, on QuickMind's
  // key and under Free's limits. The key stays saved for when they come back.
  if (!plan.ownKey) return PLATFORM;
  if (!R.USABLE.has(row.provider)) throw R.byokError('byok_provider_unsupported', row.provider);
  // Already rejected by the provider: no point spending a round trip to hear it again.
  if (row.status === 'invalid') throw R.byokError('byok_invalid_key', row.provider);
  return userAuth(row);
}

/**
 * Express middleware for the routes whose AI work runs on the user's key:
 * command mode, QuickDot, chat, meetings and memory import. Runs the rest of
 * the request inside its own context.
 *
 * Refusals are HTTP 409 with a `code`, never 401: the clients treat 401 as
 * "signed out". A database failure goes to the error handler, which also
 * stops the request: an unknown answer to "whose key?" is not "ours".
 */
function withLlmAuth(req, res, next) {
  const subject = req.user && req.user.sub;
  _resolve(subject, require('./llmKeys')).then(
    (auth) => _ctx.run(auth, next),
    (err) => {
      if (err && err.byok) return res.status(409).json({ error: err.message, code: err.code });
      return next(err);
    }
  );
}

/**
 * withLlmAuth for a route whose main job is not AI work: saving a meeting's
 * transcript (POST /api/meetings/summarize). A key that cannot be used does
 * not stop the request. The request runs in a context where every AI call
 * fails with that key's code, so the transcript is still saved, the notes come
 * back failed with the code, and nothing moves to QuickMind's key. A failed
 * lookup still goes to the error handler, as in withLlmAuth.
 */
function withLlmAuthOrRefusal(req, res, next) {
  const subject = req.user && req.user.sub;
  _resolve(subject, require('./llmKeys')).then(
    (auth) => _ctx.run(auth, next),
    (err) => (err && err.byok ? _ctx.run(_refused(err), next) : next(err))
  );
}

// A user context with no usable key: openRouterKey throws `code` for every call
// (in the company's words when it was the company's key).
function _refused(err) {
  const auth = { source: 'user', provider: err.provider || null, refusal: err.code };
  if (err.company) { auth.owner = 'company'; auth.admin = !!err.admin; }
  return Object.freeze(auth);
}

/**
 * For AI work that is a side effect of a request rather than its point (the
 * history list retitling old conversations): the context to run it in, or
 * null to skip it. Unlike withLlmAuth it never fails the request, and a key
 * that cannot be used, or a lookup that fails, skips the work. It is never
 * moved to QuickMind's key.
 */
async function llmAuthFor(subject) {
  try {
    return await _resolve(subject, require('./llmKeys'));
  } catch {
    return null;
  }
}

/**
 * For AI work QuickMind starts on its own schedule (ADR 0023), with no request
 * to refuse: the context to run it in, or THROWS the byok error (`err.byok`,
 * `err.code`) the caller records against the run. Same rules as withLlmAuth:
 * Bring Your Own with no usable key gets no AI at all, never QuickMind's key.
 */
async function resolveLlmAuth(subject) {
  return _resolve(subject, require('./llmKeys'));
}

/**
 * 'anthropic' or 'openai' when the AI work in `auth`'s context runs on the
 * user's own key with that provider directly; null on QuickMind's key or an
 * OpenRouter key (both go through OpenRouter). A refused context throws its
 * code, so no call can start in it.
 */
function directProvider(auth = currentLlmAuth()) {
  if (!paidByUser(auth)) return null;
  if (auth.refusal) throw R.byokError(auth.refusal, auth.provider, _who(auth));
  return auth.provider === 'anthropic' || auth.provider === 'openai' ? auth.provider : null;
}

/**
 * Which key a call for `modelId` runs on in `auth`'s context: { auth, direct }.
 * `auth` is the key's own context (a company's key for that model, picked by
 * companyModels.pickProvider; anything else, the context itself); `direct` is
 * 'anthropic' or 'openai' for a call straight to that provider, null for
 * OpenRouter (QuickMind's key, or an OpenRouter key). A refused context, or a
 * company's key that was refused, throws its code: the call never moves to
 * another key or model.
 */
function routeFor(auth, modelId) {
  if (!paidByUser(auth)) return { auth, direct: null };
  if (auth.refusal) throw R.byokError(auth.refusal, auth.provider, _who(auth));
  let a = auth;
  if (auth._keys && auth._keys.size) {
    const provider = require('./companyModels').pickProvider(modelId, new Set(auth._keys.keys()));
    a = auth._keys.get(provider) || auth;
    if (a.status === 'invalid') throw R.byokError('byok_invalid_key', a.provider, _who(a));
  }
  return { auth: a, direct: a.provider === 'anthropic' || a.provider === 'openai' ? a.provider : null };
}

/** The user's key for a direct call to `provider`. QuickMind has no Anthropic
 *  or OpenAI key of its own, so anything else throws. */
function providerKey(auth, provider) {
  if (!paidByUser(auth)) throw R.byokError('byok_unavailable', provider);
  if (auth.refusal) throw R.byokError(auth.refusal, auth.provider, _who(auth));
  if (auth.provider !== provider || !auth.apiKey) throw R.byokError('byok_unavailable', auth.provider, _who(auth));
  return auth.apiKey;
}

/** The OpenRouter key for a call made in `auth`'s context. */
function openRouterKey(auth = currentLlmAuth()) {
  if (paidByUser(auth)) {
    if (auth.refusal) throw R.byokError(auth.refusal, auth.provider, _who(auth));
    if (auth.provider !== 'openrouter' || !auth.apiKey) throw R.byokError('byok_unavailable', auth.provider, _who(auth));
    return auth.apiKey;
  }
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY not configured.');
  return key;
}

/**
 * A provider refused a request made on the user's key. Returns the BYOK error
 * to throw (and records a lasting problem on the key, so Settings shows it),
 * or null when the refusal is not about the key and keeps its usual handling.
 */
function userKeyFailure(auth, httpStatus, bodyText) {
  if (!paidByUser(auth)) return null;
  const code = R.classifyProviderStatus(auth.provider, httpStatus, bodyText);
  if (!code) return null;
  const lasting = { byok_invalid_key: 'invalid', byok_no_credit: 'no_credit' }[code];
  if (lasting) _markStatus(auth, lasting);
  return R.byokError(code, auth.provider, _who(auth));
}

// A key flagged no_credit that works again (they topped up) is cleared on its
// first success; once per context, so a long answer does not write per call.
const _okNoted = new WeakSet();
function noteUserKeyOk(auth = currentLlmAuth()) {
  if (!paidByUser(auth) || auth.status === 'ok' || _okNoted.has(auth)) return;
  _okNoted.add(auth);
  _markStatus(auth, 'ok');
}

// The verdict goes on the key the call used: the company's key is the
// company's row (shown in the License Manager), never the person's.
function _markStatus(auth, status) {
  try {
    if (auth.owner === 'company') {
      if (!auth.companyId) return;   // a refused context has no key to mark
      require('./companyAiKey').markStatus(auth.companyId, auth.provider, status).catch(() => {});
      return;
    }
    if (!auth.userId) return;   // a refused context has no key to mark
    require('./llmKeys').markStatus(auth.userId, auth.provider, status).catch(() => {});
  } catch { /* best effort */ }
}

module.exports = {
  PLATFORM, userAuth, currentLlmAuth, runWithLlmAuth, paidByUser, payerOf,
  withLlmAuth, withLlmAuthOrRefusal, llmAuthFor, resolveLlmAuth, openRouterKey, directProvider, routeFor, providerKey,
  userKeyFailure, noteUserKeyOk,
};
