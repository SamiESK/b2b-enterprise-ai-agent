'use strict';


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
      ...(auth.workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': auth.workspaceId } } : {}),
    });
    _clients.set(auth, client);
  }
  return client;
}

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

function _thinkingFor(native) {
  return /^claude-haiku-5/.test(String(native || '')) ? { thinking: { type: 'disabled' } } : {};
}

function _params({ system, messages, model, maxTokens, cacheAt }) {
  const { system: sys, messages: msgs } = F.toAnthropic({ system, messages, cacheAt });
  return { model: model.native, max_tokens: maxTokens || TOKENS.sonnetStream, ...(sys ? { system: sys } : {}), messages: msgs, ..._thinkingFor(model.native) };
}

const _transient = (status) => status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
const _errorText = (err) => `${(err && err.message) || ''} ${JSON.stringify((err && err.error) || '')}`;

async function* stream({ auth, system, messages, model, web = false, maxTokens, cacheAt, reportCut = false }) {
  const client = _client(auth);
  const params = { ..._params({ system, messages, model, maxTokens: maxTokens || roomFor(model.native), cacheAt }), stop_sequences: STOP_TURN_MARKERS };
  if (web) params.tools = [F.WEB_SEARCH_TOOL];
  const promptUrls = web ? extractPromptUrls([{ content: system }, ...(messages || [])]) : null;

  let retried = false;
  for (;;) {
    const first = !retried && params.max_tokens > PREVIOUS_ROOM;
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

async function* _streamOnce(client, params, { auth, model, promptUrls, reportCut, maxRetries }) {
  const controller = new AbortController();
  let stalled = false;
  let stallTimer = null;
  const arm = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, STREAM_TIMEOUT_MS);
  };
  let finished = false;

  const cites = createCollector();
  const blocks = new Map();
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
    if (!finished) controller.abort();
  }
}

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
  if (typeof onUsage === 'function' && final.usage) { try { onUsage(F.normalizeUsage(final.usage)); } catch { } }
  if (typeof onFinish === 'function') { try { onFinish(final.stop_reason === 'max_tokens' ? 'length' : (final.stop_reason || null)); } catch { } }
  return text;
}

async function toolCompletion({ auth, messages, model, tools, maxTokens, timeoutMs }) {
  const client = _client(auth);
  const params = { ..._params({ messages, model, maxTokens: maxTokens || 1024 }), tools: F.toAnthropicTools(tools) };
  if (!params.tools.length) delete params.tools;
  let final;
  try {
    final = await client.messages.create(params, { timeout: Math.max(500, timeoutMs || 0), maxRetries: 0 });
  } catch (err) {
    throw _failure(auth, err, model);
  }
  noteUserKeyOk(auth);
  return F.toOpenAiCompletion(final, model.id);
}

module.exports = { stream, complete, toolCompletion, BASE_URL };
