'use strict';


const logger = require('./logger');
const { TOKENS, OPENROUTER } = require('./config');
const { llmCompletion, llmCompletionWithMessages, effectiveModelId } = require('./llmGateway');
const { runQueued } = require('./llmQueue');
const { meterLLM } = require('./usageMeter');
const { currentLlmAuth, runWithLlmAuth, paidByUser } = require('./llmAuth');

const BACKGROUND_MODEL = OPENROUTER.models['claude-haiku'];
const CHORE_MODEL =
  OPENROUTER.models[process.env.BACKGROUND_CHORE_MODEL] ||
  process.env.BACKGROUND_CHORE_MODEL ||
  OPENROUTER.models['gemini-flash'];
const LITE_MODEL =
  OPENROUTER.models[process.env.BACKGROUND_LITE_MODEL] ||
  OPENROUTER.models['gemini-flash-lite'] ||
  CHORE_MODEL;
const DICTATION_MODEL = OPENROUTER.models['dictation'] || BACKGROUND_MODEL;

function _isOverload(err) {
  const s = err && err.status;
  return s === 429 || s === 503 || s === 529;
}

function _modelsFor(tier) {
  if (tier === 'dictation') return { primary: DICTATION_MODEL, fallback: BACKGROUND_MODEL };
  if (tier === 'quality') return { primary: BACKGROUND_MODEL, fallback: CHORE_MODEL };
  if (tier === 'lite')    return { primary: LITE_MODEL,       fallback: CHORE_MODEL };
  return { primary: CHORE_MODEL, fallback: BACKGROUND_MODEL };
}

async function _completionWithFallback(systemPrompt, userMessage, maxTokens, { primary, fallback }, signal, onFinish) {
  let usage = null;
  const onUsage = (u) => { usage = u; };
  const opts = { onUsage, ...(signal ? { signal } : {}), ...(typeof onFinish === 'function' ? { onFinish } : {}) };
  try {
    return { text: await llmCompletion(systemPrompt, userMessage, primary, maxTokens, opts), model: effectiveModelId(primary), usage };
  } catch (err) {
    if (!_isOverload(err) || fallback === primary || paidByUser() || (signal && signal.aborted)) throw err;
    logger.warn('llm', `${primary} overloaded after retries — falling back to ${fallback}`);
    usage = null;
    return { text: await llmCompletion(systemPrompt, userMessage, fallback, maxTokens, opts), model: fallback, usage };
  }
}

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

function _flat(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map((m) => (typeof m === 'string' ? m : _flat(m.content ?? m.text ?? ''))).join(' ');
  if (typeof x === 'object') return _flat(x.content ?? x.text ?? '');
  return String(x);
}

function _meterChore(userId, model, label, sys, input, output, usage, durationMs, status) {
  try {
    meterLLM(userId, {
      model,
      endpoint: label,
      durationMs,
      usage: usage || undefined,
      inputText: _flat(sys) + ' ' + _flat(input),
      outputText: _flat(output),
      countRequest: false,
      ...(status ? { status } : {}),
    });
  } catch (e) { }
}

function backgroundCompletion(systemPrompt, userMessage, { priority = 'normal', label = 'completion', tier = 'chore', userId, signal, onStart, onFinish } = {}) {
  const auth = currentLlmAuth();
  return runQueued(() => runWithLlmAuth(auth, async () => {
    if (signal && signal.aborted) throw Object.assign(new Error('Stopped before it started'), { name: 'AbortError' });
    if (typeof onStart === 'function') { try { onStart(); } catch { } }
    const _t0 = Date.now();
    const models = _modelsFor(tier);
    let done;
    try {
      done = await _completionWithFallback(systemPrompt, userMessage, TOKENS.haiku, models, signal, onFinish);
    } catch (err) {
      if (signal && signal.aborted && userId !== undefined) _meterChore(userId, effectiveModelId(models.primary), label, systemPrompt, userMessage, '', null, Date.now() - _t0, 'stopped');
      throw err;
    }
    const { text, model, usage } = done;
    if (userId !== undefined) _meterChore(userId, model, label, systemPrompt, userMessage, text, usage, Date.now() - _t0);
    return text;
  }), { priority, label });
}

function backgroundCompletionWithMessages(systemPrompt, messages, { maxTokens = TOKENS.haiku, priority = 'normal', label = 'completion-history', tier = 'chore', userId, cacheBreakpoint, onFinish } = {}) {
  const auth = currentLlmAuth();
  return runQueued(() => runWithLlmAuth(auth, async () => {
    const _t0 = Date.now();
    const { text, model, usage } = await _completionWithMessagesWithFallback(systemPrompt, messages, maxTokens, _modelsFor(tier), cacheBreakpoint, onFinish);
    if (userId !== undefined) _meterChore(userId, model, label, systemPrompt, messages, text, usage, Date.now() - _t0);
    return text;
  }), { priority, label });
}

module.exports = { backgroundCompletion, backgroundCompletionWithMessages, BACKGROUND_MODEL, CHORE_MODEL, DICTATION_MODEL, _modelsFor };
