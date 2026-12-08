'use strict';


const logger = require('./logger');
const { TOKENS, TIMEOUTS, OPENROUTER } = require('./config');
const { currentLlmAuth, openRouterKey, paidByUser, userKeyFailure, noteUserKeyOk } = require('./llmAuth');
const { scrub } = require('./secretScrub');
const { isPromptTooLong, LONG_CONTEXT_MODEL_KEY } = require('./promptTooLong');
const { roomFor, roomAfterRefusal } = require('./answerRoom');

function _longerModel(model, auth, status, body) {
  const long = OPENROUTER.models[LONG_CONTEXT_MODEL_KEY];
  if (!long || model === long || paidByUser(auth) || !isPromptTooLong(status, body)) return null;
  logger.warn('openrouter', `${model} cannot read a request this long (${status}) — once more on ${long}`);
  return long;
}

const _PROVIDER_PREF = OPENROUTER.providerSort ? { sort: OPENROUTER.providerSort } : undefined;

const _ANTHROPIC_FIRST = process.env.OPENROUTER_ANTHROPIC_FIRST !== 'false';
const _GEMINI_PROVIDER = process.env.OPENROUTER_GEMINI_PROVIDER || 'Google AI Studio';
const _FAST_PROVIDERS = (process.env.OPENROUTER_FAST_PROVIDERS || 'Cerebras,Groq')
  .split(',').map(s => s.trim()).filter(Boolean);
const { privateProvider } = require('./providerPrivacy');
function _routingFor(model) {
  if (typeof model === 'string') {
    if (model.includes('gpt-oss') && _FAST_PROVIDERS.length) {
      return { order: _FAST_PROVIDERS, allow_fallbacks: true };
    }
    if (_ANTHROPIC_FIRST && model.startsWith('anthropic/')) {
      return { order: ['Anthropic'], allow_fallbacks: true };
    }
    if (_GEMINI_PROVIDER !== 'off' && model.startsWith('google/')) {
      return { order: [_GEMINI_PROVIDER], allow_fallbacks: true };
    }
  }
  return _PROVIDER_PREF;
}
function _providerFor(model) {
  return { provider: privateProvider(_routingFor(model)) };
}

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const STREAM_TIMEOUT_MS  = TIMEOUTS.sonnetStream;

const STOP_TURN_MARKERS = ['\nUSER:', '\nASSISTANT:'];
const MAX_RETRIES        = TIMEOUTS.retryMaxAttempts;
const RETRY_BASE_MS      = TIMEOUTS.retryBaseDelayMs;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function isRetryable(status) {
  return status === 429 || status === 529 || status === 503;
}

const FALLBACK_MODEL = require('./modelTable').DEFAULTS.openrouterFallback;

function _reasoningFor(model) {
  const m = String(model || '');
  if (/gemini-2\.5-pro|gemini-2\.5-flash(?!-lite)/.test(m)) {
    const cap = parseInt(process.env.OPENROUTER_GEMINI_THINK_TOKENS || '', 10);
    return { reasoning: { max_tokens: Number.isFinite(cap) ? cap : 512, exclude: true } };
  }
  if (/^anthropic\/claude-haiku-5/.test(m)) return { reasoning: { enabled: false } };
  return {};
}


function ranOutOfRoom(choice) {
  if (!choice || typeof choice !== 'object') return false;
  if (choice.finish_reason === 'length') return true;
  return /^(max_tokens|max_output_tokens|length)$/i.test(String(choice.native_finish_reason || ''));
}

function _finishOf(choice) {
  if (ranOutOfRoom(choice)) return 'length';
  return (choice && choice.finish_reason) || null;
}

function toContent(userMessage) {
  if (typeof userMessage === 'string') return userMessage;
  if (Array.isArray(userMessage)) return userMessage;
  return String(userMessage || '');
}

const { createCollector, extractPromptUrls: _extractPromptUrls } = require('./citations');

async function* _streamMessages(messages, model, opts = {}) {
  const auth = opts.auth || currentLlmAuth();
  const apiKey = openRouterKey(auth);
  const _promptUrls = opts.web ? _extractPromptUrls(messages) : null;
  const _webPlugin = opts.web ? { plugins: [{ id: 'web', max_results: 5 }] } : {};
  const room = Number.isFinite(opts.room) ? opts.room : roomFor(model);
  const body   = JSON.stringify({ model, messages, stream: true, max_tokens: room, stop: STOP_TURN_MARKERS, stream_options: { include_usage: true }, usage: { include: true }, ..._providerFor(model), ..._webPlugin, ..._reasoningFor(model) });

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delay = RETRY_BASE_MS * Math.pow(2, attempt - 1);
      logger.warn('openrouter', `Overloaded, retrying in ${delay}ms (model: ${model}, attempt ${attempt}/${MAX_RETRIES})`);
      await sleep(delay);
    }

    const controller  = new AbortController();
    let _stallTimer = null;
    const _armStall = () => {
      clearTimeout(_stallTimer);
      _stallTimer = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);
    };
    _armStall();
    const _clearTimers = () => { clearTimeout(_stallTimer); };
    let _finished = false;
    let chunksYielded = 0;
    const _t0 = Date.now();
    let _ttft = null, _usage = null, _usageYielded = false;
    let _cut = false;
    const _cutNote = function* () { if (_cut && opts.reportCut) yield { __cut: true }; };
    const _cites = createCollector();
    const _webKeysSeen = new Set();
    const _collectAnnotations = (arr) => _cites.addAnnotations(arr);
    const _collectCitationUrls = (arr) => _cites.addUrls(arr);
    const _cleanSources = () => _cites.resolve(_promptUrls);
    const _flushAnnotations = function* () {
      const clean = _cleanSources();
      if (clean.length) yield { __annotations: clean };
    };
    const _logTiming = () => {
      const cached = _usage?.prompt_tokens_details?.cached_tokens || 0;
      logger.info('timing', `${model}: ttft=${_ttft ?? '-'}ms total=${Date.now() - _t0}ms cache=${cached > 0 ? 'HIT(' + cached + ' reused)' : 'off'} in=${_usage?.prompt_tokens || 0} out=${_usage?.completion_tokens || 0}${Number.isFinite(_usage?.cost) ? ' $' + _usage.cost.toFixed(6) : ''}`);
      if (opts.web) {
        const clean = _cleanSources();
        const raw = _cites.rawCount();
        const spans = clean.filter(s => s.span).length;
        logger.info('openrouter', `web citations: kept=${clean.length}/${raw} placed-by=${spans ? spans + ' span' : ''}${spans && spans < clean.length ? '+' : ''}${spans < clean.length ? (clean.length - spans) + ' marker' : ''}${clean.length === 0 && raw === 0 ? ` (fields seen: ${_webKeysSeen.size ? Array.from(_webKeysSeen).join(', ') : 'NONE'})` : ''}`);
      }
    };

    try {
      const res = await fetch(OPENROUTER_API_URL, {
        method:  'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type':  'application/json',
          'HTTP-Referer':  'https://tryquickmind.com',
          'X-Title':       'QuickMind',
        },
        body,
        signal: controller.signal,
      });

      if (!res.ok) {
        if (isRetryable(res.status) && attempt < MAX_RETRIES) { _clearTimers(); continue; }
        let errBody = '';
        try { errBody = await res.text(); } catch { }
        const _less = !opts._roomRetried && roomAfterRefusal({ status: res.status, body: errBody, asked: room });
        if (_less) {
          _clearTimers();
          logger.warn('openrouter', `${model} refused ${room} tokens of room (${res.status}): asking for ${_less}`);
          _finished = true;
          yield* _streamMessages(messages, model, { ...opts, room: _less, _roomRetried: true });
          return;
        }
        logger.error('openrouter', `Error ${res.status}${paidByUser(auth) ? (auth.owner === 'company' ? ' (company key)' : ' (user key)') : ''} body: ${scrub(errBody.slice(0, 500))}`);
        const userErr = userKeyFailure(auth, res.status, errBody);
        if (userErr) { _clearTimers(); throw userErr; }
        const longer = _longerModel(model, auth, res.status, errBody);
        if (longer) {
          _clearTimers();
          _finished = true;
          yield* _streamMessages(messages, longer, { ...opts, room: undefined, _roomRetried: false });
          return;
        }
        if (res.status === 404 && model !== FALLBACK_MODEL && !paidByUser(auth)) {
          _clearTimers();
          logger.warn('openrouter', `Model ${model} returned 404 — falling back to ${FALLBACK_MODEL}`);
          _finished = true;
          yield* _streamMessages(messages, FALLBACK_MODEL, { ...opts, room: undefined, _roomRetried: false });
          return;
        }
        throw Object.assign(new Error(`OpenRouter error ${res.status}`), { status: res.status });
      }

      noteUserKeyOk(auth);
      const reader  = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        _armStall();
        if (done) { _finished = true; break; }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') {
            _finished = true;
            _logTiming();
            yield* _cutNote();
            yield* _flushAnnotations();
            if (_usage && !_usageYielded) { _usageYielded = true; yield { __usage: _usage, __usageModel: model }; }
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const _choice = parsed.choices?.[0];
            const delta  = _choice?.delta?.content;
            if (delta) { if (_ttft === null) _ttft = Date.now() - _t0; yield delta; chunksYielded++; }
            _collectAnnotations(_choice?.delta?.annotations || _choice?.message?.annotations);
            _collectCitationUrls(parsed.citations || _choice?.message?.citations);
            _collectCitationUrls(parsed.search_results || _choice?.message?.search_results || _choice?.delta?.search_results);
            if (opts.web && _cites.rawCount() === 0) {
              for (const k of ['citations', 'search_results', 'annotations', 'sources', 'references']) {
                if (parsed[k] != null) _webKeysSeen.add('root.' + k);
                if (_choice?.message?.[k] != null) _webKeysSeen.add('message.' + k);
                if (_choice?.delta?.[k] != null) _webKeysSeen.add('delta.' + k);
              }
            }
            if (parsed.usage) _usage = parsed.usage;
            if (ranOutOfRoom(_choice)) _cut = true;
          } catch { }
        }
      }
      _logTiming();
      yield* _cutNote();
      yield* _flushAnnotations();
      if (_usage && !_usageYielded) { _usageYielded = true; yield { __usage: _usage, __usageModel: model }; }
      return;
    } catch (err) {
      _clearTimers();
      if (err.name === 'AbortError') {
        throw new Error(`AI response stalled — no data for ${STREAM_TIMEOUT_MS / 1000}s. Please try again.`);
      }
      if (isRetryable(err.status) && chunksYielded === 0 && attempt < MAX_RETRIES) continue;
      throw err;
    } finally {
      _clearTimers();
      if (!_finished) controller.abort();
    }
  }
}

function _systemMessage(systemPrompt, model) {
  const anthropic = typeof model === 'string' && model.startsWith('anthropic/');
  if (Array.isArray(systemPrompt)) {
    const blocks = systemPrompt.filter((t) => typeof t === 'string' && t.length > 0);
    if (!blocks.length) return { role: 'system', content: '' };
    if (!anthropic) return { role: 'system', content: blocks.join('') };
    return {
      role: 'system',
      content: blocks.map((text, i) => (
        i === 0
          ? { type: 'text', text, cache_control: { type: 'ephemeral' } }
          : { type: 'text', text }
      )),
    };
  }
  if (anthropic) {
    return { role: 'system', content: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] };
  }
  return { role: 'system', content: systemPrompt };
}

function _cacheHistory(messages, model, breakpointIndex) {
  if (!(typeof model === 'string' && model.startsWith('anthropic/'))) return messages;
  if (!messages.length) return messages;
  const out = messages.slice();
  const at = Number.isInteger(breakpointIndex)
    ? Math.max(0, Math.min(breakpointIndex, out.length - 1))
    : out.length - 1;
  const last = out[at];
  const mark = { type: 'ephemeral' };
  let content = last.content;
  if (typeof content === 'string') {
    if (!content) return messages;
    content = [{ type: 'text', text: content, cache_control: mark }];
  } else if (Array.isArray(content) && content.length) {
    content = content.map((part, i) => {
      if (i !== content.length - 1) return part;
      if (typeof part === 'string') return { type: 'text', text: part, cache_control: mark };
      return { ...part, cache_control: mark };
    });
  } else {
    return messages;
  }
  out[at] = { ...last, content };
  return out;
}

async function* openrouterStream(systemPrompt, userMessage, model, opts = {}) {
  logger.info('openrouter', `Stream: ${model}${opts.web ? ' +web' : ''}`);
  yield* _streamMessages([
    _systemMessage(systemPrompt, model),
    { role: 'user',   content: toContent(userMessage) },
  ], model, opts);
}

async function* openrouterStreamWithHistory(systemPrompt, openaiMessages, model, opts = {}) {
  logger.info('openrouter', `Stream with history (${openaiMessages.length} msgs): ${model}${opts.web ? ' +web' : ''}`);
  const messages = _cacheHistory([
    _systemMessage(systemPrompt, model),
    ...openaiMessages.map(m => ({
      role:    m.role === 'assistant' ? 'assistant' : 'user',
      content: m.role === 'user' ? toContent(m.content) : (m.content || ''),
    })),
  ], model);
  yield* _streamMessages(messages, model, opts);
}

async function openrouterCompletion(systemPrompt, userMessage, model, maxTokens, opts = {}) {
  const auth = opts.auth || currentLlmAuth();
  const apiKey = openRouterKey(auth);
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user',   content: toContent(userMessage) },
  ];

  let retryReason = 'overloaded';
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delay = retryReason === 'empty' ? 0 : RETRY_BASE_MS * Math.pow(2, attempt - 1);
      logger.warn('openrouter', retryReason === 'empty'
        ? `Completion returned no content, retrying once (model: ${model})`
        : `Completion overloaded, retrying in ${delay}ms (model: ${model}, attempt ${attempt}/${MAX_RETRIES})`);
      if (delay) await sleep(delay);
      if (opts.signal && opts.signal.aborted) throw Object.assign(new Error('The model call was stopped'), { name: 'AbortError' });
    }
    try {
      logger.info('openrouter', `Completion: ${model}`);
      const res = await fetch(OPENROUTER_API_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type':  'application/json',
          'HTTP-Referer':  'https://tryquickmind.com',
          'X-Title':       'QuickMind',
        },
        body: JSON.stringify({ model, messages, max_tokens: maxTokens || TOKENS.sonnetStream, stream: false, usage: { include: true }, ..._providerFor(model), ..._reasoningFor(model) }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!res.ok) {
        if (isRetryable(res.status) && attempt < MAX_RETRIES) continue;
        const errBody = await res.text().catch(() => '');
        const userErr = userKeyFailure(auth, res.status, errBody);
        if (userErr) throw userErr;
        const longer = _longerModel(model, auth, res.status, errBody);
        if (longer) return openrouterCompletion(systemPrompt, userMessage, longer, maxTokens, opts);
        throw Object.assign(new Error(`OpenRouter error ${res.status}: ${scrub(errBody.slice(0, 300))}`), { status: res.status });
      }
      noteUserKeyOk(auth);
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw Object.assign(new Error('Empty response from OpenRouter'), { status: 503, emptyResponse: true });
      if (data.usage && typeof opts.onUsage === 'function') { try { opts.onUsage(data.usage); } catch { } }
      if (typeof opts.onFinish === 'function') { try { opts.onFinish(_finishOf(data.choices?.[0])); } catch { } }
      return text;
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      if (err.emptyResponse) {
        if (attempt < 1) { retryReason = 'empty'; continue; }
        throw err;
      }
      if (isRetryable(err.status) && attempt < MAX_RETRIES) { retryReason = 'overloaded'; continue; }
      throw err;
    }
  }
}

async function openrouterCompletionWithMessages(systemPrompt, openaiMessages, model, maxTokens, opts = {}) {
  const auth = opts.auth || currentLlmAuth();
  const apiKey = openRouterKey(auth);
  const bp = Number.isInteger(opts.cacheBreakpoint) ? opts.cacheBreakpoint + 1 : undefined;
  const messages = _cacheHistory([
    _systemMessage(systemPrompt, model),
    ...openaiMessages.map(m => ({
      role:    m.role === 'assistant' ? 'assistant' : 'user',
      content: m.role === 'user' ? toContent(m.content) : (m.content || ''),
    })),
  ], model, bp);

  let retryReason = 'overloaded';
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delay = retryReason === 'empty' ? 0 : RETRY_BASE_MS * Math.pow(2, attempt - 1);
      logger.warn('openrouter', retryReason === 'empty'
        ? `Completion returned no content, retrying once (model: ${model})`
        : `Completion overloaded, retrying in ${delay}ms (model: ${model}, attempt ${attempt}/${MAX_RETRIES})`);
      if (delay) await sleep(delay);
    }
    try {
      logger.info('openrouter', `Completion with history (${openaiMessages.length} msgs): ${model}`);
      const res = await fetch(OPENROUTER_API_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type':  'application/json',
          'HTTP-Referer':  'https://tryquickmind.com',
          'X-Title':       'QuickMind',
        },
        body: JSON.stringify({ model, messages, max_tokens: maxTokens || TOKENS.sonnetStream, stream: false, usage: { include: true }, ..._providerFor(model), ..._reasoningFor(model) }),
      });
      if (!res.ok) {
        if (isRetryable(res.status) && attempt < MAX_RETRIES) continue;
        const errBody = await res.text().catch(() => '');
        const userErr = userKeyFailure(auth, res.status, errBody);
        if (userErr) throw userErr;
        const longer = _longerModel(model, auth, res.status, errBody);
        if (longer) return openrouterCompletionWithMessages(systemPrompt, openaiMessages, longer, maxTokens, opts);
        throw Object.assign(new Error(`OpenRouter error ${res.status}: ${scrub(errBody.slice(0, 300))}`), { status: res.status });
      }
      noteUserKeyOk(auth);
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw Object.assign(new Error('Empty response from OpenRouter'), { status: 503, emptyResponse: true });
      if (data.usage && typeof opts.onUsage === 'function') { try { opts.onUsage(data.usage); } catch { } }
      if (typeof opts.onFinish === 'function') { try { opts.onFinish(_finishOf(data.choices?.[0])); } catch { } }
      return text;
    } catch (err) {
      if (err.emptyResponse) {
        if (attempt < 1) { retryReason = 'empty'; continue; }
        throw err;
      }
      if (isRetryable(err.status) && attempt < MAX_RETRIES) { retryReason = 'overloaded'; continue; }
      throw err;
    }
  }
}

function prewarmConnection() {
  const ping = () => {
    fetch('https://openrouter.ai/api/v1/models', { method: 'HEAD' }).catch(() => {});
  };
  ping();
  setInterval(ping, 4 * 60 * 1000).unref();
}

module.exports = { openrouterStream, openrouterStreamWithHistory, openrouterCompletion, openrouterCompletionWithMessages, prewarmConnection, ranOutOfRoom, _internal: { _reasoningFor } };
