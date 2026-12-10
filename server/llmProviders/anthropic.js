'use strict';


const sdk = require('@anthropic-ai/sdk');
const Anthropic = sdk.default || sdk;
const logger = require('../logger');
const { TOKENS, TIMEOUTS, ANTHROPIC } = require('../config');
const { roomFor, roomAfterRefusal, PREVIOUS_ROOM } = require('../answerRoom');
const { providerKey, userKeyFailure, noteUserKeyOk } = require('../llmAuth');
const { createCollector, extractPromptUrls } = require('../citations');
const { scrub } = require('../secretScrub');
const F = require('./anthropicFormat');
const { searchTool } = require('../webSources');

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

const REFUSAL_TEXT = 'The AI declined to answer this request. Try asking in a different way.';

function _thinks(native) {
  const id = String(native || '');
  return Object.keys(ANTHROPIC.thinking).find((k) => id === k || id.startsWith(`${k}-`)) || null;
}

function _thinkingFor(native, kind) {
  if (/^claude-haiku-5/.test(String(native || ''))) return { thinking: { type: 'disabled' } };
  const row = _thinks(native);
  if (!row) return {};
  const out = { output_config: { effort: ANTHROPIC.thinking[row][kind === 'chat' ? 'chat' : 'background'] } };
  if (kind === 'chat') out.thinking = { type: 'adaptive', display: 'summarized' };
  return out;
}

function _params({ system, messages, model, maxTokens, cacheAt, kind }) {
  const { system: sys, messages: msgs } = F.toAnthropic({ system, messages, cacheAt });
  return { model: model.native, max_tokens: maxTokens || TOKENS.sonnetStream, ...(sys ? { system: sys } : {}), messages: msgs, ..._thinkingFor(model.native, kind) };
}

function _backgroundRoom(model, asked) {
  if (!_thinks(model.native)) return asked;
  return Math.min(roomFor(model.native), (asked || TOKENS.sonnetStream) + ANTHROPIC.thinkingRoom);
}

function _toolRoom(model, asked) {
  const base = asked || 1024;
  if (!_thinks(model.native)) return base;
  return Math.max(base, Math.min(ANTHROPIC.toolRoomCap, base + ANTHROPIC.toolThinkingRoom));
}

const _resume = (params, final) => ({ ...params, messages: [...params.messages, { role: 'assistant', content: final.content }] });

const _transient = (status) => status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
const _errorText = (err) => `${(err && err.message) || ''} ${JSON.stringify((err && err.error) || '')}`;

async function* stream({ auth, system, messages, model, web = false, maxTokens, cacheAt, reportCut = false, webSearch = null }) {
  const client = _client(auth);
  let params = { ..._params({ system, messages, model, maxTokens: maxTokens || roomFor(model.native), cacheAt, kind: 'chat' }), stop_sequences: STOP_TURN_MARKERS };
  if (web) params.tools = [searchTool(F.webSearchTool(model.native), webSearch)];
  const promptUrls = web ? extractPromptUrls([{ content: system }, ...(messages || [])]) : null;

  const run = { cites: createCollector(), results: createCollector(), length: 0, space: '', promptUrls };
  let usage = null;
  let final;
  for (let turn = 0; ; turn++) {
    final = yield* _attempt(client, params, run, { auth, model });
    usage = F.addUsage(usage, final.usage);
    if (final.stop_reason !== 'pause_turn' || turn >= ANTHROPIC.pauseTurns) break;
    params = _resume(params, final);
  }

  if (final.stop_reason === 'pause_turn' || final.stop_reason === 'refusal') {
    logger.warn('anthropic', `${model.native} stopped: ${final.stop_reason}`);
  }
  if (final.stop_reason === 'refusal') yield run.length ? `\n\n${REFUSAL_TEXT}` : REFUSAL_TEXT;
  if (reportCut && final.stop_reason === 'max_tokens') yield { __cut: true };
  const cited = run.cites.resolve(promptUrls);
  const sources = cited.length ? cited : run.results.resolve(promptUrls);
  if (sources.length) yield { __annotations: sources };
  const normalized = F.normalizeUsage(usage);
  if (normalized) yield { __usage: normalized, __usageModel: model.id };
}

async function* _attempt(client, params, run, { auth, model }) {
  let retried = false;
  for (;;) {
    const first = !retried && params.max_tokens > PREVIOUS_ROOM;
    const maxRetries = first ? 0 : (retried ? Math.max(0, TIMEOUTS.retryMaxAttempts - 1) : undefined);
    const progress = { said: false };
    try {
      return yield* _streamOnce(client, params, run, progress, { auth, maxRetries });
    } catch (err) {
      if (err && err.qmStalled) throw err;
      if (!progress.said && !retried && err instanceof Anthropic.APIError) {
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

function _say(run, text) {
  if (!text) return '';
  const [said, space] = F.trailingSpace(run.space + text);
  run.space = space;
  run.length += said.length;
  return said;
}

async function* _streamOnce(client, params, run, progress, { auth, maxRetries }) {
  const controller = new AbortController();
  let stalled = false;
  let stallTimer = null;
  const arm = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, STREAM_TIMEOUT_MS);
  };
  let finished = false;

  const blocks = new Map();
  try {
    arm();
    const s = client.messages.stream(params, { signal: controller.signal, ...(Number.isInteger(maxRetries) ? { maxRetries } : {}) });
    for await (const ev of s) {
      arm();
      if (ev.type === 'message_start') {
        noteUserKeyOk(auth);
      } else if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'text') {
        blocks.set(ev.index, { citations: [...(ev.content_block.citations || [])] });
        const out = _say(run, ev.content_block.text);
        if (out) { progress.said = true; yield out; }
      } else if (ev.type === 'content_block_delta') {
        if (ev.delta.type === 'text_delta' && ev.delta.text) {
          const out = _say(run, ev.delta.text);
          if (out) { progress.said = true; yield out; }
        } else if (ev.delta.type === 'citations_delta') { const b = blocks.get(ev.index); if (b) b.citations.push(ev.delta.citation); }
      } else if (ev.type === 'content_block_stop') {
        const b = blocks.get(ev.index);
        blocks.delete(ev.index);
        const marks = b && b.citations.length ? F.citeMarks(run.cites.cite(F.citedPages(b.citations), run.promptUrls)) : '';
        if (marks) { run.length += marks.length; yield marks; }
      }
    }
    const final = await s.finalMessage();
    finished = true;
    run.results.addUrls(F.searchResultSources(final.content));
    return final;
  } catch (err) {
    if (stalled) throw Object.assign(new Error(`AI response stalled — no data for ${STREAM_TIMEOUT_MS / 1000}s. Please try again.`), { qmStalled: true });
    throw err;
  } finally {
    clearTimeout(stallTimer);
    if (!finished) controller.abort();
  }
}

async function complete({ auth, system, messages, model, maxTokens, cacheAt, onUsage, onFinish, signal }) {
  const client = _client(auth);
  let params = _params({ system, messages, model, maxTokens: _backgroundRoom(model, maxTokens), cacheAt, kind: 'background' });
  const content = [];
  let usage = null;
  let final;
  try {
    for (let turn = 0; ; turn++) {
      final = await client.messages.stream(params, signal ? { signal } : undefined).finalMessage();
      content.push(...(final.content || []));
      usage = F.addUsage(usage, final.usage);
      if (final.stop_reason !== 'pause_turn' || turn >= ANTHROPIC.pauseTurns) break;
      params = _resume(params, final);
    }
  } catch (err) {
    throw _failure(auth, err, model);
  }
  noteUserKeyOk(auth);
  if (typeof onUsage === 'function' && usage) { try { onUsage(F.normalizeUsage(usage)); } catch { } }
  if (typeof onFinish === 'function') { try { onFinish(final.stop_reason === 'max_tokens' ? 'length' : (final.stop_reason || null)); } catch { } }
  if (final.stop_reason === 'pause_turn' || final.stop_reason === 'refusal') {
    logger.warn('anthropic', `${model.native} stopped: ${final.stop_reason}`);
  }
  if (final.stop_reason === 'refusal') throw Object.assign(new Error(REFUSAL_TEXT), { status: 422, refusal: true });
  const text = F.textOf({ content });
  if (!text) throw Object.assign(new Error('Empty response from Anthropic'), { status: 503, emptyResponse: true });
  return text;
}

async function toolCompletion({ auth, messages, model, tools, maxTokens, timeoutMs }) {
  const client = _client(auth);
  const params = { ..._params({ messages, model, maxTokens: _toolRoom(model, maxTokens), kind: 'background' }), tools: F.toAnthropicTools(tools) };
  if (!params.tools.length) delete params.tools;
  let final;
  try {
    final = await client.messages.create(params, { timeout: Math.max(500, timeoutMs || 0), maxRetries: 0 });
  } catch (err) {
    throw _failure(auth, err, model);
  }
  noteUserKeyOk(auth);
  const out = F.toOpenAiCompletion(final, model.id);
  if (final.stop_reason === 'refusal') {
    logger.warn('anthropic', `${model.native} stopped: refusal`);
    const msg = out.choices[0].message;
    if (!msg.content && !msg.tool_calls) msg.content = REFUSAL_TEXT;
  }
  return out;
}

module.exports = { stream, complete, toolCompletion, BASE_URL, REFUSAL_TEXT };
