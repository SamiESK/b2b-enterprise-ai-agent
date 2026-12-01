import { describe, it, expect } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// conversationParser.js is a CommonJS module in the desktop/ directory
const parserPath = path.resolve(__dirname, '../../desktop/conversationParser.js');
const {
  parseChatGPT,
  parseClaude,
  parseGemini,
  parseCustom,
} = await import(parserPath);

// ── ChatGPT ─────────────────────────────────────────────────────────────────

describe('parseChatGPT', () => {
  it('parses a minimal ChatGPT export', () => {
    const raw = [
      {
        id: 'convo-1',
        title: 'Test Conversation',
        create_time: 1700000000,
        update_time: 1700000100,
        mapping: {
          'msg-1': {
            id: 'msg-1',
            message: {
              id: 'msg-1',
              author: { role: 'user' },
              content: { content_type: 'text', parts: ['Hello there'] },
              create_time: 1700000010,
            },
            parent: null,
            children: ['msg-2'],
          },
          'msg-2': {
            id: 'msg-2',
            message: {
              id: 'msg-2',
              author: { role: 'assistant' },
              content: { content_type: 'text', parts: ['Hi! How can I help?'] },
              create_time: 1700000020,
            },
            parent: 'msg-1',
            children: [],
          },
        },
      },
    ];

    const result = parseChatGPT(raw);
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('Test Conversation');
    expect(result[0].source).toBe('chatgpt');
    expect(result[0].messages.length).toBeGreaterThanOrEqual(2);
    expect(result[0].messages[0].role).toBe('user');
    expect(result[0].messages[0].content).toBe('Hello there');
  });

  it('returns empty array for empty input', () => {
    expect(parseChatGPT([])).toEqual([]);
    expect(parseChatGPT(null)).toEqual([]);
  });

  it('returns empty array for invalid input', () => {
    expect(parseChatGPT('not an array')).toEqual([]);
    expect(parseChatGPT({})).toEqual([]);
  });

  it('skips conversations with no messages', () => {
    const raw = [{ id: 'empty', title: 'Empty', create_time: 1700000000, mapping: {} }];
    const result = parseChatGPT(raw);
    expect(result).toHaveLength(0);
  });

  it('generates stable IDs', () => {
    const raw = [
      {
        id: 'convo-stable',
        title: 'Stable',
        create_time: 1700000000,
        mapping: {
          'msg-1': {
            message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] }, create_time: 1700000001 },
            parent: null, children: [],
          },
        },
      },
    ];
    const r1 = parseChatGPT(raw);
    const r2 = parseChatGPT(raw);
    expect(r1[0]?.id).toBe(r2[0]?.id);
  });
});

// ── Claude ───────────────────────────────────────────────────────────────────

describe('parseClaude', () => {
  it('parses a minimal Claude export', () => {
    const raw = [
      {
        uuid: 'claude-uuid-1',
        name: 'Claude Chat',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:05:00Z',
        chat_messages: [
          { uuid: 'm1', sender: 'human', text: 'What is 2+2?', created_at: '2024-01-01T00:01:00Z' },
          { uuid: 'm2', sender: 'assistant', text: '4.', created_at: '2024-01-01T00:02:00Z' },
        ],
      },
    ];

    const result = parseClaude(raw);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('claude');
    expect(result[0].title).toBe('Claude Chat');
    expect(result[0].messages[0].role).toBe('user');
    expect(result[0].messages[0].content).toBe('What is 2+2?');
    expect(result[0].messages[1].role).toBe('assistant');
  });

  it('returns empty array for empty input', () => {
    expect(parseClaude([])).toEqual([]);
    expect(parseClaude(null)).toEqual([]);
  });

  it('filters out empty messages', () => {
    const raw = [
      {
        uuid: 'c2',
        name: 'Test',
        created_at: '2024-01-01T00:00:00Z',
        chat_messages: [
          { uuid: 'm1', sender: 'human', text: '', created_at: '2024-01-01T00:01:00Z' },
          { uuid: 'm2', sender: 'assistant', text: 'Only me', created_at: '2024-01-01T00:02:00Z' },
        ],
      },
    ];
    const result = parseClaude(raw);
    // Should skip conversations with no valid messages OR include only non-empty
    // Either way, the empty message should not be in the output
    if (result.length > 0) {
      expect(result[0].messages.every(m => m.content.trim() !== '')).toBe(true);
    }
  });
});

// ── Malformed input ──────────────────────────────────────────────────────────

describe('parser robustness', () => {
  it('parseChatGPT handles mapping with null messages gracefully', () => {
    const raw = [
      {
        id: 'convo',
        title: 'Test',
        create_time: 1700000000,
        mapping: {
          'msg-null': { message: null, parent: null, children: [] },
        },
      },
    ];
    expect(() => parseChatGPT(raw)).not.toThrow();
  });

  it('parseClaude handles missing chat_messages gracefully', () => {
    const raw = [{ uuid: 'x', name: 'X', created_at: '2024-01-01T00:00:00Z' }];
    expect(() => parseClaude(raw)).not.toThrow();
  });

  it('parseCustom handles an array of message objects', () => {
    const raw = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
    ];
    const result = parseCustom(raw);
    // parseCustom wraps in a single conversation
    expect(Array.isArray(result)).toBe(true);
  });
});
