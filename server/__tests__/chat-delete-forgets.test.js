import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

describe('the per-chat fence', () => {
  const memory = require('../memory');
  const { _recordWipeFence, _wipedSince } = memory._test;

  it('a deleted chat refuses saves that began before it was deleted', async () => {
    const user = `u-${Date.now()}-a`;
    const began = Date.now() - 1000;
    _recordWipeFence(user, 'conv:chat-1');
    expect(await _wipedSince(user, began, 'chat-1')).toBe(true);
    expect(await _wipedSince(user, Date.now() + 1000, 'chat-1')).toBe(false);
  });

  it('another chat, a meeting or an import is untouched', async () => {
    const user = `u-${Date.now()}-b`;
    const began = Date.now() - 1000;
    _recordWipeFence(user, 'conv:chat-1');
    expect(await _wipedSince(user, began, 'chat-2')).toBe(false);
    expect(await _wipedSince(user, began)).toBe(false);
  });

  it('deleting every chat fences every chat, and only chats', async () => {
    const user = `u-${Date.now()}-c`;
    const began = Date.now() - 1000;
    _recordWipeFence(user, 'chats');
    expect(await _wipedSince(user, began, 'any-chat')).toBe(true);
    expect(await _wipedSince(user, began)).toBe(false);
  });

  it('clearing the whole memory still fences everything', async () => {
    const user = `u-${Date.now()}-d`;
    const began = Date.now() - 1000;
    _recordWipeFence(user);
    expect(await _wipedSince(user, began)).toBe(true);
    expect(await _wipedSince(user, began, 'a-chat')).toBe(true);
  });

  it('is exported for the delete route, both ways', () => {
    expect(typeof memory.forgetConversation).toBe('function');
    expect(typeof memory.forgetAllConversations).toBe('function');
  });
});
