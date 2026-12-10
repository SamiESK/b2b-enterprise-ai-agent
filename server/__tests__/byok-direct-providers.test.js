import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { renderMarkdown } = await import(path.join(ROOT, 'desktop/src/shared/markdown.js'));


const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const OR_USER_KEY = 'sk-or-v1-user-' + 'u'.repeat(30);
const ANT_KEY = 'sk-ant-api03-' + 'a'.repeat(40);
const OAI_KEY = 'sk-proj-' + 'o'.repeat(40);

const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const RELOAD = [
  '../config', '../llmAuth', '../llmModels', '../llmQueue', '../llmClient', '../openrouterClient', '../llmGateway',
  '../llmProviders/anthropic', '../llmProviders/openai', '../usageMeter', '../integrations/toolLoop', '../aiServices',
];
const ENV = { OPENROUTER_API_KEY: PLATFORM_KEY, AI_RETRY_MAX: '1', AI_RETRY_BASE_DELAY: '1' };
const saved = {};
const prevEnv = {};
let prevFetch;

const statusWrites = [];
let calls = [];
let replies = [];
let A, G, AI, LLM, TL;

function sse(events) {
  return events.map((e) => (e === '[DONE]' ? 'data: [DONE]\n\n' : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)).join('');
}
const sseResponse = (events) => () => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const jsonResponse = (status, body, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const antText = (parts, { stop = 'end_turn', usage = { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } = {}) => [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, stop_sequence: null, usage } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...parts.map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];

const antWeb = [
  { type: 'message_start', message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'INTENT: general\n' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"gold price"}' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://gold.example/price', title: 'Gold', encrypted_content: 'x', page_age: null }] } },
  { type: 'content_block_stop', index: 2 },
  { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '', citations: [] } },
  { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://gold.example/price', title: 'Gold', cited_text: 'Gold trades at', encrypted_index: 'e1' } } },
  { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://me.example/about', title: 'Me', cited_text: 'x', encrypted_index: 'e2' } } },
  { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Gold is $2,400.' } },
  { type: 'content_block_stop', index: 3 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20, server_tool_use: { web_search_requests: 1 } } },
  { type: 'message_stop' },
];

const antError = (status, type) => jsonResponse(status, { type: 'error', error: { type, message: type } }, { 'retry-after-ms': '1' });

const oaiChat = (parts) => sseResponse([
  ...parts.map((t) => ({ choices: [{ index: 0, delta: { content: t } }] })),
  { choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } } },
  '[DONE]',
].map((e) => (e === '[DONE]' ? e : { type: 'chunk', ...e })));

const oaiWeb = sseResponse([
  { type: 'response.created', response: { id: 'resp_1' } },
  { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'msg_1', delta: 'Gold is ' },
  { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'msg_1', delta: '$2,400.' },
  { type: 'response.output_text.annotation.added', output_index: 1, content_index: 0, annotation_index: 0, annotation: { type: 'url_citation', url: 'https://gold.example/price', title: 'Gold', start_index: 0, end_index: 15 } },
  { type: 'response.completed', response: { usage: { input_tokens: 300, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
]);
const oaiError = (status, code) => jsonResponse(status, { error: { message: code, type: 'error', param: null, code } });

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { prevEnv[k] = process.env[k]; process.env[k] = v; }
  prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
    calls.push({ url: String(url), headers, body, signal: init.signal });
    const next = replies.length > 1 ? replies.shift() : replies[0];
    return next();
  };
  for (const p of [dbPath, keysPath]) saved[p] = require.cache[p];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
  require.cache[keysPath] = {
    id: keysPath, filename: keysPath, loaded: true,
    exports: {
      markStatus: async (...a) => { statusWrites.push(a); },
      activeKeyForSubject: async (sub) => (sub === 'refused-ant' ? { userId: 'u9', plan: 'pro', provider: 'anthropic', status: 'invalid', apiKey: ANT_KEY } : null),
    },
  };
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  G = require('../llmGateway');
  AI = require('../aiServices');
  LLM = require('../llmClient');
  TL = require('../integrations/toolLoop');
});

afterAll(() => {
  globalThis.fetch = prevFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => { calls = []; replies = []; statusWrites.length = 0; });

const on = (provider, apiKey, status = 'ok') => (fn) =>
  A.runWithLlmAuth(A.userAuth({ userId: 'u1', provider, status, apiKey }), fn);
const onAnthropic = on('anthropic', ANT_KEY);
const onOpenAI = on('openai', OAI_KEY);

async function collect(gen) {
  const out = { text: '', sentinels: [] };
  for await (const p of gen) { if (typeof p === 'string') out.text += p; else out.sentinels.push(p); }
  return out;
}

describe('the gateway sends each key only to its own provider', () => {
  it('QuickMind\'s key and an OpenRouter key go to OpenRouter; Anthropic and OpenAI keys go straight to them', async () => {
    replies = [() => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })];
    await G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50);
    await on('openrouter', OR_USER_KEY)(() => G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50));
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50));
    replies = [() => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })];
    await onOpenAI(() => G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50));

    expect(calls.map((c) => new URL(c.url).host)).toEqual(['openrouter.ai', 'openrouter.ai', 'api.anthropic.com', 'api.openai.com']);
    expect(calls[0].headers.get('authorization')).toBe(`Bearer ${PLATFORM_KEY}`);
    expect(calls[1].headers.get('authorization')).toBe(`Bearer ${OR_USER_KEY}`);
    expect(calls[2].headers.get('authorization')).toBe(`Bearer ${ANT_KEY}`);
    expect(calls[2].headers.get('x-api-key')).toBeNull();
    expect(calls[3].headers.get('authorization')).toBe(`Bearer ${OAI_KEY}`);
    for (const c of calls.slice(2)) expect(JSON.stringify([...c.headers])).not.toContain(PLATFORM_KEY);
  });

  it('a refused context sends nothing to anyone', async () => {
    const err = await new Promise((resolve) => {
      A.withLlmAuthOrRefusal({ user: { sub: 'refused-ant' } }, {}, () => {
        G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50).then(() => resolve(null), resolve);
      });
    });
    expect(err).toMatchObject({ code: 'byok_invalid_key', provider: 'anthropic' });
    expect(calls).toHaveLength(0);
  });
});

describe('Anthropic, through the official SDK', () => {
  it('streams an answer in QuickMind\'s protocol: text, then usage in the shape metering reads', async () => {
    replies = [sseResponse(antText(['Hello', ' there']))];
    const out = await onAnthropic(() => collect(G.llmStream('Be brief.', 'hi', 'google/gemini-2.5-flash')));
    expect(out.text).toBe('Hello there');
    expect(out.sentinels).toEqual([{ __usage: { prompt_tokens: 112, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 100 } }, __usageModel: 'anthropic/claude-haiku-5.5' }]);
    const c = calls[0];
    expect(c.url).toBe('https://api.anthropic.com/v1/messages');
    expect(c.body).toMatchObject({ model: 'claude-haiku-5-5', stream: true, stop_sequences: ['\nUSER:', '\nASSISTANT:'] });
    expect(c.body.system).toEqual([{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }]);
    expect(c.body).not.toHaveProperty('tools');
  });

  it('Claude Haiku 5.x is asked not to think (QuickDot\'s model); Opus and Sonnet 5.5 think at a set level; older Claude is sent no thinking setting', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('Be brief.', 'hi', 'anthropic/claude-haiku-5.5')));
    expect(calls[0].body).toMatchObject({ model: 'claude-haiku-5-5', thinking: { type: 'disabled' } });
    expect(calls[0].body).not.toHaveProperty('output_config');
    for (const id of ['anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5']) {
      calls = [];
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('Be brief.', 'hi', id)));
      expect(calls[0].body, id).toMatchObject({ thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'medium' } });
    }
    calls = [];
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('Be brief.', 'hi', 'anthropic/claude-sonnet-4.5')));
    expect(calls[0].body.model).toBe('claude-sonnet-4-5');
    expect(calls[0].body).not.toHaveProperty('thinking');
    expect(calls[0].body).not.toHaveProperty('output_config');
  });

  it('web questions use Anthropic\'s own search; its citations come back as sources, minus our own context echoed back', async () => {
    replies = [sseResponse(antWeb)];
    const out = await onAnthropic(() => collect(G.llmStream('About the user: https://me.example/about', 'gold price now?', 'perplexity/sonar', { web: true })));
    expect(out.text).toBe('INTENT: general\nGold is $2,400.[1]');
    expect(calls[0].body.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]);
    const sources = out.sentinels.find((s) => s.__annotations).__annotations;
    expect(sources.map((s) => [s.n, s.url, s.span])).toEqual([[1, 'https://gold.example/price', null]]);
  });

  it('a Claude web answer carries [n] marks where it cites, numbered as its sources, which the 1.1.0 app renders as citation marks', async () => {
    const cite = (url, title) => ({ type: 'web_search_result_location', url, title, cited_text: 'x', encrypted_index: 'e' });
    const block = (index, text, cites = []) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '', ...(cites.length ? { citations: [] } : {}) } },
      ...cites.map((citation) => ({ type: 'content_block_delta', index, delta: { type: 'citations_delta', citation } })),
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index },
    ];
    const gold = cite('https://gold.example/price', 'Gold');
    const silver = cite('https://www.silver.example/today', 'Silver');
    const events = [
      ...antWeb.slice(0, 9),
      ...block(3, 'Gold is $2,400 ', [gold]),
      ...block(4, 'and silver is '),
      ...block(5, '$30', [silver, cite('https://me.example/about', 'Me')]),
      ...block(6, '. Both rose '),
      ...block(7, 'this week', [silver, gold, gold]),
      ...block(8, '.'),
      ...antWeb.slice(-2),
    ];
    replies = [sseResponse(events)];
    const out = await onAnthropic(() => collect(G.llmStream('About the user: https://me.example/about', 'gold and silver now?', 'anthropic/claude-sonnet-4.5', { web: true })));
    expect(out.text).toBe('INTENT: general\nGold is $2,400[1] and silver is $30[2]. Both rose this week[2][1].');
    const sources = out.sentinels.find((x) => x.__annotations).__annotations;
    expect(sources.map((x) => [x.n, x.url, x.span])).toEqual([[1, 'https://gold.example/price', null], [2, 'https://www.silver.example/today', null]]);
    const html = renderMarkdown(out.text.split('\n').slice(1).join('\n'));
    const marks = [...html.matchAll(/<sup class="qm-cite" data-n="(\d+)">\1<\/sup>/g)].map((m) => Number(m[1]));
    expect(marks).toEqual([1, 2, 2, 1]);
    expect(marks.every((n) => sources.some((x) => x.n === n))).toBe(true);
    expect(html).toContain('this week<sup class="qm-cite" data-n="2">2</sup><sup class="qm-cite" data-n="1">1</sup>.');
    expect(html).toContain('$2,400<sup class="qm-cite" data-n="1">1</sup> and silver');
  });

  it('an answer from Anthropic\'s search with no citations still brings back the pages it searched as sources', async () => {
    const noCites = antWeb.filter((e) => !(e.delta && e.delta.type === 'citations_delta'));
    replies = [sseResponse(noCites)];
    const out = await onAnthropic(() => collect(G.llmStream('sys', 'latest AI news?', 'anthropic/claude-sonnet-5.5', { web: true })));
    expect(out.text).toBe('INTENT: general\nGold is $2,400.');
    const sources = out.sentinels.find((s) => s.__annotations).__annotations;
    expect(sources.map((s) => [s.url, s.title])).toEqual([['https://gold.example/price', 'Gold']]);
  });

  it('a search that failed brings back no sources', async () => {
    const failed = antWeb
      .filter((e) => !(e.delta && e.delta.type === 'citations_delta'))
      .map((e) => (e.content_block && e.content_block.type === 'web_search_tool_result'
        ? { ...e, content_block: { ...e.content_block, content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } } }
        : e));
    replies = [sseResponse(failed)];
    const out = await onAnthropic(() => collect(G.llmStream('sys', 'latest AI news?', 'anthropic/claude-sonnet-5.5', { web: true })));
    expect(out.sentinels.find((s) => s.__annotations)).toBeUndefined();
  });

  it('a refusal about the key is its code, recorded on the key; a missing model does not switch models', async () => {
    for (const [status, type, code] of [[401, 'authentication_error', 'byok_invalid_key'], [402, 'billing_error', 'byok_no_credit'], [404, 'not_found_error', 'byok_model_unavailable']]) {
      calls = [];
      replies = [antError(status, type)];
      await expect(onAnthropic(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-sonnet-4-6')))).rejects.toMatchObject({ code, byok: true, provider: 'anthropic' });
      expect(calls).toHaveLength(1);
    }
    expect(statusWrites).toEqual([['u1', 'anthropic', 'invalid'], ['u1', 'anthropic', 'no_credit']]);
  });

  it('an overload is retried on the same model, then fails: no other model, no other key', async () => {
    replies = [antError(529, 'overloaded_error')];
    const err = await onAnthropic(() => LLM.backgroundCompletion('sys', 'hi')).catch((e) => e);
    expect(err).toMatchObject({ status: 529 });
    expect(err.byok).toBeUndefined();
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(calls.map((c) => c.body.model)).size).toBe(1);
    expect(calls.every((c) => c.url.startsWith('https://api.anthropic.com/'))).toBe(true);
  });

  it('a whole answer (background work) comes back as text, with usage reported', async () => {
    replies = [sseResponse(antText(['Title of', ' the chat']))];
    let usage = null;
    const text = await onAnthropic(() => G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash-lite', 40, { onUsage: (u) => { usage = u; } }));
    expect(text).toBe('Title of the chat');
    expect(usage).toMatchObject({ completion_tokens: 5 });
    expect(calls[0].body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 40 });
    expect(calls[0].body).not.toHaveProperty('stop_sequences');
  });

  it('a conversation caches its prefix; a one-off message does not', async () => {
    replies = [sseResponse(antText(['a']))];
    await onAnthropic(() => collect(G.llmStreamWithHistory('s', [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }], 'anthropic/claude-sonnet-4-6')));
    const last = calls[0].body.messages.at(-1).content.at(-1);
    expect(last.cache_control).toEqual({ type: 'ephemeral' });
    calls = [];
    await onAnthropic(() => collect(G.llmStream('s', 'one-off', 'anthropic/claude-sonnet-4-6')));
    expect(JSON.stringify(calls[0].body.messages)).not.toContain('cache_control');
  });

  it('an answer nobody is reading any more is stopped at the provider', async () => {
    replies = [sseResponse(antText(['first', ' second', ' third']))];
    await onAnthropic(async () => {
      for await (const p of G.llmStream('s', 'hi', 'google/gemini-2.5-flash')) { if (typeof p === 'string') break; }
    });
    expect(calls[0].signal.aborted).toBe(true);
  });

  it('the Google tool loop runs its rounds on Anthropic, in the chat format the loop reads', async () => {
    replies = [jsonResponse(200, {
      id: 'msg_3', type: 'message', role: 'assistant', model: 'claude-x', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'listCalendarEvents', input: { timeMin: 'a', timeMax: 'b' } }],
      usage: { input_tokens: 30, output_tokens: 9 },
    })];
    const tools = [{ type: 'function', function: { name: 'listCalendarEvents', description: 'd', parameters: { type: 'object', properties: {} } } }];
    const data = await onAnthropic(() => TL._internal._toolCompletion('google/gemini-2.5-flash', [
      { role: 'system', content: 'Gather.' }, { role: 'user', content: 'Friday?' },
    ], 3000, tools, { max_tokens: 4096, reasoning: { effort: 'low' } }));
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 4096, tools: [{ name: 'listCalendarEvents', description: 'd', input_schema: { type: 'object', properties: {} } }] });
    expect(calls[0].body).not.toHaveProperty('reasoning');
    expect(data.choices[0].message.tool_calls).toEqual([{ id: 'toolu_1', type: 'function', function: { name: 'listCalendarEvents', arguments: '{"timeMin":"a","timeMax":"b"}' } }]);
    expect(data.choices[0].finish_reason).toBe('tool_calls');
  });
});

describe('OpenAI', () => {
  it('streams through Chat Completions: the quick tier thinks little, nothing is stored, usage is reported', async () => {
    replies = [oaiChat(['Hi', ' there'])];
    const out = await onOpenAI(() => collect(G.llmStream('Be brief.', 'hi', 'google/gemini-2.5-flash')));
    expect(out.text).toBe('Hi there');
    expect(out.sentinels).toEqual([{ __usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } }, __usageModel: 'openai/gpt-6-luna' }]);
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0].body).toMatchObject({ model: 'gpt-6-luna', stream: true, store: false, reasoning_effort: 'low', stream_options: { include_usage: true } });
    expect(calls[0].body.messages[0]).toEqual({ role: 'developer', content: 'Be brief.' });
    expect(calls[0].body).not.toHaveProperty('stop');
    expect(calls[0].body).not.toHaveProperty('provider');
  });

  it('web questions use the Responses API and OpenAI\'s own web search; citations come back as sources', async () => {
    replies = [oaiWeb];
    const out = await onOpenAI(() => collect(G.llmStream('sys', 'gold price now?', 'perplexity/sonar', { web: true })));
    expect(out.text).toBe('Gold is $2,400.');
    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    expect(calls[0].body).toMatchObject({ model: 'gpt-6-luna', store: false, stream: true, tools: [{ type: 'web_search' }], instructions: 'sys' });
    const sources = out.sentinels.find((s) => s.__annotations).__annotations;
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ url: 'https://gold.example/price', span: { start: 0, end: 15 } });
    expect(out.sentinels.find((s) => s.__usage).__usage).toEqual({ prompt_tokens: 300, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } });
  });

  it('refusals about the key are codes; an empty account is not retried, a rate limit is', async () => {
    const cases = [
      [oaiError(401, 'invalid_api_key'), 'byok_invalid_key', 1],
      [oaiError(429, 'insufficient_quota'), 'byok_no_credit', 1],
      [oaiError(429, 'rate_limit_exceeded'), 'byok_rate_limited', 2],
      [oaiError(404, 'model_not_found'), 'byok_model_unavailable', 1],
      [jsonResponse(400, { error: { message: 'Your organization must be verified to stream this model.', code: 'unsupported_value' } }), 'byok_model_unavailable', 1],
    ];
    for (const [reply, code, n] of cases) {
      calls = [];
      replies = [reply];
      await expect(onOpenAI(() => collect(G.llmStream('s', 'hi', 'openai/gpt-6.1-terra')))).rejects.toMatchObject({ code, provider: 'openai' });
      expect(calls).toHaveLength(n);
    }
    expect(statusWrites).toEqual([['u1', 'openai', 'invalid'], ['u1', 'openai', 'no_credit']]);
  });

  it('an answer that fails mid-stream is an error, not a half answer passed off as whole', async () => {
    replies = [sseResponse([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Gold is' },
      { type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } },
    ])];
    await expect(onOpenAI(() => collect(G.llmStream('s', 'gold?', 'perplexity/sonar', { web: true })))).rejects.toMatchObject({ status: 502 });
    replies = [sseResponse([{ type: 'chunk', choices: [{ index: 0, delta: { content: 'Half' } }] }, { type: 'chunk', error: { message: 'boom', type: 'server_error' } }])];
    await expect(onOpenAI(() => collect(G.llmStream('s', 'hi', 'google/gemini-2.5-flash')))).rejects.toMatchObject({ status: 502 });
    replies = [sseResponse([{ type: 'chunk', error: { message: 'quota', code: 'insufficient_quota' } }])];
    await expect(onOpenAI(() => collect(G.llmStream('s', 'hi', 'google/gemini-2.5-flash')))).rejects.toMatchObject({ code: 'byok_no_credit' });
  });

  it('a whole answer can be stopped by its caller on Anthropic and OpenAI (#213)', async () => {
    const stopped = new AbortController();
    stopped.abort();
    replies = [sseResponse(antText(['late']))];
    await expect(onAnthropic(() => G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash-lite', 40, { signal: stopped.signal }))).rejects.toThrow();
    expect(calls.every((c) => !c.signal || c.signal.aborted)).toBe(true);
    calls = [];
    const live = new AbortController();
    replies = [jsonResponse(200, { choices: [{ message: { content: 'ok' } }] })];
    expect(await onOpenAI(() => G.llmCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50, { signal: live.signal }))).toBe('ok');
    expect(calls[0].signal).toBe(live.signal);
  });

  it('background work and the tool loop run on OpenAI too', async () => {
    replies = [jsonResponse(200, { choices: [{ message: { content: 'A title' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })];
    expect(await onOpenAI(() => LLM.backgroundCompletion('sys', 'hi', { tier: 'lite' }))).toBe('A title');
    expect(calls[0].body).toMatchObject({ model: 'gpt-6-luna', store: false });
    expect(calls[0].body).not.toHaveProperty('stream');

    calls = [];
    replies = [jsonResponse(200, { model: 'gpt-6-luna-2026-09-22', choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'searchNotes', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })];
    const data = await onOpenAI(() => TL._internal._toolCompletion('google/gemini-2.5-flash', [{ role: 'user', content: 'notes?' }], 3000, [{ type: 'function', function: { name: 'searchNotes', parameters: { type: 'object', properties: {} } } }]));
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0].body).toMatchObject({ tool_choice: 'auto', store: false });
    expect(data.model).toBe('openai/gpt-6-luna');
    expect(data.choices[0].message.tool_calls[0].function.name).toBe('searchNotes');
  });

  it('an answer nobody is reading any more is stopped', async () => {
    replies = [oaiChat(['a', 'b', 'c'])];
    await onOpenAI(async () => {
      for await (const p of G.llmStream('s', 'hi', 'google/gemini-2.5-flash')) { if (typeof p === 'string') break; }
    });
    expect(calls[0].signal.aborted).toBe(true);
  });
});

describe('what the app is told', () => {
  it('names and prices the model that actually answers', async () => {
    replies = [sseResponse(antText(['ok']))];
    const first = await onAnthropic(async () => {
      for await (const p of AI.fastChatCompletionStream('sys', 'hi', { preferredModel: 'gemini-flash' })) return p;
      return null;
    });
    expect(first).toEqual({ __modelUsed: 'Claude Haiku', __modelId: 'anthropic/claude-haiku-5.5', __clamped: false });

    replies = [oaiChat(['ok'])];
    const own = await onOpenAI(async () => {
      for await (const p of AI.fastChatCompletionStream('sys', 'hi', { preferredModel: 'gpt-4o' })) return p;
      return null;
    });
    expect(own).toMatchObject({ __modelUsed: 'GPT-4o', __modelId: 'openai/gpt-4o' });
  });
});
