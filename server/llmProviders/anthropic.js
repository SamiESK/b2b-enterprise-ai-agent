'use strict';

/**
 * llmProviders/anthropic.js — QuickMind's AI calls on a user's own Anthropic
 * key, through the official SDK (@anthropic-ai/sdk). ADR 0022, phase 2.
 *
 * Speaks the same protocol as openrouterClient.js, so nothing upstream changes:
 *   stream()          yields text deltas, then { __annotations } (web sources)
 *                     and { __usage, __usageModel } once at the end
 *   complete()        resolves to the answer's text; usage via opts.onUsage
 *   toolCompletion()  resolves to an OpenAI-shaped chat completion, which is
 *                     what the tool loops read
 *
 * Only ever runs on the user's key (providerKey throws otherwise). The client
 * is pinned to Anthropic's own host with no auth token, so nothing in the
 * server's environment or a local SDK profile can redirect a user's key or
 * ride along with it. A refusal from Anthropic about the key becomes its BYOK
 * code (userKeyFailure); nothing falls back to another model or key.
 */

const sdk = require('@anthropic-ai/sdk');
const Anthropic = sdk.default || sdk;
const logger = require('../logger');
const { TOKENS, TIMEOUTS } = require('../config');
const { roomFor, roomAfterRefusal, PREVIOUS_ROOM } = require('../answerRoom');
const { providerKey, userKeyFailure, noteUserKeyOk } = require('../llmAuth');
const { createCollector, extractPromptUrls } = require('../citations');
const { scrub } = require('../secretScrub');
const F = require('./anthropicFormat');

const BASE_URL = 'https://api.anthropic.com';
const STREAM_TIMEOUT_MS = TIMEOUTS.sonnetStream;
const STOP_TURN_MARKERS = ['\nUSER:', '\nASSISTANT:'];

// One client per request context: the key lives on the context, and the
// context's work (answer, memory, titles) shares the client's connection.
const _clients = new WeakMap();
function _client(auth) {
  let client = _clients.get(auth);
  if (!client) {
    client = new Anthropic({
      apiKey: providerKey(auth, 'anthropic'),
      authToken: null,
      baseURL: BASE_URL,
      maxRetries: TIMEOUTS.retryMaxAttempts,
      logLevel: 'warn',
      // A key made outside any workspace names one on every request.
      ...(auth.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': auth.workspaceId } } : {}),
    });
    _clients.set(auth, client);
  }
  return client;
}

/** A failed call as the error QuickMind throws: the key's BYOK code when the
 *  refusal is about the key, otherwise a plain error with the HTTP status. */
function _failure(auth, err, model) {
  if (err && err.byok) return err;
  if (err instanceof Anthropic.APIError && Number.isFinite(err.status)) {
    const userErr = userKeyFailure(auth, err.status, JSON.stringify(err.error || ''));
    if (userErr) return userErr;
    logger.error('anthropic', `Error ${err.status} (user key) on ${model.native}: ${scrub(String(err.message || '').slice(0, 300))}`);
    return Object.assign(new Error(`Anthropic error ${err.status}`), { status: err.status });
  }
  logger.error('anthropic', `Request failed (user key) on ${model.native}: ${scrub(String((err && err.message) || err).slice(0, 200))}`);
  return Object.assign(new Error('Anthropic could not be reached. Please try again.'), { status: 503 });
}

// Claude Haiku 5.x thinks before it answers when `thinking` is left out, as
// openrouterClient _reasoningFor says for the OpenRouter path. Here it runs
// QuickDot on a person's own key, where the thinking is only delay, so it is
// turned off: Haiku 5.x accepts that at its default effort. Opus 5.5 and
// Sonnet 5.5 refuse `disabled` with a 400, so the pattern names Haiku 5 and
// nothing else, and no other model is sent a thinking setting at all.
function _thinkingFor(native) {
  return /^claude-haiku-5/.test(String(native || '')) ? { thinking: { type: 'disabled' } } : {};
}

function _params({ system, messages, model, maxTokens, cacheAt }) {
  const { system: sys, messages: msgs } = F.toAnthropic({ system, messages, cacheAt });
  return { model: model.native, max_tokens: maxTokens || TOKENS.sonnetStream, ...(sys ? { system: sys } : {}), messages: msgs, ..._thinkingFor(model.native) };
}

// The SDK retries these itself (a request that never got an answer, 408, 409,
// 429, 5xx); a first ask made without its retries gets them on the second.
const _transient = (status) => status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
const _errorText = (err) => `${(err && err.message) || ''} ${JSON.stringify((err && err.error) || '')}`;

/**
 * Stream an answer. `model` is { id, native } (llmModels.directModel); `web`
 * adds Anthropic's own web search tool, whose citations come back as sources.
 *
 * Its room is the model's own maximum (answerRoom.js, 2026-11-09; every answer
 * had 8,192 tokens before): 128K on the 4.6 line and later, 64K on Haiku 4.5.
 * A company's or a person's key can refuse that much before a word is written:
 * a small account's per-minute output limit counts the whole maximum, the
 * request and the room together pass the model's window. The first ask for
 * more than answers had before goes without the SDK's own retries, a refusal
 * about room is asked once more with what the key can take (never less than
 * before), and anything else gets its retries on the second try as it always
 * did. Nothing is retried once a word has been sent.
 */
async function* stream({ auth, system, messages, model, web = false, maxTokens, cacheAt, reportCut = false }) {
  const client = _client(auth);
  const params = { ..._params({ system, messages, model, maxTokens: maxTokens || roomFor(model.native), cacheAt }), stop_sequences: STOP_TURN_MARKERS };
  if (web) params.tools = [F.WEB_SEARCH_TOOL];
  const promptUrls = web ? extractPromptUrls([{ content: system }, ...(messages || [])]) : null;

  let retried = false;
  for (;;) {
    const first = !retried && params.max_tokens > PREVIOUS_ROOM;
    // The first ask goes without the SDK's retries; the one after it gets the
    // rest of them, so no request is tried more times than it was before.
    const maxRetries = first ? 0 : (retried ? Math.max(0, TIMEOUTS.retryMaxAttempts - 1) : undefined);
    let said = false;
    try {
      for await (const piece of _streamOnce(client, params, { auth, model, promptUrls, reportCut, maxRetries })) {
        said = true;
        yield piece;
      }
      return;
    } catch (err) {
      if (err && err.qmStalled) throw err;
      if (!said && !retried && err instanceof Anthropic.APIError) {
        retried = true;
        const less = roomAfterRefusal({ status: err.status, body: _errorText(err), asked: params.max_tokens, rateLimit: true });
        if (less) {
          logger.warn('anthropic', `${model.native} refused ${params.max_tokens} tokens of room (${err.status}): asking for ${less}`);
          params.max_tokens = less;
          continue;
        }
        if (first && _transient(err.status)) continue;
      }
      throw _failure(auth, err, model);
    }
  }
}

/** One request of stream(): its events in QuickMind's protocol. Throws the
 *  SDK's error as it is (stream() reads it), or a stall. */
async function* _streamOnce(client, params, { auth, model, promptUrls, reportCut, maxRetries }) {
  // Same watchdog as openrouterClient: abort when NO data arrives for
  // STREAM_TIMEOUT_MS. No total-duration ceiling (2026-11-09): an answer as
  // long as its model writes can stream for longer than the 15 minutes it was.
  const controller = new AbortController();
  let stalled = false;
  let stallTimer = null;
  const arm = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, STREAM_TIMEOUT_MS);
  };
  let finished = false;

  const cites = createCollector();
  const blocks = new Map();   // content-block index → { start, citations }
  let text = '';
  try {
    arm();
    const s = client.messages.stream(params, { signal: controller.signal, ...(Number.isInteger(maxRetries) ? { maxRetries } : {}) });
    for await (const ev of s) {
      arm();
      if (ev.type === 'message_start') {
        noteUserKeyOk(auth);
      } else if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'text') {
        blocks.set(ev.index, { start: text.length, citations: [...(ev.content_block.citations || [])] });
        if (ev.content_block.text) { text += ev.content_block.text; yield ev.content_block.text; }
      } else if (ev.type === 'content_block_delta') {
        if (ev.delta.type === 'text_delta' && ev.delta.text) { text += ev.delta.text; yield ev.delta.text; }
        else if (ev.delta.type === 'citations_delta') { const b = blocks.get(ev.index); if (b) b.citations.push(ev.delta.citation); }
      } else if (ev.type === 'content_block_stop') {
        const b = blocks.get(ev.index);
        if (b && b.citations.length) cites.addAnnotations(F.citationAnnotations(b.citations, b.start, text.length));
        blocks.delete(ev.index);
      }
    }
    const final = await s.finalMessage();
    finished = true;
    if (final.stop_reason === 'pause_turn' || final.stop_reason === 'refusal') {
      logger.warn('anthropic', `${model.native} stopped: ${final.stop_reason}`);
    }
    // At its limit rather than its end: said as openrouterClient says it.
    if (reportCut && final.stop_reason === 'max_tokens') yield { __cut: true };
    const sources = cites.resolve(promptUrls);
    if (sources.length) yield { __annotations: sources };
    const usage = F.normalizeUsage(final.usage);
    if (usage) yield { __usage: usage, __usageModel: model.id };
  } catch (err) {
    if (stalled) throw Object.assign(new Error(`AI response stalled — no data for ${STREAM_TIMEOUT_MS / 1000}s. Please try again.`), { qmStalled: true });
    throw err;
  } finally {
    clearTimeout(stallTimer);
    // The consumer stopped early (the user closed the window): stop generating
    // too, rather than let the provider finish an answer nobody reads, on the
    // user's own account.
    if (!finished) controller.abort();
  }
}

/** A whole answer, as text. Streams underneath, so a long one cannot hit the
 *  SDK's limit on non-streaming requests. */
async function complete({ auth, system, messages, model, maxTokens, cacheAt, onUsage, onFinish }) {
  const client = _client(auth);
  let final;
  try {
    final = await client.messages.stream(_params({ system, messages, model, maxTokens, cacheAt })).finalMessage();
  } catch (err) {
    throw _failure(auth, err, model);
  }
  noteUserKeyOk(auth);
  const text = F.textOf(final);
  if (!text) throw Object.assign(new Error('Empty response from Anthropic'), { status: 503, emptyResponse: true });
  if (typeof onUsage === 'function' && final.usage) { try { onUsage(F.normalizeUsage(final.usage)); } catch { /* accounting only */ } }
  if (typeof onFinish === 'function') { try { onFinish(final.stop_reason === 'max_tokens' ? 'length' : (final.stop_reason || null)); } catch { /* a caller's note only */ } }
  return text;
}

/**
 * One round of a tool loop. Takes and returns the OpenAI chat format the loops
 * are written in (messages with tool_calls / role:'tool'; choices[0].message).
 */
async function toolCompletion({ auth, messages, model, tools, maxTokens, timeoutMs }) {
  const client = _client(auth);
  const params = { ..._params({ messages, model, maxTokens: maxTokens || 1024 }), tools: F.toAnthropicTools(tools) };
  if (!params.tools.length) delete params.tools;
  let final;
  try {
    // The loop has its own deadline: no SDK retries past it.
    final = await client.messages.create(params, { timeout: Math.max(500, timeoutMs || 0), maxRetries: 0 });
  } catch (err) {
    throw _failure(auth, err, model);
  }
  noteUserKeyOk(auth);
  return F.toOpenAiCompletion(final, model.id);
}

module.exports = { stream, complete, toolCompletion, BASE_URL };
