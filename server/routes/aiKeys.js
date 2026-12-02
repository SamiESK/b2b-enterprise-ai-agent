'use strict';


const express = require('express');
const authenticate = require('../middleware/authenticate');
const logger = require('../logger');
const keys = require('../llmKeys');
const R = require('../llmKeyRules');
const { checkKey } = require('../llmKeyCheck');
const { hit } = require('../rateLimit');
const { getUserPlan } = require('../planGate');
const { getPlan, OPENROUTER, MODEL_PICKS, RETIRED_PICKS } = require('../config');
const { directModel, TARGETS } = require('../llmModels');

const router = express.Router();
router.use(authenticate);

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

const CHECKS = { max: 10, windowSeconds: 600 };

const MESSAGES = {
  key_missing: 'Paste your key.',
  key_malformed: "That doesn't look like an API key. Copy it again from your provider.",
  key_wrong_provider: 'That key belongs to a different provider.',
  key_rejected: (p) => `${R.LABELS[p]} rejected that key. Check you copied all of it.`,
  check_unavailable: (p) => `${R.LABELS[p]} couldn't be reached to check the key. Try again in a moment.`,
  key_needs_workspace: 'This Anthropic key isn\'t tied to a workspace. Add the ID of the workspace to use, or paste a key made inside a workspace.',
  workspace_malformed: 'That doesn\'t look like a workspace ID. It starts with wrkspc_ (console.anthropic.com → Settings → Workspaces).',
  workspace_not_supported: 'Only Anthropic keys take a workspace ID.',
  workspace_rejected: 'Anthropic didn\'t accept that workspace for this key. Check its ID in console.anthropic.com → Settings → Workspaces.',
  too_many_checks: 'Too many key checks. Try again in a few minutes.',
  plan_required: 'Using your own AI key needs the Bring Your Own, Pro or Max plan.',
};

function sendError(res, status, code, provider) {
  const m = MESSAGES[code];
  return res.status(status).json({ error: typeof m === 'function' ? m(provider) : m, code });
}

function providers() {
  return R.PROVIDERS.map((id) => ({
    id,
    label: R.LABELS[id],
    usable: R.USABLE.has(id),
    needsTrainingAck: R.NEEDS_TRAINING_ACK.has(id),
  }));
}

function runsAs(provider) {
  if (provider !== 'anthropic' && provider !== 'openai') return null;
  const name = (id) => require('../aiServices').modelDisplayName(id);
  const t = TARGETS[provider];
  const out = { auto: `${name(directModel(provider, t.fast).id)} or ${name(directModel(provider, t.smart).id)}, per task` };
  for (const id of MODEL_PICKS.slice(1)) if (OPENROUTER.models[id]) out[id] = name(directModel(provider, OPENROUTER.models[id]).id);
  for (const [old, now] of Object.entries(RETIRED_PICKS)) if (now !== 'auto' && out[now]) out[old] = out[now];
  return out;
}

async function snapshot(userId) {
  const [list, planName] = await Promise.all([keys.listKeys(userId), getUserPlan(userId)]);
  const plan = getPlan(planName);
  const active = list.find((k) => k.active);
  return {
    keys: list,
    active: active ? active.provider : null,
    providers: providers(),
    plan: { name: planName, allowed: !!plan.ownKey, required: !!plan.ownKeyRequired },
    runsAs: runsAs(active && active.provider),
  };
}

async function planAllows(userId) {
  return !!getPlan(await getUserPlan(userId)).ownKey;
}

function fail(res, next, err) {
  if (err && err.status && err.status < 500 && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err && err.status === 503 && err.code) return res.status(503).json({ error: err.message, code: err.code });
  return next(err);
}

router.get('/', async (req, res, next) => {
  try {
    res.json(await snapshot(await resolveUserId(req)));
  } catch (err) { fail(res, next, err); }
});

router.post('/active', async (req, res, next) => {
  try {
    const body = req.body || {};
    const provider = body.provider === null ? null : body.provider;
    if (provider !== null && !R.isProvider(provider)) return res.status(400).json({ error: 'Unknown provider.', code: 'unknown_provider' });
    const userId = await resolveUserId(req);
    if (provider !== null && !(await planAllows(userId))) return sendError(res, 403, 'plan_required');
    await keys.setActive(userId, provider, { acknowledgeTraining: body.acknowledgeTraining === true });
    res.json(await snapshot(userId));
  } catch (err) { fail(res, next, err); }
});

router.put('/:provider', async (req, res, next) => {
  const apiKey = R.cleanKey(req.body && req.body.apiKey);
  if (req.body) delete req.body.apiKey;
  const workspaceId = R.cleanWorkspaceId(req.body && req.body.workspaceId);
  try {
    const { provider } = req.params;
    if (!R.isProvider(provider)) return res.status(400).json({ error: 'Unknown provider.', code: 'unknown_provider' });
    const problem = R.keyProblem(provider, apiKey) || R.workspaceProblem(provider, workspaceId);
    if (problem) return sendError(res, 400, problem, provider);

    const userId = await resolveUserId(req);
    if (!(await planAllows(userId))) return sendError(res, 403, 'plan_required');
    const rl = await hit('aikeycheck', userId, CHECKS);
    if (!rl.ok) return sendError(res, 429, 'too_many_checks', provider);

    const { outcome } = await checkKey(provider, apiKey, { workspaceId });
    if (outcome === 'invalid') return sendError(res, 400, 'key_rejected', provider);
    if (outcome === 'needs_workspace') return sendError(res, 400, 'key_needs_workspace', provider);
    if (outcome === 'workspace_rejected') return sendError(res, 400, 'workspace_rejected', provider);
    if (outcome === 'retry') return sendError(res, 503, 'check_unavailable', provider);

    await keys.saveKey(userId, provider, apiKey, outcome === 'no_credit' ? 'no_credit' : 'ok', { workspaceId });
    logger.info('ai-keys', `saved ${provider} key for ${userId} (${outcome})`);
    res.json(await snapshot(userId));
  } catch (err) { fail(res, next, err); }
});

router.post('/:provider/check', async (req, res, next) => {
  try {
    const { provider } = req.params;
    if (!R.isProvider(provider)) return res.status(400).json({ error: 'Unknown provider.', code: 'unknown_provider' });
    const userId = await resolveUserId(req);
    const stored = await keys.readKey(userId, provider);
    if (!stored) return res.status(404).json({ error: `No ${R.LABELS[provider]} key saved.`, code: 'key_not_found' });

    const rl = await hit('aikeycheck', userId, CHECKS);
    if (!rl.ok) return sendError(res, 429, 'too_many_checks', provider);

    const { outcome } = await checkKey(provider, stored.apiKey, { workspaceId: stored.workspaceId });
    if (outcome === 'needs_workspace') return sendError(res, 400, 'key_needs_workspace', provider);
    if (outcome === 'workspace_rejected') return sendError(res, 400, 'workspace_rejected', provider);
    if (outcome === 'retry') return sendError(res, 503, 'check_unavailable', provider);
    await keys.recordCheck(userId, provider, outcome);
    res.json(await snapshot(userId));
  } catch (err) { fail(res, next, err); }
});

router.delete('/:provider', async (req, res, next) => {
  try {
    const { provider } = req.params;
    if (!R.isProvider(provider)) return res.status(400).json({ error: 'Unknown provider.', code: 'unknown_provider' });
    const userId = await resolveUserId(req);
    const removed = await keys.removeKey(userId, provider);
    if (removed) logger.info('ai-keys', `removed ${provider} key for ${userId}`);
    res.json(await snapshot(userId));
  } catch (err) { fail(res, next, err); }
});

module.exports = router;
module.exports._internal = { runsAs };
