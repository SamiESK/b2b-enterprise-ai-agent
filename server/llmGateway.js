'use strict';

/**
 * llmGateway.js — the door every AI call goes through (ADR 0022).
 *
 * QuickMind's key and a user's own OpenRouter key go to OpenRouter
 * (openrouterClient.js). A user's own Anthropic or OpenAI key goes to that
 * provider directly (llmProviders/), with the model QuickMind routed to mapped
 * onto the provider's own (llmModels.js). Same signatures and the same stream
 * protocol as openrouterClient, so the callers never need to know which.
 *
 * Which one is decided per call from the request's context (llmAuth.js); a
 * refused context throws its code before anything is sent.
 */

const OR = require('./openrouterClient');
const { currentLlmAuth, routeFor } = require('./llmAuth');
const { directModel } = require('./llmModels');
const { fitHistory } = require('./historyFit');
const logger = require('./logger');

const ADAPTERS = {
  anthropic: () => require('./llmProviders/anthropic'),
  openai: () => require('./llmProviders/openai'),
};

// The same normalisation openrouterClient applies, so both paths see one shape.
function toContent(userMessage) {
  if (typeof userMessage === 'string') return userMessage;
  if (Array.isArray(userMessage)) return userMessage;
  return String(userMessage || '');
}

function _history(openaiMessages) {
  return (openaiMessages || []).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: m.role === 'user' ? toContent(m.content) : (m.content || ''),
  }));
}

/**
 * The model a call will actually run on, in OpenRouter form (what QuickMind
 * names and prices models by): the routed model itself, or its counterpart on
 * the user's own Anthropic or OpenAI key.
 */
function effectiveModelId(id, auth = currentLlmAuth()) {
  const { direct: p } = routeFor(auth, id);
  return p ? directModel(p, id).id : id;
}

// opts.reportCut: the stream ends with { __cut: true } when the answer reached
// its limit rather than its end (the command route asks; nothing else does).
// opts.onFinish(reason): a completion says how it ended, "length" at its limit.
async function* llmStream(systemPrompt, userMessage, model, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) { yield* OR.openrouterStream(systemPrompt, userMessage, model, { ...opts, auth }); return; }
  yield* ADAPTERS[p]().stream({
    auth, system: systemPrompt, messages: [{ role: 'user', content: toContent(userMessage) }],
    model: directModel(p, model), web: !!opts.web, reportCut: !!opts.reportCut,
  });
}

// A follow-up's conversation goes back whole, as far as the model that answers
// reads (historyFit.js, 2026-11-09): on every key, sized to that model's
// window; past it the oldest messages go first, with a note in their place.
function _fitted(systemPrompt, openaiMessages, runsOn) {
  const fit = fitHistory(systemPrompt, openaiMessages, runsOn);
  if (fit.dropped || fit.cut) {
    logger.warn('llm', `[history] fitted to ${runsOn}: ${fit.dropped} earlier message(s) left out${fit.cut ? ', the newest cut to its start and end' : ''}`);
  }
  return fit.messages;
}

async function* llmStreamWithHistory(systemPrompt, openaiMessages, model, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) { yield* OR.openrouterStreamWithHistory(systemPrompt, _fitted(systemPrompt, openaiMessages, model), model, { ...opts, auth }); return; }
  const messages = _history(_fitted(systemPrompt, openaiMessages, directModel(p, model).native));
  yield* ADAPTERS[p]().stream({
    auth, system: systemPrompt, messages, model: directModel(p, model), web: !!opts.web,
    reportCut: !!opts.reportCut,
    cacheAt: messages.length - 1,   // the conversation so far is next turn's prefix
  });
}

async function llmCompletion(systemPrompt, userMessage, model, maxTokens, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) return OR.openrouterCompletion(systemPrompt, userMessage, model, maxTokens, { ...opts, auth });
  return ADAPTERS[p]().complete({
    auth, system: systemPrompt, messages: [{ role: 'user', content: toContent(userMessage) }],
    model: directModel(p, model), maxTokens, onUsage: opts.onUsage, onFinish: opts.onFinish,
  });
}

async function llmCompletionWithMessages(systemPrompt, openaiMessages, model, maxTokens, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) return OR.openrouterCompletionWithMessages(systemPrompt, openaiMessages, model, maxTokens, { ...opts, auth });
  const messages = _history(openaiMessages);
  return ADAPTERS[p]().complete({
    auth, system: systemPrompt, messages, model: directModel(p, model), maxTokens, onUsage: opts.onUsage, onFinish: opts.onFinish,
    // A caller with a fixed few-shot names its last stable message; otherwise
    // the conversation so far is the reusable prefix.
    cacheAt: Number.isInteger(opts.cacheBreakpoint) ? opts.cacheBreakpoint : messages.length - 1,
  });
}

/**
 * One round of a tool loop on the user's own Anthropic or OpenAI key, in the
 * OpenAI chat format the loops are written in. The OpenRouter round stays in
 * integrations/toolLoop.js.
 */
async function llmToolCompletion({ model, messages, timeoutMs, tools, extra = {} }) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) throw new Error('llmToolCompletion runs only on a direct provider key');
  const maxTokens = Number.isFinite(extra && extra.max_tokens) ? extra.max_tokens : undefined;
  return ADAPTERS[p]().toolCompletion({ auth, messages, model: directModel(p, model), tools, maxTokens, timeoutMs });
}

module.exports = {
  llmStream, llmStreamWithHistory, llmCompletion, llmCompletionWithMessages, llmToolCompletion,
  effectiveModelId,
};
