import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);


const ANT_KEY = 'sk-ant-api03-' + 'a'.repeat(40);

const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const RELOAD = [
  '../config', '../llmAuth', '../llmModels', '../llmQueue', '../llmClient', '../openrouterClient', '../llmGateway',
  '../llmProviders/anthropic', '../llmProviders/openai', '../usageMeter', '../integrations/toolLoop', '../aiServices',
];
const ENV = {
  OPENROUTER_API_KEY: 'sk-or-v1-platform-' + 'p'.repeat(30), AI_RETRY_MAX: '1', AI_RETRY_BASE_DELAY: '1', ANSWER_MAX_TOKENS: '',
  TIMEOUT_SONNET_STREAM: '400',
  ANTHROPIC_SONNET_CHAT_EFFORT: undefined, ANTHROPIC_OPUS_BACKGROUND_EFFORT: undefined,
};
const saved = {};
const prevEnv = {};
let prevFetch;

let calls = [];
let replies = [];
let A, G, P, TL;

function sse(events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}
const sseResponse = (events) => () => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const jsonResponse = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const slowResponse = (steps) => (init) => {
  const enc = new TextEncoder();
  let stopped = false;
  const body = new ReadableStream({
    async start(c) {
      if (init.signal) init.signal.addEventListener('abort', () => { stopped = true; try { c.error(new DOMException('aborted', 'AbortError')); } catch { } });
      for (const [wait, ev] of steps) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        if (stopped) return;
        try { c.enqueue(enc.encode(sse([ev]))); } catch { return; }
      }
      try { c.close(); } catch { }
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const start = (usage = { input_tokens: 40, output_tokens: 1 }) => ({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, stop_sequence: null, usage } });
const end = (stop, output = 5) => [{ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: output } }, { type: 'message_stop' }];
const textBlock = (index, text, citation) => [
  { type: 'content_block_start', index, content_block: { type: 'text', text: '', ...(citation ? { citations: [] } : {}) } },
  ...(citation ? [{ type: 'content_block_delta', index, delta: { type: 'citations_delta', citation } }] : []),
  ...(text ? [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }] : []),
  { type: 'content_block_stop', index },
];
const antText = (parts, stop = 'end_turn', usage) => [start(usage), ...textBlock(0, parts.join('')), ...end(stop)];
const cite = (url, title) => ({ type: 'web_search_result_location', url, title, cited_text: 'x', encrypted_index: 'e' });
const search = (from, query, url) => [
  { type: 'content_block_start', index: from, content_block: { type: 'server_tool_use', id: `srvtoolu_${from}`, name: 'web_search', input: {} } },
  { type: 'content_block_delta', index: from, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query }) } },
  { type: 'content_block_stop', index: from },
  { type: 'content_block_start', index: from + 1, content_block: { type: 'web_search_tool_result', tool_use_id: `srvtoolu_${from}`, content: [{ type: 'web_search_result', url, title: query, encrypted_content: 'x', page_age: null }] } },
  { type: 'content_block_stop', index: from + 1 },
];

function load() {
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  G = require('../llmGateway');
  P = require('../llmProviders/anthropic');
  TL = require('../integrations/toolLoop');
}

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { prevEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
    calls.push({ url: String(url), body });
    const next = replies.length > 1 ? replies.shift() : replies[0];
    return next(init);
  };
  for (const p of [dbPath, keysPath]) saved[p] = require.cache[p];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
  require.cache[keysPath] = { id: keysPath, filename: keysPath, loaded: true, exports: { markStatus: async () => {}, activeKeyForSubject: async () => null } };
  load();
});

afterAll(() => {
  globalThis.fetch = prevFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => { calls = []; replies = []; });

const onAnthropic = (fn) => A.runWithLlmAuth(A.userAuth({ userId: 'u1', provider: 'anthropic', status: 'ok', apiKey: ANT_KEY }), fn);

async function collect(gen) {
  const out = { text: '', sentinels: [] };
  for await (const p of gen) { if (typeof p === 'string') out.text += p; else out.sentinels.push(p); }
  return out;
}

const SONNET = 'anthropic/claude-sonnet-5.5';
const HAIKU = 'anthropic/claude-haiku-5.5';
const SETTINGS = { blocked: ['a-site.com', 'b-site.org'], preferred: ['c-site.com'], location: { country: 'SA', city: 'Riyadh' } };
const AS = () => require('../aiServices');

describe('the web search request sent to Anthropic', () => {
  it('with no settings the tool is exactly as before, on both tool versions and both entry points', async () => {
    for (const [id, type] of [[SONNET, 'web_search_20260209'], [HAIKU, 'web_search_20250305']]) {
      for (const ws of [undefined, null, { blocked: [], preferred: [], location: null }]) {
        calls = [];
        replies = [sseResponse(antText(['ok']))];
        await onAnthropic(() => collect(G.llmStream('s', 'hi', id, { web: true, webSearch: ws })));
        replies = [sseResponse(antText(['ok']))];
        await onAnthropic(() => collect(G.llmStreamWithHistory('s', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }], id, { web: true, webSearch: ws })));
        for (const c of calls) expect(c.body.tools, id).toEqual([{ type, name: 'web_search', max_uses: 3 }]);
      }
    }
  });

  it('carries the blocked list and the location when set, on both tool versions', async () => {
    for (const [id, type] of [[SONNET, 'web_search_20260209'], [HAIKU, 'web_search_20250305']]) {
      calls = [];
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('s', 'hi', id, { web: true, webSearch: SETTINGS })));
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStreamWithHistory('s', [{ role: 'user', content: 'a' }], id, { web: true, webSearch: SETTINGS })));
      for (const c of calls) {
        expect(c.body.tools, id).toEqual([{
          type, name: 'web_search', max_uses: 3,
          blocked_domains: ['a-site.com', 'b-site.org'],
          user_location: { type: 'approximate', country: 'SA', city: 'Riyadh' },
        }]);
        expect(c.body.tools[0]).not.toHaveProperty('allowed_domains');
      }
    }
  });

  it('sends a location alone, or a blocked list alone', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET, { web: true, webSearch: { location: { country: 'FR', city: null } } })));
    expect(calls[0].body.tools[0]).toEqual({ type: 'web_search_20260209', name: 'web_search', max_uses: 3, user_location: { type: 'approximate', country: 'FR' } });
    calls = [];
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET, { web: true, webSearch: { blocked: ['a-site.com'] } })));
    expect(calls[0].body.tools[0]).toEqual({ type: 'web_search_20260209', name: 'web_search', max_uses: 3, blocked_domains: ['a-site.com'] });
  });

  it('settings never add a tool to an answer without web search', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET, { web: false, webSearch: SETTINGS })));
    expect(calls[0].body).not.toHaveProperty('tools');
  });

  it('the chat routing passes the company settings through to the request', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(AS().fastChatCompletionStream('s', 'news today?', { preferredModel: 'auto', command: 'news today?', web: true, webSearch: SETTINGS })));
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(AS().fastChatCompletionStreamWithHistory('s', [{ role: 'user', content: 'news today?' }], { preferredModel: 'auto', command: 'news today?', web: true, webSearch: SETTINGS })));
    const sent = calls.filter((c) => c.url.includes('api.anthropic.com'));
    expect(sent).toHaveLength(2);
    for (const c of sent) expect(c.body.tools[0]).toMatchObject({ blocked_domains: ['a-site.com', 'b-site.org'], user_location: { country: 'SA', city: 'Riyadh' } });
  });
});
