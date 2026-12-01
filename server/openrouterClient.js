'use strict';

/**
 * openrouterClient.js — OpenRouter streaming client.
 *
 * OpenRouter is OpenAI-API-compatible and routes to 400+ LLMs.
 * This module exposes the streaming/completion interface the rest of the app uses
 * so actionEngine.js can swap providers transparently.
 *
 * Requires: OPENROUTER_API_KEY environment variable.
 * Docs: https://openrouter.ai/docs
 */

const logger = require('./logger');
const { TOKENS, TIMEOUTS, OPENROUTER } = require('./config');
// Whose key a request uses: QuickMind's, or the user's own (ADR 0022). Read
// from the request's context at call time; see llmAuth.js.
const { currentLlmAuth, openRouterKey, paidByUser, userKeyFailure, noteUserKeyOk } = require('./llmAuth');
// Provider error bodies are logged and folded into error messages; scrubbed
// first so nothing key-shaped can reach a log line or Sentry.
const { scrub } = require('./secretScrub');
const { isPromptTooLong, LONG_CONTEXT_MODEL_KEY } = require('./promptTooLong');
// How long a streamed answer may be: its model's own maximum (answerRoom.js).
const { roomFor, roomAfterRefusal } = require('./answerRoom');

/**
 * Where a request too long for its model goes once more: the long-context
 * model (promptTooLong.js), on QuickMind's key only, and never from itself.
 * There are no character caps on a request (2026-11-08); this is what keeps a
 * long one from ending in the provider's 400.
 */
function _longerModel(model, auth, status, body) {
  const long = OPENROUTER.models[LONG_CONTEXT_MODEL_KEY];
  if (!long || model === long || paidByUser(auth) || !isPromptTooLong(status, body)) return null;
  logger.warn('openrouter', `${model} cannot read a request this long (${status}) — once more on ${long}`);
  return long;
}

// Provider routing preference — makes OpenRouter pick the fastest provider for
// the model. Omitted entirely when providerSort is empty (OpenRouter default).
const _PROVIDER_PREF = OPENROUTER.providerSort ? { sort: OPENROUTER.providerSort } : undefined;

// For Anthropic models, throughput-sorted routing usually lands on Google
// Vertex — where our cache_control system-prompt caching never HITS (the
// 2026-07-02 activity export shows 0 cached tokens across every call, while
// still paying occasional cache-WRITE fees). Preferring provider Anthropic
// first (fallbacks allowed, so overloads still fail over to Vertex/Bedrock)
// restores prompt-cache hits on the big static system prompt — a TTFT and
// cost win on every repeat request. OPENROUTER_ANTHROPIC_FIRST=false reverts
// to pure throughput routing.
const _ANTHROPIC_FIRST = process.env.OPENROUTER_ANTHROPIC_FIRST !== 'false';
// Gemini's implicit prompt cache only HITS when consecutive requests land on the
// SAME backend — but throughput routing sprays us across Google AI Studio /
// Vertex, so every Gemini call logged cache=off and re-prefilled the full ~2.5k
// static system prompt. Pinning the provider order (fallbacks still allowed)
// keeps requests on one backend so the implicit cache warms and hits — a real
// TTFT win on the Flash reply path we route most interactive commands to.
// OPENROUTER_GEMINI_PROVIDER (default "Google AI Studio") / =off reverts.
const _GEMINI_PROVIDER = process.env.OPENROUTER_GEMINI_PROVIDER || 'Google AI Studio';
// gpt-oss (the fast-reply tier) is served by ultra-fast-inference providers.
// Pin the order Cerebras → Groq (fallbacks allowed) so we get their ~200-400ms
// TTFT rather than a slow generic host. OPENROUTER_FAST_PROVIDERS overrides.
const _FAST_PROVIDERS = (process.env.OPENROUTER_FAST_PROVIDERS || 'Cerebras,Groq')
  .split(',').map(s => s.trim()).filter(Boolean);
// Every request also carries the no-training terms (./providerPrivacy): the
// routing preference picks among providers, the privacy terms decide which
// providers are eligible at all.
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

// Stop generation if a model starts hallucinating a new conversation turn rather
// than ending its reply — prevents the runaway "USER:"/"ASSISTANT:" transcript.
const STOP_TURN_MARKERS = ['\nUSER:', '\nASSISTANT:'];
const MAX_RETRIES        = TIMEOUTS.retryMaxAttempts;
const RETRY_BASE_MS      = TIMEOUTS.retryBaseDelayMs;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function isRetryable(status) {
  return status === 429 || status === 529 || status === 503;
}

const FALLBACK_MODEL = 'anthropic/claude-sonnet-4-6';

// Gemini 2.5 Pro/Flash ship with dynamic "thinking" ON by default — great for
// math benchmarks, terrible for an interactive assistant: a routine email reply
// routed to Gemini Pro burned ~18s of time-to-first-token on hidden reasoning.
// Cap the thinking budget hard on the INTERACTIVE streaming path (background
// completions — summaries, memory extraction — keep the default budget, where
// latency doesn't matter and depth helps). 512 tokens keeps a beat of planning
// for structured answers while cutting TTFT to ~1-3s; Pro's minimum is 128, it
// cannot be disabled outright. Flash-Lite is excluded (thinking is already off
// by default there — sending a budget would turn it ON). Claude/GPT models must
// never get a reasoning param: for them it ENABLES extended thinking.
function _reasoningFor(model) {
  const m = String(model || '');
  if (/gemini-2\.5-pro|gemini-2\.5-flash(?!-lite)/.test(m)) {
    const cap = parseInt(process.env.OPENROUTER_GEMINI_THINK_TOKENS || '', 10);
    return { reasoning: { max_tokens: Number.isFinite(cap) ? cap : 512, exclude: true } };
  }
  // Claude Haiku 5.x thinks before it answers unless told not to (adaptive
  // thinking, effort medium), and with no reasoning setting OpenRouter sends
  // Anthropic's default. For dictation cleanup, the model that runs on it, the
  // thinking is only delay, and it counts toward the 2048-token cap the cleaned
  // text needs. reasoning.enabled=false reaches Anthropic as thinking disabled,
  // which Haiku 5.x accepts at its default effort. It is the only 5.x Claude
  // that does: Opus 5.5 and Sonnet 5.5 refuse it with a 400, so the pattern
  // names Haiku 5 and nothing else. (The one reasoning param a Claude model
  // gets here turns thinking OFF; see above for why none may turn it on.)
  if (/^anthropic\/claude-haiku-5/.test(m)) return { reasoning: { enabled: false } };
  return {};
}


/**
 * Did this choice stop because it ran out of room (max_tokens), not because it
 * was done? OpenRouter normalises the reason to "length"; the provider's own
 * word rides in native_finish_reason (Anthropic "max_tokens", Gemini
 * "MAX_TOKENS", OpenAI "length"). Nothing read either before 2026-11-09: an
 * answer at its limit simply stopped mid-sentence, and a dictation's cleanup
 * pasted its cut text as if whole.
 */
function ranOutOfRoom(choice) {
  if (!choice || typeof choice !== 'object') return false;
  if (choice.finish_reason === 'length') return true;
  return /^(max_tokens|max_output_tokens|length)$/i.test(String(choice.native_finish_reason || ''));
}

/** The finish reason a caller is told: "length" when it ran out of room. */
function _finishOf(choice) {
  if (ranOutOfRoom(choice)) return 'length';
  return (choice && choice.finish_reason) || null;
}

/**
 * Convert user message to OpenRouter-compatible content.
 * OpenRouter accepts the same image_url format as OpenAI.
 */
function toContent(userMessage) {
  if (typeof userMessage === 'string') return userMessage;
  if (Array.isArray(userMessage)) return userMessage; // image_url arrays pass through unchanged
  return String(userMessage || '');
}

// URL identity, the profile-page filter and the citation collector all live in
// ./citations — one place decides what counts as a source and what it is called,
// so the server, both desktop surfaces and mobile cannot disagree about it.
// Every URL present in the OUTGOING prompt (system prompt, injected memory,
// screen context, chat history): a "citation" that merely echoes one of these
// is our own context handed back, not a web-search finding. Shared with the
// direct providers (llmProviders/), so all three drop the same ones.
const { createCollector, extractPromptUrls: _extractPromptUrls } = require('./citations');

/**
 * Core SSE streaming — sends OpenAI-format messages to OpenRouter, yields text deltas.
 * Retries up to MAX_RETRIES on 429/529/503.
 */
async function* _streamMessages(messages, model, opts = {}) {
  // The key's own context from the gateway (a company's OpenRouter key among
  // its others, llmAuth.routeFor), else the request's.
  const auth = opts.auth || currentLlmAuth();
  const apiKey = openRouterKey(auth);
  // URLs we injected into this prompt — any citation that just echoes one of these
  // is our own context handed back, not a web result, and is dropped at flush.
  const _promptUrls = opts.web ? _extractPromptUrls(messages) : null;
  // opts.web → enable OpenRouter's web-search plugin (works on ANY model via the
  // user's OpenRouter funding — no Anthropic credits needed). Used for live-data
  // queries ("price of gold now", weather, scores) so the model returns current
  // info instead of promising a lookup it can't perform.
  const _webPlugin = opts.web ? { plugins: [{ id: 'web', max_results: 5 }] } : {};
  // usage:{include:true} → OpenRouter appends REAL accounting to the final chunk:
  // exact prompt/completion tokens, cached-token counts, and `cost` — the actual
  // USD OpenRouter billed for the call (web-plugin fees included). This is what
  // metering uses instead of char-count estimates (see usageMeter.meterLLM).
  //
  // max_tokens is the model's own maximum (answerRoom.js, 2026-11-09): every
  // answer had 8,192 tokens before. opts.room is a retry's smaller ask, after
  // a refusal about room (below).
  const room = Number.isFinite(opts.room) ? opts.room : roomFor(model);
  const body   = JSON.stringify({ model, messages, stream: true, max_tokens: room, stop: STOP_TURN_MARKERS, stream_options: { include_usage: true }, usage: { include: true }, ..._providerFor(model), ..._webPlugin, ..._reasoningFor(model) });

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delay = RETRY_BASE_MS * Math.pow(2, attempt - 1);
      logger.warn('openrouter', `Overloaded, retrying in ${delay}ms (model: ${model}, attempt ${attempt}/${MAX_RETRIES})`);
      await sleep(delay);
    }

    const controller  = new AbortController();
    // STALL watchdog, not a total-duration cap. Long answers legitimately
    // stream for several minutes; the old absolute timer aborted at exactly
    // STREAM_TIMEOUT_MS even while chunks were flowing ("tell me a long
    // story" died mid-sentence at 90s). Abort only when NO data arrives for
    // STREAM_TIMEOUT_MS. There is no total-duration ceiling any more
    // (2026-11-09): it was 10× that, 15 minutes, and an answer as long as its
    // model writes (128K tokens on some) can stream for longer than that.
    let _stallTimer = null;
    const _armStall = () => {
      clearTimeout(_stallTimer);
      _stallTimer = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);
    };
    _armStall();
    const _clearTimers = () => { clearTimeout(_stallTimer); };
    // Set once the provider has finished sending. Until then, leaving this
    // attempt for any reason aborts the request (see finally): a consumer that
    // stops reading (the user closed the window, the route moved on) stops the
    // generation too, instead of paying for an answer nobody reads. On a user's
    // own key that is their money (ADR 0022); on ours, ours.
    let _finished = false;
    let chunksYielded = 0;
    const _t0 = Date.now();
    let _ttft = null, _usage = null, _usageYielded = false;
    // The answer reached its limit (max_tokens) rather than its end. Said to a
    // caller that asks (opts.reportCut) as one { __cut: true } after the text:
    // every other reader of this stream takes each object it does not know as
    // text, so it never sees one.
    let _cut = false;
    const _cutNote = function* () { if (_cut && opts.reportCut) yield { __cut: true }; };
    // Web-plugin citations. OpenRouter streams url_citation annotations on the
    // delta (or attaches them to the final message); collect + dedupe by URL so
    // the answer can be shown with its sources. Flushed once at stream end.
    // Ordered + deduped by URL so chip N lines up with an inline [N] marker.
    const _cites = createCollector();
    const _webKeysSeen = new Set();   // diagnostic: citation-ish fields the payload carried
    const _collectAnnotations = (arr) => _cites.addAnnotations(arr);
    // Perplexity/Sonar (the web-native model) returns citations as a top-level
    // array of URL strings (or {url,title}) — NOT as url_citation annotations —
    // and refers to them inline as [1], [2].
    const _collectCitationUrls = (arr) => _cites.addUrls(arr);
    const _cleanSources = () => _cites.resolve(_promptUrls);
    const _flushAnnotations = function* () {
      const clean = _cleanSources();
      if (clean.length) yield { __annotations: clean };
    };
    const _logTiming = () => {
      const cached = _usage?.prompt_tokens_details?.cached_tokens || 0;
      logger.info('timing', `${model}: ttft=${_ttft ?? '-'}ms total=${Date.now() - _t0}ms cache=${cached > 0 ? 'HIT(' + cached + ' reused)' : 'off'} in=${_usage?.prompt_tokens || 0} out=${_usage?.completion_tokens || 0}${Number.isFinite(_usage?.cost) ? ' $' + _usage.cost.toFixed(6) : ''}`);
      // Web-search sources visibility: how many genuine citations survived (after
      // dropping context-echoed URLs) vs how many were captured raw, and — when
      // nothing was captured — which citation-ish fields the payload actually had.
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
        try { errBody = await res.text(); } catch { /* ignore */ }
        // Refused for the room it asked for (the key's credit covers less, a
        // host serves the model with less, the request and the room together
        // pass the model's window): once more, asking for what it can have,
        // never less than answers had before. Before anything else reads the
        // refusal, so a room problem is never taken for a key or length one.
        const _less = !opts._roomRetried && roomAfterRefusal({ status: res.status, body: errBody, asked: room });
        if (_less) {
          _clearTimers();
          logger.warn('openrouter', `${model} refused ${room} tokens of room (${res.status}): asking for ${_less}`);
          _finished = true;   // this response is over; the retry guards its own
          yield* _streamMessages(messages, model, { ...opts, room: _less, _roomRetried: true });
          return;
        }
        logger.error('openrouter', `Error ${res.status}${paidByUser(auth) ? (auth.owner === 'company' ? ' (company key)' : ' (user key)') : ''} body: ${scrub(errBody.slice(0, 500))}`);
        // On the user's own key: a clear code (rejected, out of credit, model
        // unavailable, rate limited), never a quiet fallback to another model
        // on their account (ADR 0022).
        const userErr = userKeyFailure(auth, res.status, errBody);
        if (userErr) { _clearTimers(); throw userErr; }
        // Longer than this model reads: once more on the long-context model.
        const longer = _longerModel(model, auth, res.status, errBody);
        if (longer) {
          _clearTimers();
          _finished = true;   // this response is over; the longer model's stream guards its own
          yield* _streamMessages(messages, longer, { ...opts, room: undefined, _roomRetried: false });
          return;
        }
        // Model not found — fall back to Claude Sonnet rather than crashing
        if (res.status === 404 && model !== FALLBACK_MODEL && !paidByUser(auth)) {
          _clearTimers();
          logger.warn('openrouter', `Model ${model} returned 404 — falling back to ${FALLBACK_MODEL}`);
          _finished = true;   // this response is over; the fallback stream guards its own
          yield* _streamMessages(messages, FALLBACK_MODEL, { ...opts, room: undefined, _roomRetried: false });
          return;
        }
        throw Object.assign(new Error(`OpenRouter error ${res.status}`), { status: res.status });
      }

      noteUserKeyOk(auth);
      // Parse OpenAI-format SSE: data: {"choices":[{"delta":{"content":"..."}}]}
      const reader  = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        _armStall(); // data (or clean end) arrived — the stream isn't stalled
        if (done) { _finished = true; break; }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop(); // keep partial last line for next iteration
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') {
            _finished = true;
            _logTiming();
            yield* _cutNote();
            yield* _flushAnnotations();   // sources before usage — client shows them, route meters usage
            // Hand the real accounting to the consumer as a sentinel object —
            // downstream loops translate it to a {type:'usage'} event for metering.
            if (_usage && !_usageYielded) { _usageYielded = true; yield { __usage: _usage, __usageModel: model }; }
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const _choice = parsed.choices?.[0];
            const delta  = _choice?.delta?.content;
            if (delta) { if (_ttft === null) _ttft = Date.now() - _t0; yield delta; chunksYielded++; }
            // Citations ride the delta (streaming) or the final message (non-stream fallback).
            _collectAnnotations(_choice?.delta?.annotations || _choice?.message?.annotations);
            // Perplexity-style citations: top-level `citations`, or on the message.
            _collectCitationUrls(parsed.citations || _choice?.message?.citations);
            // Perplexity Sonar's CURRENT shape: a `search_results` array of
            // {title,url,date} — replaces the old bare-URL `citations` array. Read
            // it from every place it can ride (top-level, final message, delta) so
            // Sonar's inline [1]/[2] markers actually resolve to source chips.
            _collectCitationUrls(parsed.search_results || _choice?.message?.search_results || _choice?.delta?.search_results);
            // One-shot shape probe: if web ran but we still have no sources by the
            // time text is flowing, record which citation-ish keys the payload
            // actually carried — so a future format change is a log line, not a
            // silent "just numbers" regression.
            if (opts.web && _cites.rawCount() === 0) {
              for (const k of ['citations', 'search_results', 'annotations', 'sources', 'references']) {
                if (parsed[k] != null) _webKeysSeen.add('root.' + k);
                if (_choice?.message?.[k] != null) _webKeysSeen.add('message.' + k);
                if (_choice?.delta?.[k] != null) _webKeysSeen.add('delta.' + k);
              }
            }
            if (parsed.usage) _usage = parsed.usage;
            if (ranOutOfRoom(_choice)) _cut = true;
          } catch { /* malformed SSE line — skip */ }
        }
      }
      _logTiming();
      yield* _cutNote();
      yield* _flushAnnotations();
      if (_usage && !_usageYielded) { _usageYielded = true; yield { __usage: _usage, __usageModel: model }; }
      return; // success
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

/**
 * Single-turn streaming completion.
 * Streaming completion (system + single user message).
 *
 * @param {string}       systemPrompt
 * @param {string|Array} userMessage — plain string or OpenAI-format vision array
 * @param {string}       model       — OpenRouter model ID e.g. 'openai/gpt-4o'
 */
// Anthropic models on OpenRouter honor cache_control passthrough. Mark the (now
// static) system prompt as cacheable so repeat requests skip re-processing the
// ~2.5k-token prefix — a large time-to-first-token win. Other providers don't use
// this field, so only emit the block form for Anthropic to avoid handing them an
// unexpected array-shaped system message.
function _systemMessage(systemPrompt, model) {
  const anthropic = typeof model === 'string' && model.startsWith('anthropic/');
  // ── ARRAY FORM: [stable, …variable] ────────────────────────────────────
  // A caller that knows which half of its prompt never changes passes both,
  // and the cache breakpoint goes after the STABLE block only. Without this a
  // single string is all-or-nothing: append one per-request line and the whole
  // prefix stops matching, so nothing after it in the conversation can be
  // cached either. Non-Anthropic providers get the blocks concatenated, which
  // is exactly what they got before.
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

// Anthropic-only: put a cache breakpoint on the LAST message so the ENTIRE
// conversation prefix (system + every prior turn) is cached. Next turn reads the
// longest matching prefix instead of re-processing the whole transcript — only the
// new increment is fresh. Without this we cache just the ~2.5k-token system prompt
// and re-bill the growing history at full input price every turn.
// Other providers ignore/reject the block form, so we leave their messages alone.
function _cacheHistory(messages, model, breakpointIndex) {
  if (!(typeof model === 'string' && model.startsWith('anthropic/'))) return messages;
  if (!messages.length) return messages;
  const out = messages.slice();
  // Default: the last message — right for a conversation, where the whole
  // transcript so far is the reusable prefix. WRONG for a fixed few-shot
  // followed by one per-request input, where the last message is the one thing
  // that is never the same twice: the breakpoint lands past everything stable
  // and the entry can never be read back. Such a caller names its own index.
  const at = Number.isInteger(breakpointIndex)
    ? Math.max(0, Math.min(breakpointIndex, out.length - 1))
    : out.length - 1;
  const last = out[at];
  const mark = { type: 'ephemeral' };
  let content = last.content;
  if (typeof content === 'string') {
    if (!content) return messages;   // nothing to cache
    content = [{ type: 'text', text: content, cache_control: mark }];
  } else if (Array.isArray(content) && content.length) {
    // Tag only the final content block (e.g. the text after any image parts).
    content = content.map((part, i) => {
      if (i !== content.length - 1) return part;
      if (typeof part === 'string') return { type: 'text', text: part, cache_control: mark };
      return { ...part, cache_control: mark };
    });
  } else {
    return messages;   // empty/unknown content — don't touch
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

/**
 * Multi-turn streaming with conversation history.
 * Streaming completion with prior conversation history.
 *
 * @param {string} systemPrompt
 * @param {Array}  openaiMessages — OpenAI-format [{role, content}] array
 * @param {string} model          — OpenRouter model ID
 */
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

/**
 * Non-streaming completion via OpenRouter. Used for background tasks
 * (memory extraction, title generation, etc.) that don't need streaming.
 *
 * @param {string}       systemPrompt
 * @param {string|Array} userMessage
 * @param {string}       model — OpenRouter model ID
 * @param {number}       [maxTokens]
 * @returns {Promise<string>} — the response text
 */
async function openrouterCompletion(systemPrompt, userMessage, model, maxTokens, opts = {}) {
  // The key's own context from the gateway (a company's OpenRouter key among
  // its others, llmAuth.routeFor), else the request's.
  const auth = opts.auth || currentLlmAuth();
  const apiKey = openRouterKey(auth);
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user',   content: toContent(userMessage) },
  ];

  // An empty completion is NOT an overload (see the throw below) — it gets its
  // own reason so the log stops crying "overloaded" at a 200 OK, and so it
  // retries ONCE immediately instead of walking the 1s/2s/4s overload ladder.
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
      // Empty content on a 200: usually a reasoning model that spent its whole
      // token budget on hidden thinking (the exact failure the _reasoningFor
      // cap above now prevents), occasionally a stray empty choice. Distinct
      // from an overload — one immediate retry, then fail fast.
      if (!text) throw Object.assign(new Error('Empty response from OpenRouter'), { status: 503, emptyResponse: true });
      if (data.usage && typeof opts.onUsage === 'function') { try { opts.onUsage(data.usage); } catch { /* accounting only */ } }
      if (typeof opts.onFinish === 'function') { try { opts.onFinish(_finishOf(data.choices?.[0])); } catch { /* a caller's note only */ } }
      return text;
    } catch (err) {
      if (err.emptyResponse) {
        if (attempt < 1) { retryReason = 'empty'; continue; } // one retry, no backoff
        throw err;
      }
      if (isRetryable(err.status) && attempt < MAX_RETRIES) { retryReason = 'overloaded'; continue; }
      throw err;
    }
  }
}

/**
 * Non-streaming completion with conversation history via OpenRouter.
 * opts.onFinish(reason) hears how the answer ended: "length" when it ran out
 * of room (dictation cleanup pastes the uncleaned transcript then).
 */
async function openrouterCompletionWithMessages(systemPrompt, openaiMessages, model, maxTokens, opts = {}) {
  // The key's own context from the gateway (a company's OpenRouter key among
  // its others, llmAuth.routeFor), else the request's.
  const auth = opts.auth || currentLlmAuth();
  const apiKey = openRouterKey(auth);
  // opts.cacheBreakpoint indexes into openaiMessages; +1 for the system message
  // this prepends. A caller with a fixed few-shot points it at the last example.
  const bp = Number.isInteger(opts.cacheBreakpoint) ? opts.cacheBreakpoint + 1 : undefined;
  const messages = _cacheHistory([
    _systemMessage(systemPrompt, model),
    ...openaiMessages.map(m => ({
      role:    m.role === 'assistant' ? 'assistant' : 'user',
      content: m.role === 'user' ? toContent(m.content) : (m.content || ''),
    })),
  ], model, bp);

  // An empty completion is NOT an overload (see the throw below) — it gets its
  // own reason so the log stops crying "overloaded" at a 200 OK, and so it
  // retries ONCE immediately instead of walking the 1s/2s/4s overload ladder.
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
      // Empty content on a 200: usually a reasoning model that spent its whole
      // token budget on hidden thinking (the exact failure the _reasoningFor
      // cap above now prevents), occasionally a stray empty choice. Distinct
      // from an overload — one immediate retry, then fail fast.
      if (!text) throw Object.assign(new Error('Empty response from OpenRouter'), { status: 503, emptyResponse: true });
      if (data.usage && typeof opts.onUsage === 'function') { try { opts.onUsage(data.usage); } catch { /* accounting only */ } }
      if (typeof opts.onFinish === 'function') { try { opts.onFinish(_finishOf(data.choices?.[0])); } catch { /* a caller's note only */ } }
      return text;
    } catch (err) {
      if (err.emptyResponse) {
        if (attempt < 1) { retryReason = 'empty'; continue; } // one retry, no backoff
        throw err;
      }
      if (isRetryable(err.status) && attempt < MAX_RETRIES) { retryReason = 'overloaded'; continue; }
      throw err;
    }
  }
}

/**
 * Pre-warm the connection to OpenRouter (DNS + TCP + TLS handshake) so the
 * first real user request doesn't pay ~100-300ms of connection setup. fetch
 * (undici) keeps the socket pooled per-origin. Fire-and-forget; refreshed
 * every 4 minutes to keep a socket warm through idle periods.
 */
function prewarmConnection() {
  const ping = () => {
    fetch('https://openrouter.ai/api/v1/models', { method: 'HEAD' }).catch(() => {});
  };
  ping();
  setInterval(ping, 4 * 60 * 1000).unref();
}

module.exports = { openrouterStream, openrouterStreamWithHistory, openrouterCompletion, openrouterCompletionWithMessages, prewarmConnection, ranOutOfRoom, _internal: { _reasoningFor } };
