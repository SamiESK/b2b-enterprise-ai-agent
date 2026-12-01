import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../llmProviders/openaiFormat');

// ADR 0022, phase 2 — a user's own OpenAI key. QuickMind's messages are
// already in OpenAI's chat format; these pin what has to change on the way:
// OpenRouter-only fields gone, reasoning models treated as reasoning models,
// nothing stored on OpenAI's side, and web search through the Responses API.

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('reasoning models', () => {
  it('the GPT-5 family and the o-series reason; the chat and 4o models do not', () => {
    // GPT-6 too: sent `stop` and no reasoning_effort, OpenAI refuses the
    // request, and a person's own OpenAI key runs on GPT-6 now (llmModels.js).
    for (const m of ['gpt-5', 'gpt-5-mini', 'gpt-5.5', 'gpt-6.1-terra', 'gpt-6-luna', 'o3', 'o4-mini']) expect(F.isReasoningModel(m), m).toBe(true);
    for (const m of ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-5-chat-latest']) expect(F.isReasoningModel(m), m).toBe(false);
  });
});

describe('chat messages', () => {
  it('system first (a developer message for reasoning models), conversation after, nothing OpenRouter-only', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Read this', cache_control: { type: 'ephemeral' } }, { type: 'image_url', image_url: { url: PNG, detail: 'low' } }] },
      { role: 'assistant', content: 'Done.' },
      { role: 'user', content: '' },
      { role: 'user', content: 'Thanks' },
    ];
    expect(F.chatMessages({ system: ['Stable. ', 'Variable.'], messages, native: 'gpt-4o' })).toEqual([
      { role: 'system', content: 'Stable. Variable.' },
      { role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'image_url', image_url: { url: PNG, detail: 'low' } }] },
      { role: 'assistant', content: 'Done.' },
      { role: 'user', content: 'Thanks' },
    ]);
    expect(F.chatMessages({ system: 'S', messages: [], native: 'gpt-5-mini' })).toEqual([{ role: 'developer', content: 'S' }]);
  });

  it('an Anthropic-style image block from history becomes an image_url', () => {
    const out = F.chatMessages({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' } }] }], native: 'gpt-4o' });
    expect(out[0].content).toEqual([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/' } }]);
  });

  it('the tool loops: calls and results kept, an empty assistant text becomes null', () => {
    const out = F.chatMessages({ native: 'gpt-5-mini', messages: [
      { role: 'system', content: 'Gather.' },
      { role: 'user', content: 'Friday?' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'listCalendarEvents', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '[]' },
    ] });
    expect(out).toEqual([
      { role: 'developer', content: 'Gather.' },
      { role: 'user', content: 'Friday?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'listCalendarEvents', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '[]' },
    ]);
  });
});

describe('chat body', () => {
  it('a reasoning model: max_completion_tokens, effort when asked, no stop, never stored', () => {
    const b = F.chatBody({ native: 'gpt-5-mini', system: 'S', messages: [{ role: 'user', content: 'hi' }], maxTokens: 8192, stream: true, stop: true, effort: 'low' });
    expect(b).toMatchObject({ model: 'gpt-5-mini', max_completion_tokens: 8192, store: false, stream: true, stream_options: { include_usage: true }, reasoning_effort: 'low' });
    expect(b).not.toHaveProperty('stop');
    expect(b).not.toHaveProperty('max_tokens');
    expect(b).not.toHaveProperty('provider');
  });

  it('a reasoning model\'s cap leaves room to think: a small cap is raised, a large one kept', () => {
    expect(F.chatBody({ native: 'gpt-5-mini', messages: [], maxTokens: 1024 }).max_completion_tokens).toBe(F.REASONING_MIN_TOKENS);
    expect(F.chatBody({ native: 'gpt-5', messages: [], maxTokens: 16384 }).max_completion_tokens).toBe(16384);
    expect(F.chatBody({ native: 'gpt-4o', messages: [], maxTokens: 1024 }).max_completion_tokens).toBe(1024);
  });

  it('a non-reasoning model: stop sequences when asked, never an effort', () => {
    const b = F.chatBody({ native: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], maxTokens: 500, stop: true, effort: 'low' });
    expect(b.stop).toEqual(F.STOP_TURN_MARKERS);
    expect(b).not.toHaveProperty('reasoning_effort');
    expect(b).not.toHaveProperty('stream');
  });

  it('tools ride along with tool_choice auto', () => {
    const tools = [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: {} } } }];
    expect(F.chatBody({ native: 'gpt-4o', messages: [], maxTokens: 10, tools })).toMatchObject({ tools, tool_choice: 'auto' });
  });
});

describe('web search: the Responses API', () => {
  it('its own web_search tool, the system prompt as instructions, and store: false (it stores 30 days by default)', () => {
    const b = F.responsesBody({
      native: 'gpt-5-mini', system: ['Stable. ', 'Now.'], maxTokens: 8192, effort: 'low',
      messages: [
        { role: 'user', content: 'Earlier' },
        { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
        { role: 'user', content: [{ type: 'text', text: 'Gold price?' }, { type: 'image_url', image_url: { url: PNG } }] },
      ],
    });
    expect(b).toEqual({
      model: 'gpt-5-mini',
      instructions: 'Stable. Now.',
      input: [
        { role: 'user', content: 'Earlier' },
        { role: 'assistant', content: 'Answer' },
        { role: 'user', content: [{ type: 'input_text', text: 'Gold price?' }, { type: 'input_image', image_url: PNG, detail: 'auto' }] },
      ],
      stream: true,
      store: false,
      max_output_tokens: 8192,
      tools: [{ type: 'web_search' }],
      reasoning: { effort: 'low' },
    });
  });

  it('a citation\'s offsets move from its text part to the whole answer', () => {
    expect(F.responsesCitation({ type: 'url_citation', url: 'https://a.example', title: 'A', start_index: 3, end_index: 9 }, 100))
      .toEqual({ type: 'url_citation', url_citation: { url: 'https://a.example', title: 'A', start_index: 103, end_index: 109 } });
    expect(F.responsesCitation({ type: 'file_citation', file_id: 'f' })).toBeNull();
  });
});

describe('usage, in the shape usageMeter reads', () => {
  it('Chat Completions and the Responses API', () => {
    expect(F.chatUsage({ prompt_tokens: 50, completion_tokens: 7, total_tokens: 57, prompt_tokens_details: { cached_tokens: 32 } }))
      .toEqual({ prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 32 } });
    expect(F.responsesUsage({ input_tokens: 80, output_tokens: 12, input_tokens_details: { cached_tokens: 64 }, output_tokens_details: { reasoning_tokens: 4 } }))
      .toEqual({ prompt_tokens: 80, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 64 } });
  });
});
