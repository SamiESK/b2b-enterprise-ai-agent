'use strict';


const logger = require('../logger');
const { TOKENS, TIMEOUTS } = require('../config');
const { roomFor, roomAfterRefusal } = require('../answerRoom');
const { providerKey, userKeyFailure, noteUserKeyOk } = require('../llmAuth');
const { createCollector, extractPromptUrls } = require('../citations');
const { scrub } = require('../secretScrub');
const { tierOf } = require('../llmModels');
const F = require('./openaiFormat');

const API = 'https://api.openai.com/v1';
const STREAM_TIMEOUT_MS = TIMEOUTS.sonnetStream;
const MAX_RETRIES = TIMEOUTS.retryMaxAttempts;
const RETRY_BASE_MS = TIMEOUTS.retryBaseDelayMs;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function _effort(model) {
  return tierOf(model.id) === 'fast' ? 'low' : undefined;
}

function _retryable(status, body) {
  if (status === 429) return !/insufficient_quota|billing|spend_limit|credit_balance/i.test(body || '');
  return status === 500 || status === 502 || status === 503;
}

function _post(auth, path, body, signal) {
  return fetch(API + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${providerKey(auth, 'openai')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

function _httpFailure(auth, status, body, model) {
  const userErr = userKeyFailure(auth, status, body);
  if (userErr) return userErr;
  logger.error('openai', `Error ${status} (user key) on ${model.native}: ${scrub(String(body || '').slice(0, 300))}`);
  return Object.assign(new Error(`OpenAI error ${status}`), { status });
}

function _networkFailure(err, model) {
  logger.error('openai', `Request failed (user key) on ${model.native}: ${scrub(String((err && err.message) || err).slice(0, 200))}`);
  return Object.assign(new Error('OpenAI could not be reached. Please try again.'), { status: 503 });
}

function _streamFailure(auth, e, model) {
  const code = String((e && (e.code || e.type)) || '');
  if (/insufficient_quota|rate_limit/.test(code)) return _httpFailure(auth, 429, code, model);
  logger.error('openai', `Stream failed (user key) on ${model.native}: ${scrub(String((e && e.message) || code).slice(0, 200))}`);
  return Object.assign(new Error('OpenAI could not finish the answer. Please try again.'), { status: 502 });
}

async function _request(auth, path, body, model, signal, shrink) {
  let shrunk = false;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) await sleep(RETRY_BASE_MS * Math.pow(2, attempt - 1));
    let res;
    try {
      res = await _post(auth, path, body, signal);
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (attempt < MAX_RETRIES) continue;
      throw _networkFailure(err, model);
    }
    if (res.ok) { noteUserKeyOk(auth); return res; }
    const text = await res.text().catch(() => '');
    if (shrink && !shrunk) {
      shrunk = true;
      const smaller = shrink(res.status, text);
      if (smaller) { body = smaller; continue; }
    }
    if (_retryable(res.status, text) && attempt < MAX_RETRIES) continue;
    throw _httpFailure(auth, res.status, text, model);
  }
}

async function* _sseData(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try { yield JSON.parse(data); } catch { }
    }
  }
}

async function* _chatEvents(auth, res, model, onUsage, onFinish = () => {}) {
  for await (const chunk of _sseData(res.body)) {
    if (chunk.error) throw _streamFailure(auth, chunk.error, model);
    const choice = chunk.choices && chunk.choices[0];
    const delta = choice && choice.delta;
    if (delta && typeof delta.content === 'string' && delta.content) yield delta.content;
    if (choice && choice.finish_reason) onFinish(choice.finish_reason);
    if (chunk.usage) onUsage(F.chatUsage(chunk.usage));
  }
}

async function* _responsesEvents(auth, res, model, cites, onUsage, onFinish = () => {}) {
  let text = '';
  const partStart = new Map();
  for await (const ev of _sseData(res.body)) {
    switch (ev.type) {
      case 'response.output_text.delta': {
        const key = `${ev.output_index}:${ev.content_index}`;
        if (!partStart.has(key)) partStart.set(key, text.length);
        if (ev.delta) { text += ev.delta; yield ev.delta; }
        break;
      }
      case 'response.output_text.annotation.added': {
        const base = partStart.get(`${ev.output_index}:${ev.content_index}`) || 0;
        const a = F.responsesCitation(ev.annotation, base);
        if (a) cites.addAnnotations([a]);
        break;
      }
      case 'response.completed':
      case 'response.incomplete':
        if (ev.response && ev.response.usage) onUsage(F.responsesUsage(ev.response.usage));
        if (ev.type === 'response.incomplete' && ev.response && ev.response.incomplete_details
          && ev.response.incomplete_details.reason === 'max_output_tokens') onFinish('length');
        break;
      case 'response.failed':
      case 'error':
        throw _streamFailure(auth, (ev.response && ev.response.error) || ev, model);
      default: break;
    }
  }
}

async function* stream({ auth, system, messages, model, web = false, maxTokens, reportCut = false }) {
  let room = maxTokens || roomFor(model.native);
  const effort = _effort(model);
  const build = (max) => (web
    ? F.responsesBody({ native: model.native, system, messages, maxTokens: max, effort })
    : F.chatBody({ native: model.native, system, messages, maxTokens: max, stream: true, stop: true, effort }));
  const shrink = (status, text) => {
    const less = roomAfterRefusal({ status, body: text, asked: room, rateLimit: true });
    if (!less) return null;
    logger.warn('openai', `${model.native} refused ${room} tokens of room (${status}): asking for ${less}`);
    room = less;
    return build(less);
  };
  const promptUrls = web ? extractPromptUrls([{ content: system }, ...(messages || [])]) : null;

  const controller = new AbortController();
  let stalled = false;
  let stallTimer = null;
  const arm = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, STREAM_TIMEOUT_MS);
  };
  let finished = false;
  let usage = null;
  let finish = null;
  const cites = createCollector();
  try {
    arm();
    const res = await _request(auth, web ? '/responses' : '/chat/completions', build(room), model, controller.signal, shrink);
    const events = web
      ? _responsesEvents(auth, res, model, cites, (u) => { usage = u; }, (r) => { finish = r; })
      : _chatEvents(auth, res, model, (u) => { usage = u; }, (r) => { finish = r; });
    for await (const piece of events) { arm(); yield piece; }
    finished = true;
    if (reportCut && finish === 'length') yield { __cut: true };
    const sources = cites.resolve(promptUrls);
    if (sources.length) yield { __annotations: sources };
    if (usage) yield { __usage: usage, __usageModel: model.id };
  } catch (err) {
    if (stalled) throw new Error(`AI response stalled — no data for ${STREAM_TIMEOUT_MS / 1000}s. Please try again.`);
    if (err && (err.byok || err.status)) throw err;
    throw _networkFailure(err, model);
  } finally {
    clearTimeout(stallTimer);
    if (!finished) controller.abort();
  }
}

async function complete({ auth, system, messages, model, maxTokens, onUsage, onFinish, signal }) {
  const body = F.chatBody({ native: model.native, system, messages, maxTokens: maxTokens || TOKENS.sonnetStream, effort: _effort(model) });
  const res = await _request(auth, '/chat/completions', body, model, signal);
  const data = await res.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw Object.assign(new Error('Empty response from OpenAI'), { status: 503, emptyResponse: true });
  if (data.usage && typeof onUsage === 'function') { try { onUsage(F.chatUsage(data.usage)); } catch { } }
  if (typeof onFinish === 'function') { try { onFinish((data.choices[0] && data.choices[0].finish_reason) || null); } catch { } }
  return text;
}

async function toolCompletion({ auth, messages, model, tools, maxTokens, timeoutMs }) {
  const body = F.chatBody({ native: model.native, messages, maxTokens: maxTokens || 1024, tools, effort: _effort(model) });
  let res;
  try {
    res = await _post(auth, '/chat/completions', body, AbortSignal.timeout(Math.max(500, timeoutMs || 0)));
  } catch (err) {
    throw _networkFailure(err, model);
  }
  if (!res.ok) throw _httpFailure(auth, res.status, await res.text().catch(() => ''), model);
  noteUserKeyOk(auth);
  const data = await res.json();
  return { ...data, model: model.id, usage: F.chatUsage(data.usage) };
}

module.exports = { stream, complete, toolCompletion, API };
