import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * DELETING A CHAT FORGETS WHAT IT TAUGHT (ADR 0024). The deletes themselves
 * need a database and are pinned by shape in memory-eviction.test.js; this is
 * the fence, which needs none: an extraction that began before a chat was
 * deleted must not save anything for that chat after it, while every other
 * chat, meeting and import keeps saving.
 */
describe('the per-chat fence', () => {
  const memory = require('../memory');
  const { _recordWipeFence, _wipedSince } = memory._test;

  it('a deleted chat refuses saves that began before it was deleted', async () => {
    const user = `u-${Date.now()}-a`;
    const began = Date.now() - 1000;
    _recordWipeFence(user, 'conv:chat-1');
    expect(await _wipedSince(user, began, 'chat-1')).toBe(true);
    // Work that began after the delete is a new chat's business, and saves.
    expect(await _wipedSince(user, Date.now() + 1000, 'chat-1')).toBe(false);
  });

  it('another chat, a meeting or an import is untouched', async () => {
    const user = `u-${Date.now()}-b`;
    const began = Date.now() - 1000;
    _recordWipeFence(user, 'conv:chat-1');
    expect(await _wipedSince(user, began, 'chat-2')).toBe(false);
    expect(await _wipedSince(user, began)).toBe(false);          // no chat: a meeting, an import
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
