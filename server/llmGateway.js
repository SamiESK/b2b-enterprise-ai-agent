'use strict';


const OR = require('./openrouterClient');
const { currentLlmAuth, routeFor } = require('./llmAuth');
const { directModel } = require('./llmModels');
const { fitHistory } = require('./historyFit');
const logger = require('./logger');

const ADAPTERS = {
  anthropic: () => require('./llmProviders/anthropic'),
  openai: () => require('./llmProviders/openai'),
};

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

function effectiveModelId(id, auth = currentLlmAuth()) {
  const { direct: p } = routeFor(auth, id);
  return p ? directModel(p, id).id : id;
}

async function* llmStream(systemPrompt, userMessage, model, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) { yield* OR.openrouterStream(systemPrompt, userMessage, model, { ...opts, auth }); return; }
  yield* ADAPTERS[p]().stream({
    auth, system: systemPrompt, messages: [{ role: 'user', content: toContent(userMessage) }],
    model: directModel(p, model), web: !!opts.web, reportCut: !!opts.reportCut, webSearch: opts.webSearch,
  });
}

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
    reportCut: !!opts.reportCut, webSearch: opts.webSearch,
    cacheAt: messages.length - 1,
  });
}

async function llmCompletion(systemPrompt, userMessage, model, maxTokens, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) return OR.openrouterCompletion(systemPrompt, userMessage, model, maxTokens, { ...opts, auth });
  return ADAPTERS[p]().complete({
    auth, system: systemPrompt, messages: [{ role: 'user', content: toContent(userMessage) }],
    model: directModel(p, model), maxTokens, onUsage: opts.onUsage, onFinish: opts.onFinish, signal: opts.signal,
  });
}

async function llmCompletionWithMessages(systemPrompt, openaiMessages, model, maxTokens, opts = {}) {
  const { auth, direct: p } = routeFor(currentLlmAuth(), model);
  if (!p) return OR.openrouterCompletionWithMessages(systemPrompt, openaiMessages, model, maxTokens, { ...opts, auth });
  const messages = _history(openaiMessages);
  return ADAPTERS[p]().complete({
    auth, system: systemPrompt, messages, model: directModel(p, model), maxTokens, onUsage: opts.onUsage, onFinish: opts.onFinish,
    cacheAt: Number.isInteger(opts.cacheBreakpoint) ? opts.cacheBreakpoint : messages.length - 1,
  });
}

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
