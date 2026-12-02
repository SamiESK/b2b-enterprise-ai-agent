'use strict';


const { AsyncLocalStorage } = require('async_hooks');
const R = require('./llmKeyRules');
const { getPlan } = require('./config');

const _ctx = new AsyncLocalStorage();
const PLATFORM = Object.freeze({ source: 'platform' });

function userAuth({ userId, provider, status, apiKey, workspaceId, companyId, role, keys, models }) {
  const auth = { source: 'user', userId, provider, status: status || 'ok', workspaceId: workspaceId || null };
  if (companyId) {
    auth.owner = 'company'; auth.companyId = companyId; auth.admin = role === 'admin';
    if (models) auth.models = Object.freeze({ ...models });
  }
  Object.defineProperty(auth, 'apiKey', { value: apiKey, enumerable: false });
  if (companyId && Array.isArray(keys) && keys.length) {
    const byProvider = new Map();
    for (const k of keys) {
      byProvider.set(k.provider, userAuth({ userId, provider: k.provider, status: k.status, apiKey: k.apiKey, workspaceId: k.workspaceId, companyId, role, models }));
    }
    Object.defineProperty(auth, '_keys', { value: byProvider, enumerable: false });
  }
  return Object.freeze(auth);
}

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

function payerOf(auth = currentLlmAuth()) {
  if (!paidByUser(auth)) return 'quickmind';
  return auth.owner === 'company' ? 'company' : 'user';
}

async function _resolve(subject, keys) {
  if (!subject) return PLATFORM;
  const row = await keys.activeKeyForSubject(subject);
  if (!row) return PLATFORM;
  if (row.owner === 'company') {
    const who = { company: true, admin: row.role === 'admin' };
    const keys = Array.isArray(row.keys) && row.keys.length ? row.keys : [row];
    for (const k of keys) if (!R.USABLE.has(k.provider)) throw R.byokError('byok_provider_unsupported', k.provider, who);
    if (keys.every((k) => k.status === 'invalid')) throw R.byokError('byok_invalid_key', row.provider, who);
    return userAuth(row);
  }
  const plan = getPlan(row.plan);
  if (!row.provider) {
    if (plan.ownKeyRequired) throw R.byokError('byok_key_required', null);
    return PLATFORM;
  }
  if (!plan.ownKey) return PLATFORM;
  if (!R.USABLE.has(row.provider)) throw R.byokError('byok_provider_unsupported', row.provider);
  if (row.status === 'invalid') throw R.byokError('byok_invalid_key', row.provider);
  return userAuth(row);
}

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

function withLlmAuthOrRefusal(req, res, next) {
  const subject = req.user && req.user.sub;
  _resolve(subject, require('./llmKeys')).then(
    (auth) => _ctx.run(auth, next),
    (err) => (err && err.byok ? _ctx.run(_refused(err), next) : next(err))
  );
}

function _refused(err) {
  const auth = { source: 'user', provider: err.provider || null, refusal: err.code };
  if (err.company) { auth.owner = 'company'; auth.admin = !!err.admin; }
  return Object.freeze(auth);
}

async function llmAuthFor(subject) {
  try {
    return await _resolve(subject, require('./llmKeys'));
  } catch {
    return null;
  }
}

async function resolveLlmAuth(subject) {
  return _resolve(subject, require('./llmKeys'));
}

function directProvider(auth = currentLlmAuth()) {
  if (!paidByUser(auth)) return null;
  if (auth.refusal) throw R.byokError(auth.refusal, auth.provider, _who(auth));
  return auth.provider === 'anthropic' || auth.provider === 'openai' ? auth.provider : null;
}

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

function providerKey(auth, provider) {
  if (!paidByUser(auth)) throw R.byokError('byok_unavailable', provider);
  if (auth.refusal) throw R.byokError(auth.refusal, auth.provider, _who(auth));
  if (auth.provider !== provider || !auth.apiKey) throw R.byokError('byok_unavailable', auth.provider, _who(auth));
  return auth.apiKey;
}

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

function userKeyFailure(auth, httpStatus, bodyText) {
  if (!paidByUser(auth)) return null;
  const code = R.classifyProviderStatus(auth.provider, httpStatus, bodyText);
  if (!code) return null;
  const lasting = { byok_invalid_key: 'invalid', byok_no_credit: 'no_credit' }[code];
  if (lasting) _markStatus(auth, lasting);
  return R.byokError(code, auth.provider, _who(auth));
}

const _okNoted = new WeakSet();
function noteUserKeyOk(auth = currentLlmAuth()) {
  if (!paidByUser(auth) || auth.status === 'ok' || _okNoted.has(auth)) return;
  _okNoted.add(auth);
  _markStatus(auth, 'ok');
}

function _markStatus(auth, status) {
  try {
    if (auth.owner === 'company') {
      if (!auth.companyId) return;
      require('./companyAiKey').markStatus(auth.companyId, auth.provider, status).catch(() => {});
      return;
    }
    if (!auth.userId) return;
    require('./llmKeys').markStatus(auth.userId, auth.provider, status).catch(() => {});
  } catch { }
}

module.exports = {
  PLATFORM, userAuth, currentLlmAuth, runWithLlmAuth, paidByUser, payerOf,
  withLlmAuth, withLlmAuthOrRefusal, llmAuthFor, resolveLlmAuth, openRouterKey, directProvider, routeFor, providerKey,
  userKeyFailure, noteUserKeyOk,
};
