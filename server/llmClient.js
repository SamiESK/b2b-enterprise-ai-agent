'use strict';

/**
 * llmClient.js — background (non-streaming) LLM completions.
 *
 * Everything routes through OpenRouter (see openrouterClient.js). This module
 * replaced the old anthropicClient.js, which held a parallel direct-Anthropic
 * SDK path — the app is OpenRouter-primary now, and the direct path was dead
 * weight (unfunded Anthropic accounts 400'd on it anyway).
 *
 * TWO MODEL TIERS (validated against the 2026-07-02 OpenRouter activity
 * export, where background chores were ~60% of all LLM spend):
 *
 *   quality — Claude Haiku. For calls whose output the user reads verbatim:
 *             dictation cleanup and command-mic correction.
 *   chore   — Gemini Flash (default). For everything nobody reads as prose:
 *             titles, memory extraction/reconcile, conversation summaries,
 *             the conversation matcher, meeting Keep extraction. ~60-70%
 *             cheaper than Haiku even accounting for Anthropic prompt-cache
 *             hits (Flash's flat rate beats cache-discounted Haiku).
 *
 * Each tier uses the OTHER tier's model as its overload fallback — an
 * overload is provider-specific, and background tasks care about getting AN
 * answer far more than which cheap model produced it.
 *
 * The exported names keep the historical "haiku" prefix so the ~15 call sites
 * didn't have to churn — the actual model now depends on opts.tier.
 * Env knobs: OPENROUTER_HAIKU_MODEL (quality slug), BACKGROUND_CHORE_MODEL
 * (an OPENROUTER.models key like 'gemini-flash', or a raw slug).
 */

const logger = require('./logger');
const { TOKENS, OPENROUTER } = require('./config');
// Through the gateway: OpenRouter, or the user's own Anthropic/OpenAI key (ADR 0022).
const { llmCompletion, llmCompletionWithMessages, effectiveModelId } = require('./llmGateway');
const { runQueued } = require('./llmQueue');
const { meterLLM } = require('./usageMeter');
const { currentLlmAuth, runWithLlmAuth, paidByUser } = require('./llmAuth');

const BACKGROUND_MODEL = OPENROUTER.models['claude-haiku'];
const CHORE_MODEL =
  OPENROUTER.models[process.env.BACKGROUND_CHORE_MODEL] ||
  process.env.BACKGROUND_CHORE_MODEL ||
  OPENROUTER.models['gemini-flash'];
// Cheapest slug — for throwaway chores (titles, conversation summaries) the
// user never scrutinises. Falls back to the chore model if flash-lite is absent.
const LITE_MODEL =
  OPENROUTER.models[process.env.BACKGROUND_LITE_MODEL] ||
  OPENROUTER.models['gemini-flash-lite'] ||
  CHORE_MODEL;
// Dictation cleanup's own model (config.js 'dictation', Claude Haiku 5.5), so
// it can change without moving the other 'quality' work (Assistant requests,
// command corrections, retries) off Haiku 4.5.
const DICTATION_MODEL = OPENROUTER.models['dictation'] || BACKGROUND_MODEL;

function _isOverload(err) {
  const s = err && err.status;
  return s === 429 || s === 503 || s === 529;
}

function _modelsFor(tier) {
  // Overloaded, cleanup falls back to Haiku 4.5: the model its prompt and
  // examples were written on, not a cheaper one that rewords.
  if (tier === 'dictation') return { primary: DICTATION_MODEL, fallback: BACKGROUND_MODEL };
  if (tier === 'quality') return { primary: BACKGROUND_MODEL, fallback: CHORE_MODEL };
  if (tier === 'lite')    return { primary: LITE_MODEL,       fallback: CHORE_MODEL };
  return { primary: CHORE_MODEL, fallback: BACKGROUND_MODEL };
}

// One queue slot covers the whole logical task — including openrouterClient's
// internal retries and the overload fallback below — so a retrying call can't
// release its slot and stampede back in.
// Return { text, model, usage } so the caller can attribute the usage event to
// the model that actually answered (primary, or the fallback after an overload)
// and price it from the provider's REAL accounting instead of estimates.
// On the user's own key the fallback is skipped: a different model on their
// account is a charge they did not choose (ADR 0022). The chore fails instead,
// which every caller already survives.
// `model` in the result is the one that actually answered, in OpenRouter form:
// on a user's own Anthropic or OpenAI key, the routed model's counterpart there.
async function _completionWithFallback(systemPrompt, userMessage, maxTokens, { primary, fallback }) {
  let usage = null;
  const onUsage = (u) => { usage = u; };
  try {
    return { text: await llmCompletion(systemPrompt, userMessage, primary, maxTokens, { onUsage }), model: effectiveModelId(primary), usage };
  } catch (err) {
    if (!_isOverload(err) || fallback === primary || paidByUser()) throw err;
    logger.warn('llm', `${primary} overloaded after retries — falling back to ${fallback}`);
    usage = null;
    return { text: await llmCompletion(systemPrompt, userMessage, fallback, maxTokens, { onUsage }), model: fallback, usage };
  }
}

// onFinish hears how the answer that came back ended ("length": at its limit).
async function _completionWithMessagesWithFallback(systemPrompt, messages, maxTokens, { primary, fallback }, cacheBreakpoint, onFinish) {
  let usage = null;
  const onUsage = (u) => { usage = u; };
  try {
    return { text: await llmCompletionWithMessages(systemPrompt, messages, primary, maxTokens, { onUsage, cacheBreakpoint, onFinish }), model: effectiveModelId(primary), usage };
  } catch (err) {
    if (!_isOverload(err) || fallback === primary || paidByUser()) throw err;
    logger.warn('llm', `${primary} overloaded after retries — falling back to ${fallback}`);
    usage = null;
    return { text: await llmCompletionWithMessages(systemPrompt, messages, fallback, maxTokens, { onUsage, cacheBreakpoint, onFinish }), model: fallback, usage };
  }
}

// Flatten a prompt / message array / response into text for length-based token
// estimation (usageMeter estimates ~4 chars/token — order-of-magnitude, by design).
function _flat(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map((m) => (typeof m === 'string' ? m : _flat(m.content ?? m.text ?? ''))).join(' ');
  if (typeof x === 'object') return _flat(x.content ?? x.text ?? '');
  return String(x);
}

// Record a per-user usage event for a background LLM call. Fires ONLY when the
// caller opts in with a userId — so calls already metered at the route (e.g.
// 'chat', 'dictation-cleanup') aren't double-counted, and every background chore
// that threads a userId gets a labeled, attributed row in usage_events.
// countRequest:false — a chore is not a user-facing request; it must not burn
// the daily request quota. Never allowed to throw.
function _meterChore(userId, model, label, sys, input, output, usage) {
  try {
    meterLLM(userId, {
      model,
      endpoint: label,
      usage: usage || undefined,   // provider-reported accounting (preferred)
      inputText: _flat(sys) + ' ' + _flat(input),
      outputText: _flat(output),
      countRequest: false,
    });
  } catch (e) { /* metering must never break a completion */ }
}

/**
 * Non-streaming background completion.
 * Gated by llmQueue — pass { priority: 'high' } when a client is waiting.
 * opts.tier: 'chore' (default — cheap model) | 'quality' (user reads the
 * output verbatim — Haiku-class) | 'lite' | 'dictation' (cleanup's own model).
 */
function backgroundCompletion(systemPrompt, userMessage, { priority = 'normal', label = 'completion', tier = 'chore', userId } = {}) {
  // Whose key pays is decided HERE, where the work was asked for, and the job
  // runs in that context wherever the queue starts it (llmAuth, ADR 0022).
  const auth = currentLlmAuth();
  return runQueued(() => runWithLlmAuth(auth, async () => {
    const { text, model, usage } = await _completionWithFallback(systemPrompt, userMessage, TOKENS.haiku, _modelsFor(tier));
    if (userId !== undefined) _meterChore(userId, model, label, systemPrompt, userMessage, text, usage);
    return text;
  }), { priority, label });
}

/**
 * Non-streaming background completion with conversation history.
 * Same tier/priority semantics as backgroundCompletion.
 */
/**
 * @param {string|string[]} systemPrompt  string, or [stable, …variable] so the
 *        cache breakpoint can sit after the half that never changes.
 * @param {number} [opts.cacheBreakpoint] index into `messages` of the last
 *        message that is the same on every call (e.g. the final few-shot).
 * @param {(reason: string|null) => void} [opts.onFinish] how the answer ended:
 *        "length" when it ran out of room (dictation cleanup then pastes the
 *        uncleaned transcript rather than a cut one).
 */
function backgroundCompletionWithMessages(systemPrompt, messages, { maxTokens = TOKENS.haiku, priority = 'normal', label = 'completion-history', tier = 'chore', userId, cacheBreakpoint, onFinish } = {}) {
  const auth = currentLlmAuth();   // see backgroundCompletion
  return runQueued(() => runWithLlmAuth(auth, async () => {
    const { text, model, usage } = await _completionWithMessagesWithFallback(systemPrompt, messages, maxTokens, _modelsFor(tier), cacheBreakpoint, onFinish);
    if (userId !== undefined) _meterChore(userId, model, label, systemPrompt, messages, text, usage);
    return text;
  }), { priority, label });
}

module.exports = { backgroundCompletion, backgroundCompletionWithMessages, BACKGROUND_MODEL, CHORE_MODEL, DICTATION_MODEL, _modelsFor };
