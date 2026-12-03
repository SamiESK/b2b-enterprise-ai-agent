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
const OPUS = 'anthropic/claude-opus-5.5';
const tools = [{ type: 'function', function: { name: 'listCalendarEvents', description: 'd', parameters: { type: 'object', properties: {} } } }];
const toolReply = (stop, content) => jsonResponse(200, { id: 'msg_3', type: 'message', role: 'assistant', model: 'claude-x', stop_reason: stop, stop_sequence: null, content, usage: { input_tokens: 30, output_tokens: 9 } });

describe('thinking level on Claude 5.5', () => {
  it('a chat answer on Sonnet or Opus 5.5 thinks at medium and streams a thinking summary; background work thinks at low', async () => {
    for (const id of [SONNET, OPUS]) {
      calls = [];
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('s', 'hi', id)));
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => G.llmCompletion('s', 'hi', id, 40));
      replies = [toolReply('end_turn', [{ type: 'text', text: 'ok' }])];
      await onAnthropic(() => TL._internal._toolCompletion(id, [{ role: 'user', content: 'Friday?' }], 3000, tools, {}));
      expect(calls[0].body, id).toMatchObject({ output_config: { effort: 'medium' }, thinking: { type: 'adaptive', display: 'summarized' } });
      for (const c of calls.slice(1)) {
        expect(c.body.output_config, id).toEqual({ effort: 'low' });
        expect(c.body, id).not.toHaveProperty('thinking');
      }
    }
  });

  it('Sonnet 4.6 runs on its successor on an Anthropic key, so it thinks like Sonnet 5.5', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('s', 'hi', 'anthropic/claude-sonnet-4.6')));
    expect(calls[0].body).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'medium' }, thinking: { type: 'adaptive', display: 'summarized' } });
  });

  it('Haiku 5.5 keeps thinking off and is sent no level; an older Claude (Sonnet 4.5) is sent neither', async () => {
    for (const [id, thinking] of [['anthropic/claude-haiku-5.5', { type: 'disabled' }], ['anthropic/claude-sonnet-4.5', undefined]]) {
      calls = [];
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('s', 'hi', id)));
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => G.llmCompletion('s', 'hi', id, 40));
      replies = [toolReply('end_turn', [{ type: 'text', text: 'ok' }])];
      await onAnthropic(() => TL._internal._toolCompletion(id, [{ role: 'user', content: 'Friday?' }], 3000, tools, {}));
      expect(new Set(calls.map((c) => c.body.model)), id).toEqual(new Set([id.replace('anthropic/', '').replace(/\./g, '-')]));
      for (const c of calls) {
        expect(c.body, id).not.toHaveProperty('output_config');
        expect(c.body.thinking, id).toEqual(thinking);
      }
      expect(calls[1].body.max_tokens, id).toBe(40);
      expect(calls[2].body.max_tokens, id).toBe(1024);
    }
  });

  it('the level is set per model and kind of call by the environment; an unknown value keeps the default', async () => {
    process.env.ANTHROPIC_SONNET_CHAT_EFFORT = 'High';
    process.env.ANTHROPIC_OPUS_BACKGROUND_EFFORT = 'fast';
    try {
      load();
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET)));
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => G.llmCompletion('s', 'hi', OPUS, 40));
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('s', 'hi', OPUS)));
      expect(calls.map((c) => c.body.output_config.effort)).toEqual(['high', 'low', 'medium']);
    } finally {
      delete process.env.ANTHROPIC_SONNET_CHAT_EFFORT;
      delete process.env.ANTHROPIC_OPUS_BACKGROUND_EFFORT;
      load();
    }
  });
});

describe('room for thinking plus the answer', () => {
  it('background work on a thinking model gets the asked room plus room to think; tool rounds get a modest allowance', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => G.llmCompletion('s', 'hi', SONNET, 40));
    await onAnthropic(() => G.llmCompletion('s', 'hi', SONNET));
    replies = [toolReply('end_turn', [{ type: 'text', text: 'ok' }])];
    await onAnthropic(() => TL._internal._toolCompletion(SONNET, [{ role: 'user', content: 'Friday?' }], 3000, tools, { max_tokens: 4096 }));
    await onAnthropic(() => TL._internal._toolCompletion(SONNET, [{ role: 'user', content: 'Friday?' }], 3000, tools, {}));
    expect(calls.map((c) => c.body.max_tokens)).toEqual([40 + 16384, 8192 + 16384, 4096 + 8192, 1024 + 8192]);
  });

  it('a chat answer keeps the model\'s full room', async () => {
    replies = [sseResponse(antText(['ok']))];
    await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET)));
    expect(calls[0].body.max_tokens).toBe(128000);
  });
});

describe('the stall timer during a long think', () => {
  it('thinking events keep the answer alive past the stall time, and thinking text never reaches the user', async () => {
    replies = [slowResponse([
      [0, start()],
      [0, { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
      ...Array.from({ length: 10 }, () => [100, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'secret plan ' } }]),
      [0, { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
      [0, { type: 'content_block_stop', index: 0 }],
      ...textBlock(1, 'Answer').map((e) => [0, e]),
      ...end('end_turn').map((e) => [0, e]),
    ])];
    const out = await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET)));
    expect(out.text).toBe('Answer');
    expect(JSON.stringify(out.sentinels)).not.toContain('secret');
  });

  it('a stream with no events for longer than the stall time is still stopped', async () => {
    replies = [slowResponse([[0, start()], [1000, textBlock(0, 'late')[0]]])];
    await expect(onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET)))).rejects.toMatchObject({ qmStalled: true });
  });
});

describe('a paused web search is resumed', () => {
  it('the turn is re-sent with the assistant content and no new user message; text, sources and usage carry across', async () => {
    replies = [
      sseResponse([start({ input_tokens: 40, output_tokens: 1 }), ...search(0, 'gold', 'https://gold.example/'), ...textBlock(2, 'Gold is $2,400. ', cite('https://gold.example/', 'Gold')), ...end('pause_turn', 20)]),
      sseResponse([start({ input_tokens: 60, output_tokens: 1 }), ...textBlock(0, 'Silver is $30.', cite('https://silver.example/', 'Silver')), ...end('end_turn', 8)]),
    ];
    const out = await onAnthropic(() => collect(G.llmStream('s', 'gold and silver?', SONNET, { web: true })));
    expect(out.text).toBe('Gold is $2,400. Silver is $30.');
    expect(calls).toHaveLength(2);
    expect(calls[0].body.tools).toEqual([{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }]);
    const [a, b] = calls.map((c) => c.body);
    expect(b.messages).toHaveLength(a.messages.length + 1);
    expect(b.messages.slice(0, -1)).toEqual(a.messages);
    const last = b.messages.at(-1);
    expect(last.role).toBe('assistant');
    expect(last.content.map((x) => x.type)).toEqual(['server_tool_use', 'web_search_tool_result', 'text']);
    expect(b.tools).toEqual(a.tools);
    const sources = out.sentinels.find((s) => s.__annotations).__annotations;
    expect(sources.map((s) => [s.url, s.span])).toEqual([['https://gold.example/', { start: 0, end: 16 }], ['https://silver.example/', { start: 16, end: 30 }]]);
    expect(out.sentinels.find((s) => s.__usage).__usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 28 });
  });

  it('resuming stops after three continuations', async () => {
    replies = [sseResponse(antText(['more. '], 'pause_turn'))];
    const out = await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET, { web: true })));
    expect(calls).toHaveLength(4);
    expect(out.text).toBe('more. '.repeat(4));
    expect(calls[3].body.messages.filter((m) => m.role === 'assistant')).toHaveLength(3);
  });

  it('background work resumes too, and returns the whole text with summed usage', async () => {
    replies = [sseResponse(antText(['Part one. '], 'pause_turn')), sseResponse(antText(['part two.']))];
    let usage = null;
    const text = await onAnthropic(() => G.llmCompletion('s', 'hi', SONNET, 40, { onUsage: (u) => { usage = u; } }));
    expect(text).toBe('Part one. part two.');
    expect(calls).toHaveLength(2);
    expect(calls[1].body.messages.at(-1)).toMatchObject({ role: 'assistant' });
    expect(usage).toMatchObject({ prompt_tokens: 80, completion_tokens: 10 });
  });
});

describe('web search tool version', () => {
  it('Sonnet and Opus 5.5 use the filtering version; Haiku keeps the basic one', async () => {
    for (const [id, type] of [[SONNET, 'web_search_20260209'], [OPUS, 'web_search_20260209'], ['anthropic/claude-haiku-5.5', 'web_search_20250305']]) {
      calls = [];
      replies = [sseResponse(antText(['ok']))];
      await onAnthropic(() => collect(G.llmStream('s', 'hi', id, { web: true })));
      expect(calls[0].body.tools, id).toEqual([{ type, name: 'web_search', max_uses: 3 }]);
    }
  });
});

describe('a refused request', () => {
  it('a chat answer ends with a plain sentence that the request was declined', async () => {
    replies = [sseResponse(antText(['I can'], 'refusal'))];
    const out = await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET)));
    expect(out.text).toBe(`I can\n\n${P.REFUSAL_TEXT}`);
    replies = [sseResponse(antText([], 'refusal'))];
    const empty = await onAnthropic(() => collect(G.llmStream('s', 'hi', SONNET)));
    expect(empty.text).toBe(P.REFUSAL_TEXT);
  });

  it('background work fails with that sentence instead of keeping partial text', async () => {
    replies = [sseResponse(antText(['Partial'], 'refusal'))];
    await expect(onAnthropic(() => G.llmCompletion('s', 'hi', SONNET, 40))).rejects.toMatchObject({ refusal: true, message: P.REFUSAL_TEXT });
  });

  it('a tool round with no reply text carries the sentence', async () => {
    replies = [toolReply('refusal', [])];
    const data = await onAnthropic(() => TL._internal._toolCompletion(SONNET, [{ role: 'user', content: 'Friday?' }], 3000, tools, {}));
    expect(data.choices[0].message.content).toBe(P.REFUSAL_TEXT);
    expect(data.choices[0].finish_reason).toBe('content_filter');
  });
});
