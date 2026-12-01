import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.join(HERE, '..', rel), 'utf8');

// How long one streamed answer may be (answerRoom.js, 2026-11-09). Every
// streamed answer had 8,192 tokens, on every path. "Remove those limits … and
// keep it like that", and "it's not just open router, even when adding API keys
// like the enterprise server": now each asks for its model's own maximum, on
// QuickMind's key and on a person's or a company's OpenRouter, Anthropic and
// OpenAI keys; a refusal about room is asked once more with what the key can
// take (never less than before); and no answer is stopped at 15 minutes.
//
// The real gateway, the OpenRouter client and both direct adapters (Anthropic's
// through the official SDK) run against a stand-in network that records every
// request.

const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const OR_USER_KEY = 'sk-or-v1-user-' + 'u'.repeat(30);
const ANT_KEY = 'sk-ant-api03-' + 'a'.repeat(40);
const OAI_KEY = 'sk-proj-' + 'o'.repeat(40);

const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const RELOAD = [
  '../config', '../answerRoom', '../llmAuth', '../llmModels', '../openrouterClient', '../llmGateway',
  '../llmProviders/anthropic', '../llmProviders/openai',
];
const ENV = { OPENROUTER_API_KEY: PLATFORM_KEY, AI_RETRY_MAX: '1', AI_RETRY_BASE_DELAY: '1', ANSWER_MAX_TOKENS: '' };
const saved = {};
const prevEnv = {};
let prevFetch;

const statusWrites = [];
let calls = [];
let replies = [];
let A, G, R;

const sseBody = (lines) => lines.join('');
const respond = (status, body, headers = {}) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1', ...headers } });
const orStream = (parts) => () => new Response(sseBody([
  ...parts.map((t) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`),
  'data: [DONE]\n\n',
]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const antStream = (parts) => () => new Response(sseBody([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...parts.map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const oaiStream = (parts) => () => new Response(sseBody([
  ...parts.map((t) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`),
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3 } })}\n\n`,
  'data: [DONE]\n\n',
]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const antError = (status, type, message) => respond(status, { type: 'error', error: { type, message } });

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { prevEnv[k] = process.env[k]; if (v === '') delete process.env[k]; else process.env[k] = v; }
  prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
    calls.push({ url: String(url), body });
    const next = replies.length > 1 ? replies.shift() : replies[0];
    return next();
  };
  for (const p of [dbPath, keysPath]) saved[p] = require.cache[p];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
  require.cache[keysPath] = {
    id: keysPath, filename: keysPath, loaded: true,
    exports: { markStatus: async (...a) => { statusWrites.push(a); }, activeKeyForSubject: async () => null },
  };
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  G = require('../llmGateway');
  R = require('../answerRoom');
});

afterAll(() => {
  globalThis.fetch = prevFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => { calls = []; replies = []; statusWrites.length = 0; });

async function collect(gen) {
  let text = '';
  for await (const p of gen) if (typeof p === 'string') text += p;
  return text;
}
const ownKey = (provider, apiKey) => (fn) => A.runWithLlmAuth(A.userAuth({ userId: 'u1', provider, apiKey }), fn);
// A company's keys (ADR 0037 addendum): one per provider, each call routed by its model.
const companyKeys = (fn) => A.runWithLlmAuth(A.userAuth({
  userId: 'u2', provider: 'anthropic', apiKey: ANT_KEY, companyId: 'c1', role: 'member',
  keys: [{ provider: 'anthropic', apiKey: ANT_KEY }, { provider: 'openai', apiKey: OAI_KEY }, { provider: 'openrouter', apiKey: OR_USER_KEY }],
}), fn);
const maxOf = (c) => (c.body.max_tokens ?? c.body.max_completion_tokens ?? c.body.max_output_tokens);

describe('each model\'s own maximum', () => {
  it('every model QuickMind routes to asks for its own, and none for the old 8,192', () => {
    const { OPENROUTER } = require('../config');
    const expected = {
      'anthropic/claude-haiku-4-5': 64000, 'anthropic/claude-sonnet-4-6': 128000, 'anthropic/claude-haiku-5.5': 128000,
      'anthropic/claude-opus-5.5': 128000, 'openai/gpt-6.1-terra': 128000, 'openai/gpt-6-luna': 128000,
      'openai/gpt-4o': 16384, 'openai/gpt-oss-120b': 32768, 'google/gemini-2.5-flash': 65535,
      'google/gemini-2.5-flash-lite': 65535, 'google/gemini-2.5-pro': 65535, 'google/gemini-3.8-flash': 65536,
      'perplexity/sonar': 128000,
    };
    const routed = new Set([...Object.values(OPENROUTER.models), OPENROUTER.webModel]);
    for (const id of routed) {
      expect(expected[id], `${id} has its own maximum here`).toBeDefined();
      expect(R.roomFor(id), id).toBe(expected[id]);
      expect(R.roomFor(id), id).toBeGreaterThan(8192);
    }
    // The ids the direct providers take (llmModels.nativeId).
    expect(['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-5-5', 'gpt-6-luna', 'gpt-6.1-terra'].map(R.roomFor))
      .toEqual([64000, 128000, 128000, 128000, 128000]);
    expect(R.roomFor('mistralai/a-model-not-listed')).toBe(R.UNLISTED_ROOM);
  });

  it('ANSWER_MAX_TOKENS, unset, is a brake an operator can pull', () => {
    process.env.ANSWER_MAX_TOKENS = '20000';
    try {
      expect(R.roomFor('anthropic/claude-opus-5.5')).toBe(20000);
      expect(R.roomFor('openai/gpt-4o')).toBe(16384);
    } finally { delete process.env.ANSWER_MAX_TOKENS; }
    expect(R.roomFor('anthropic/claude-opus-5.5')).toBe(128000);
  });
});

describe('a refusal about room', () => {
  const ask = (status, body, asked = 128000, rateLimit = false) => R.roomAfterRefusal({ status, body, asked, rateLimit });

  it('a key\'s credit: what it can afford, never less than answers had before', () => {
    const msg = (n) => JSON.stringify({ error: { message: `This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford ${n}. To increase, visit https://openrouter.ai/settings/credits and add more credits`, code: 402 } });
    expect(ask(402, msg(20313))).toBe(20313);
    // Less than 8,192: the old request would have been refused as well, and
    // is again, with the same out-of-credit answer.
    expect(ask(402, msg(3000))).toBe(8192);
  });

  it('the model\'s maximum, as the provider says it', () => {
    expect(ask(400, '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-haiku-4-5-20251001"}}')).toBe(64000);
    expect(ask(400, 'max_tokens is too large: 128000. This model supports at most 16384 completion tokens, whereas you provided 128000.')).toBe(16384);
    expect(ask(400, 'Invalid value for max_tokens')).toBe(8192);
  });

  it('the request and its room together past the model\'s window: what is left, when that is at least the old room', () => {
    expect(ask(400, 'input length and `max_tokens` exceed context limit: 188240 + 128000 > 200000, decrease input length or `max_tokens` and try again')).toBe(200000 - 188240 - 2000);
    expect(ask(400, "This endpoint's maximum context length is 1000000 tokens. However, you requested about 1078000 tokens (950000 of text input, 128000 in the output). Please reduce the length of either one")).toBe(1000000 - 950000 - 10000);
    expect(ask(400, "This model's maximum context length is 400000 tokens. However, you requested 450000 tokens (322000 in the messages, 128000 in the completion).")).toBe(400000 - 322000 - 4000);
    // The request alone nearly fills the window: the old room would have
    // failed too, so it is not about room, and the long-request path takes it.
    expect(ask(400, 'input length and `max_tokens` exceed context limit: 195000 + 128000 > 200000')).toBeNull();
  });

  it('a per-minute limit that counted the maximum (Anthropic, OpenAI): once more at the old room; never on OpenRouter, never out of money', () => {
    const tpm = 'Request too large for gpt-6.1-terra in organization org-x on tokens per min (TPM): Limit 30000, Requested 140000.';
    expect(ask(429, tpm, 128000, true)).toBe(8192);
    expect(ask(429, tpm, 128000, false)).toBeNull();
    expect(ask(429, '{"error":{"code":"insufficient_quota"}}', 128000, true)).toBeNull();
  });

  it('nothing else is about room, and an ask of the old room or less has nothing to give back', () => {
    expect(ask(400, 'Invalid image data')).toBeNull();
    expect(ask(401, 'invalid x-api-key')).toBeNull();
    expect(ask(500, 'max_tokens')).toBeNull();
    expect(ask(402, 'can only afford 2000', 8192)).toBeNull();
  });
});

describe('on QuickMind\'s key and a person\'s own OpenRouter key', () => {
  it('a streamed answer asks OpenRouter for its model\'s maximum', async () => {
    replies = [orStream(['Hello', ' there'])];
    expect(await collect(G.llmStream('Be brief.', 'hi', 'anthropic/claude-opus-5.5'))).toBe('Hello there');
    expect(maxOf(calls[0])).toBe(128000);
    replies = [orStream(['ok'])];
    await ownKey('openrouter', OR_USER_KEY)(() => collect(G.llmStream('s', 'hi', 'google/gemini-2.5-flash')));
    expect(maxOf(calls[1])).toBe(65535);
  });

  it('a key whose credit covers less is asked once more for what it can afford, and answers; its key is not marked out of credit', async () => {
    replies = [
      respond(402, { error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 20313.', code: 402 } }),
      orStream(['Here', ' it is']),
    ];
    const text = await ownKey('openrouter', OR_USER_KEY)(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-sonnet-4-6')));
    expect(text).toBe('Here it is');
    expect(calls.map(maxOf)).toEqual([128000, 20313]);
    expect(statusWrites).toEqual([]);
  });

  it('a key that cannot afford even the old room is told so, as before', async () => {
    replies = [
      respond(402, { error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 900.', code: 402 } }),
      respond(402, { error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 8192 tokens, but can only afford 900.', code: 402 } }),
    ];
    await expect(ownKey('openrouter', OR_USER_KEY)(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-sonnet-4-6'))))
      .rejects.toMatchObject({ byok: true, code: 'byok_no_credit' });
    expect(calls.map(maxOf)).toEqual([128000, 8192]);
  });
});

describe('on a company\'s own keys (and a person\'s): Anthropic and OpenAI directly', () => {
  it('Claude asks Anthropic for its own maximum', async () => {
    replies = [antStream(['ok'])];
    expect(await companyKeys(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-opus-5.5')))).toBe('ok');
    expect(new URL(calls[0].url).host).toBe('api.anthropic.com');
    expect(calls[0].body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 128000 });
    calls = [];
    replies = [antStream(['ok'])];
    await ownKey('anthropic', ANT_KEY)(() => collect(G.llmStream('s', 'hi', 'google/gemini-2.5-flash')));
    expect(calls[0].body).toMatchObject({ model: 'claude-haiku-4-5', max_tokens: 64000 });
  });

  it('an Anthropic account whose per-minute output limit counts the whole maximum: at once, once more at the old room', async () => {
    replies = [
      antError(429, 'rate_limit_error', 'This request would exceed the rate limit for your organization of 8,000 output tokens per minute.'),
      antStream(['Answered']),
    ];
    expect(await companyKeys(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-sonnet-4-6')))).toBe('Answered');
    // No SDK retries with the same room in between: two requests, the second smaller.
    expect(calls.map(maxOf)).toEqual([128000, 8192]);
  });

  it('a model whose maximum is lower than asked: Anthropic says it, and that is asked', async () => {
    replies = [
      antError(400, 'invalid_request_error', 'max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-6'),
      antStream(['ok']),
    ];
    expect(await companyKeys(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-sonnet-4-6')))).toBe('ok');
    expect(calls.map(maxOf)).toEqual([128000, 64000]);
  });

  it('an overloaded Anthropic is retried with the same room, as the SDK always did', async () => {
    replies = [antError(529, 'overloaded_error', 'Overloaded'), antStream(['ok'])];
    expect(await companyKeys(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-opus-5.5')))).toBe('ok');
    expect(calls.map(maxOf)).toEqual([128000, 128000]);
  });

  it('a refusal about the key is still its code, once, with no room games', async () => {
    replies = [antError(401, 'authentication_error', 'invalid x-api-key')];
    await expect(companyKeys(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-opus-5.5')))).rejects.toMatchObject({ byok: true, code: 'byok_invalid_key' });
    expect(calls).toHaveLength(1);
  });

  it('GPT asks OpenAI for its own maximum; a per-minute limit that counted it is asked once more at the old room (the ladder\'s next try)', async () => {
    replies = [oaiStream(['ok'])];
    expect(await companyKeys(() => collect(G.llmStream('s', 'hi', 'openai/gpt-6.1-terra')))).toBe('ok');
    expect(new URL(calls[0].url).host).toBe('api.openai.com');
    expect(maxOf(calls[0])).toBe(128000);
    calls = [];
    replies = [
      respond(429, { error: { message: 'Request too large for gpt-6.1-terra in organization org-x on tokens per min (TPM): Limit 30000, Requested 140000.', type: 'tokens', code: 'rate_limit_exceeded' } }),
      oaiStream(['Answered']),
    ];
    expect(await companyKeys(() => collect(G.llmStream('s', 'hi', 'openai/gpt-6.1-terra')))).toBe('Answered');
    expect(calls.map(maxOf)).toEqual([128000, 8192]);
  });
});

describe('a rate limit that is only a rate limit', () => {
  it('is tried no more times than before, on either provider, and ends in its code', async () => {
    // AI_RETRY_MAX is 1 here: before, two tries at 8,192; now the first at the
    // model's room and the second, the same retry, at 8,192.
    replies = [antError(429, 'rate_limit_error', 'Number of requests has exceeded your per-minute rate limit')];
    await expect(companyKeys(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-opus-5.5')))).rejects.toMatchObject({ byok: true, code: 'byok_rate_limited' });
    expect(calls.map(maxOf)).toEqual([128000, 8192]);
    calls = [];
    replies = [respond(429, { error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } })];
    await expect(companyKeys(() => collect(G.llmStream('s', 'hi', 'openai/gpt-6.1-terra')))).rejects.toMatchObject({ byok: true, code: 'byok_rate_limited' });
    expect(calls.map(maxOf)).toEqual([128000, 8192]);
  });
});

describe('no answer is stopped for how long it takes', () => {
  it('the 15-minute ceiling (10 × the stall timer) is gone from all three; the 90 s stall check stays', () => {
    for (const f of ['openrouterClient.js', 'llmProviders/anthropic.js', 'llmProviders/openai.js']) {
      const src = read(f);
      expect(src, f).not.toMatch(/STREAM_TIMEOUT_MS \* 10/);
      expect(src, f).toMatch(/setTimeout\(\(\) => [^,]*abort\(\)[^,]*, STREAM_TIMEOUT_MS\)/);
    }
  });

  it('no stream asks for the old fixed room', () => {
    expect(read('openrouterClient.js')).not.toMatch(/stream: true, max_tokens: TOKENS\.sonnetStream/);
    expect(read('llmProviders/openai.js')).not.toMatch(/const max = maxTokens \|\| TOKENS\.sonnetStream/);
    expect(read('llmProviders/anthropic.js')).toMatch(/maxTokens: maxTokens \|\| roomFor\(model\.native\)/);
  });
});
