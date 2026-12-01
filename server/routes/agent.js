'use strict';

/**
 * routes/agent.js — POST /api/agent/step: one look of QuickMind Assistant's
 * looking and clicking (ADR 0025). The desktop sends a screenshot of the window
 * it is working in; this answers with what to do next (agentStep.js).
 *
 * Fails closed (invariant 1). No model is called unless the plan has the
 * Assistant, the quota and the day's looks can be read and are not spent, and
 * the run token is this user's, unexpired and under its limits.
 */

const express = require('express');
const authenticate = require('../middleware/authenticate');
const { upsertUser } = require('../conversationSync');
const { withLlmAuth } = require('../llmAuth');
const { llmCompletion, effectiveModelId } = require('../llmGateway');
const { getPlan, ASSISTANT } = require('../config');
const { assistantEnabled } = require('../assistantCapabilities');
const { getUserPlan } = require('../planGate');
const { checkQuota, meterLLM } = require('../usageMeter');
const { pool } = require('../db');
const logger = require('../logger');
const A = require('../agentStep');

const router = express.Router();
router.use(authenticate);

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

const LIMIT_MESSAGES = {
  run_mismatch: 'That run belongs to another account.',
  run_expired: 'That was taking too long, so QuickMind stopped.',
  step_limit: `QuickMind took ${A.LIMITS.stepsPerRun} steps without finishing, so it stopped.`,
  vision_limit: `QuickMind looked ${A.LIMITS.visionStepsPerRun} times without finishing, so it stopped.`,
};

/** Looks this user took in the last 24 hours (one usage event each). Throws when unreadable. */
async function looksToday(userId) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM usage_events
      WHERE user_id = $1 AND endpoint = 'computer-agent' AND created_at > now() - interval '24 hours'`,
    [userId]
  );
  return rows && rows[0] ? Number(rows[0].n) || 0 : 0;
}

router.post('/step', withLlmAuth, async (req, res) => {
  // QuickMind Assistant is switched off (alpha, 2026-10-13): no look is
  // answered, and the route answers as if it did not exist.
  if (!assistantEnabled()) return res.status(404).json({ error: 'Not found' });
  let userId;
  try { userId = await resolveUserId(req); }
  catch { return res.status(503).json({ error: 'Could not check your account.', code: 'unavailable' }); }

  // 1. The plan has the Assistant. getUserPlan reads 'free' when the DB fails,
  //    and Free has no Assistant, so an unreadable plan is a no.
  let plan;
  try { plan = getPlan(await getUserPlan(userId)); }
  catch { return res.status(503).json({ error: 'Could not check your plan.', code: 'gate_unavailable' }); }
  if (!plan || plan.assistant !== true) {
    return res.status(403).json({ error: 'QuickMind Assistant comes with Pro.', code: 'plan_required' });
  }

  // 2. The request.
  const r = A.readStepRequest(req.body);
  if (!r.ok) return res.status(400).json({ error: 'That step could not be read.', code: r.error });
  const step = r.value;

  // 3. The run: signed by this server, this user's, under its limits.
  const key = A.runKey();
  if (!key) return res.status(503).json({ error: 'Looking and clicking is not set up on this server.', code: 'unavailable' });
  let prev = null;
  if (step.run) {
    prev = A.verifyRun(step.run, key);
    if (!prev) return res.status(400).json({ error: 'That run could not be continued.', code: 'run_invalid' });
  }
  const next = A.advanceRun(prev, { userId });
  if (next.error) return res.status(429).json({ error: LIMIT_MESSAGES[next.error] || 'That run reached its limit.', code: next.error });

  // 4. The quota and the day's looks: both read, or no call.
  try {
    const q = await checkQuota(userId);
    if (!q || !q.ok) return res.status(429).json({ error: (q && q.reason) || 'You have reached your limit for now.', code: (q && q.code) || 'quota' });
    if (await looksToday(userId) >= ASSISTANT.visionStepsPerDay) {
      return res.status(429).json({ error: 'QuickMind Assistant has done all the looking and clicking it can today. It resets within 24 hours.', code: 'daily_limit' });
    }
  } catch {
    return res.status(503).json({ error: 'Could not check your usage.', code: 'quota_unavailable' });
  }

  // 5. The model. Metered whenever a call was made, readable answer or not.
  const model = ASSISTANT.visionModel;
  let usage = null;
  let text = null;
  try {
    text = await llmCompletion(A.systemPrompt(step.screenshot), A.userContent(step), model, 1200, { onUsage: (u) => { usage = u; } });
  } catch (e) {
    if (e && e.byok) return res.status(409).json({ error: e.message, code: e.code });
    logger.warn('agent', `step model call failed: ${e && e.message}`);
    return res.status(502).json({ error: 'QuickMind could not work out the next step.', code: 'model_failed' });
  } finally {
    if (usage || text != null) {
      try {
        meterLLM(userId, {
          model: effectiveModelId(model), endpoint: 'computer-agent', usage,
          inputTokens: 1800, outputText: text || '', images: 1,
          countRequest: false,   // the command that started the run already counted
        });
      } catch { /* accounting only */ }
    }
  }

  let out;
  try { out = A.parseStepReply(text, step.screenshot); }
  catch (e) {
    logger.warn('agent', `step reply unreadable: ${e.message}`);
    return res.status(502).json({ error: 'QuickMind could not work out the next step.', code: 'model_unreadable' });
  }
  logger.info('agent', `step ${next.run.steps} run=${next.run.rid} actions=${out.actions.length}${out.done ? ' done' : ''}${out.ask ? ' ask' : ''}`);
  return res.json({ run: A.signRun(next.run, key), step: next.run.steps, ...out });
});

module.exports = router;
module.exports.looksToday = looksToday;
