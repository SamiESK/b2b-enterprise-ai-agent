import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../llmProviders/anthropicFormat');


const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const CACHE = { type: 'ephemeral' };

describe('system prompt', () => {
  it('a string becomes one cached block; [stable, ...variable] caches only the stable part', () => {
    expect(F.systemBlocks('You help.')).toEqual([{ type: 'text', text: 'You help.', cache_control: CACHE }]);
    expect(F.systemBlocks(['Stable.', ' Today is Tuesday.'])).toEqual([
      { type: 'text', text: 'Stable.', cache_control: CACHE },
      { type: 'text', text: ' Today is Tuesday.' },
    ]);
    expect(F.systemBlocks('')).toBeUndefined();
  });
});

describe('content', () => {
  it('text and images, in the two image shapes the API takes', () => {
    expect(F.contentBlocks([
      { type: 'text', text: 'Look:' },
      { type: 'image_url', image_url: { url: PNG, detail: 'low' } },
      { type: 'image_url', image_url: { url: 'data:image/jpg;base64,/9j/' } },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    ])).toEqual([
      { type: 'text', text: 'Look:' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' } },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
    ]);
  });

  it('drops what the API refuses: empty text, unsupported images, plain-http URLs, unknown parts', () => {
    expect(F.contentBlocks([
      { type: 'text', text: '' },
      { type: 'image_url', image_url: { url: 'data:image/tiff;base64,AAAA' } },
      { type: 'image_url', image_url: { url: 'http://example.com/a.png' } },
      { type: 'input_audio', input_audio: {} },
      'plain string part',
    ])).toEqual([{ type: 'text', text: 'plain string part' }]);
  });

  it('keeps an Anthropic-style image block from history, rebuilt to its known fields', () => {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'UklG', extra: 1 }, junk: true };
    expect(F.contentBlocks([img])).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'UklG' } }]);
  });
});

describe('toAnthropic', () => {
  it('a conversation, with the cache breakpoint where the caller puts it', () => {
    const out = F.toAnthropic({
      system: 'Sys',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: [{ type: 'text', text: 'And now?' }, { type: 'image_url', image_url: { url: PNG } }] },
      ],
      cacheAt: 2,
    });
    expect(out.system).toEqual([{ type: 'text', text: 'Sys', cache_control: CACHE }]);
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] },
      { role: 'user', content: [{ type: 'text', text: 'And now?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' }, cache_control: CACHE }] },
    ]);
  });

  it('a one-off message is not written to the cache', () => {
    const out = F.toAnthropic({ system: 'Sys', messages: [{ role: 'user', content: 'Once' }] });
    expect(JSON.stringify(out.messages)).not.toContain('cache_control');
  });

  it('a history that opens with the assistant gets a user turn first; empty messages go', () => {
    const out = F.toAnthropic({ messages: [
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: '' },
      { role: 'user', content: 'Question' },
    ] });
    expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(out.messages[2].content).toEqual([{ type: 'text', text: 'Question' }]);
  });

  it('the tool loops: system messages join the system prompt, tool calls and results translate', () => {
    const out = F.toAnthropic({ messages: [
      { role: 'system', content: 'Gather data. Reply DONE.' },
      { role: 'user', content: 'What is on Friday?' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'toolu_1', type: 'function', function: { name: 'listCalendarEvents', arguments: '{"timeMin":"a","timeMax":"b"}' } },
        { id: 'toolu_2', type: 'function', function: { name: 'searchNotes', arguments: 'not json' } },
      ] },
      { role: 'tool', tool_call_id: 'toolu_1', content: '[{"title":"Standup"}]' },
      { role: 'tool', tool_call_id: 'toolu_2', content: '' },
    ] });
    expect(out.system).toEqual([{ type: 'text', text: 'Gather data. Reply DONE.', cache_control: CACHE }]);
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'What is on Friday?' }] },
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'toolu_1', name: 'listCalendarEvents', input: { timeMin: 'a', timeMax: 'b' } },
        { type: 'tool_use', id: 'toolu_2', name: 'searchNotes', input: {} },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: '[{"title":"Standup"}]' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: '(empty)' },
      ] },
    ]);
  });

  it('function tools become Messages API tools', () => {
    expect(F.toAnthropicTools([
      { type: 'function', function: { name: 'readNote', description: 'Read one note.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
      { type: 'web', nope: true },
    ])).toEqual([{ name: 'readNote', description: 'Read one note.', input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }]);
  });
});

describe('answers back in QuickMind\'s shapes', () => {
  it('usage: prompt tokens include cache reads and writes; cached_tokens is the reads', () => {
    expect(F.normalizeUsage({ input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }))
      .toEqual({ prompt_tokens: 1050, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 900 } });
    expect(F.normalizeUsage(null)).toBeNull();
  });

  it('a tool round comes back as an OpenAI chat completion the loops can read', () => {
    const msg = {
      stop_reason: 'tool_use',
      content: [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 'toolu_9', name: 'searchMeetings', input: { query: 'roadmap' } },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    expect(F.toOpenAiCompletion(msg, 'anthropic/claude-haiku-4-5')).toEqual({
      model: 'anthropic/claude-haiku-4-5',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'toolu_9', type: 'function', function: { name: 'searchMeetings', arguments: '{"query":"roadmap"}' } }] },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
    });
    const done = F.toOpenAiCompletion({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'DONE' }] }, 'm');
    expect(done.choices[0].message).toEqual({ role: 'assistant', content: 'DONE' });
    expect(done.choices[0].finish_reason).toBe('stop');
  });

  it('web citations become url_citation annotations spanning their block', () => {
    expect(F.citationAnnotations([
      { type: 'web_search_result_location', url: 'https://a.example/x', title: 'A', cited_text: '...', encrypted_index: 'e' },
      { type: 'char_location', document_index: 0 },
      { type: 'web_search_result_location', url: 'https://b.example', title: null },
    ], 10, 42)).toEqual([
      { type: 'url_citation', url_citation: { url: 'https://a.example/x', title: 'A', start_index: 10, end_index: 42 } },
      { type: 'url_citation', url_citation: { url: 'https://b.example', title: 'https://b.example', start_index: 10, end_index: 42 } },
    ]);
  });

  it('the web search tool is the basic version, capped', () => {
    expect(F.WEB_SEARCH_TOOL).toEqual({ type: 'web_search_20250305', name: 'web_search', max_uses: 3 });
  });

  it('models that support it get the web search version that filters results; Haiku and older models keep the basic one', () => {
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-opus-4-8', 'claude-opus-4-6', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5-2', 'claude-sonnet-4-6-20260101']) {
      expect(F.webSearchTool(id), id).toEqual({ type: 'web_search_20260209', name: 'web_search', max_uses: 3 });
    }
    for (const id of ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-opus-4-5', 'claude-sonnet-4-5', 'claude-sonnet-5-1', '', undefined]) {
      expect(F.webSearchTool(id), String(id)).toEqual(F.WEB_SEARCH_TOOL);
    }
  });

  it('usage adds up across the turns of a resumed answer', () => {
    expect(F.addUsage(null, null)).toBeNull();
    const one = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
    expect(F.addUsage(null, one)).toEqual(one);
    expect(F.addUsage(one, { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 50 })).toEqual({ input_tokens: 30, output_tokens: 12, cache_read_input_tokens: 150, cache_creation_input_tokens: 0 });
    expect(F.addUsage(one, null)).toEqual(one);
  });
});
