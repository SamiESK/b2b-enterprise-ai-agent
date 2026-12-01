import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// memory.js requires a live DB/embedding client at call time, so (like the
// chunkText tests) these are static assertions on the SQL the module issues —
// the regression being pinned down is query SHAPE, not runtime behaviour:
// eviction ordered ASC kept the OLDEST rows and deleted everything newer.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const memorySrc = readFileSync(path.join(__dirname, '..', 'memory.js'), 'utf8');
const convSrc = readFileSync(path.join(__dirname, '..', 'db', 'conversations.js'), 'utf8');

// Extract the body of a top-level `async function name(...)` from a source file.
function fnBody(src, name) {
  const start = src.indexOf(`async function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const next = src.slice(start + 1).search(/\n(?:async function |function |\/\/ ──)/);
  return next === -1 ? src.slice(start) : src.slice(start, start + 1 + next);
}

describe('eviction direction (regression: cap must evict OLDEST rows)', () => {
  it('saveChunks cap eviction keeps the newest rows (ORDER BY created_at DESC OFFSET)', () => {
    const body = fnBody(memorySrc, 'saveChunks');
    expect(body).toMatch(/DELETE FROM memory_chunks WHERE id IN \([\s\S]*?ORDER BY created_at DESC\s+OFFSET/);
  });

  it('saveMemories per-type cap eviction keeps the newest rows (ORDER BY created_at DESC OFFSET)', () => {
    const body = fnBody(memorySrc, 'saveMemories');
    expect(body).toMatch(/DELETE FROM user_memory WHERE id IN \([\s\S]*?ORDER BY created_at DESC\s+OFFSET/);
  });

  it('no eviction query orders ASC (the backwards direction)', () => {
    expect(memorySrc).not.toMatch(/ORDER BY created_at ASC\s+OFFSET/);
  });
});

describe('deleteMemory forgets the raw source', () => {
  it('returns source_meeting_id and deletes meeting-sourced chunks too', () => {
    const body = fnBody(memorySrc, 'deleteMemory');
    expect(body).toMatch(/RETURNING source_conversation_id, source_meeting_id/);
    // conversation-sourced chunks (by source_ref) AND meeting-sourced chunks
    // (by source_meeting_id column, plus source_ref = meeting id)
    expect(body).toMatch(/DELETE FROM memory_chunks WHERE user_id = \$1 AND source_ref = \$2/);
    expect(body).toMatch(/DELETE FROM memory_chunks WHERE user_id = \$1 AND \(source_meeting_id = \$2 OR source_ref = \$3\)/);
  });
});

describe('retrieval relevance floor', () => {
  it('has no recency last-resort that injects raw chunks past the floor', () => {
    const body = fnBody(memorySrc, 'retrieveRelevantMemories');
    // The old fallback UNION ALL'd memory_chunks with user_memory by recency.
    expect(body).not.toMatch(/UNION ALL/);
    // The only remaining fallback (embedding outage) serves facts, never chunks.
    const fallback = body.match(/if \(!embedding\) \{[\s\S]*?\n {4}\}/);
    expect(fallback).not.toBeNull();
    expect(fallback[0]).toMatch(/memory_type = 'fact'/);
    expect(fallback[0]).not.toMatch(/memory_chunks/);
  });

  it('keyword terms are stopword-filtered and >= keywordMinLength (3-char names survive)', () => {
    const body = fnBody(memorySrc, 'retrieveRelevantMemories');
    expect(body).toMatch(/w\.length >= MEM\.keywordMinLength && !KEYWORD_STOPWORDS\.has\(w\)/);
    expect(memorySrc).toMatch(/const KEYWORD_STOPWORDS = new Set\(/);
    // keyword-only rows are gated on keywordMinMatches, capped by term count
    // so single exact-name lookups still qualify
    expect(body).toMatch(/Math\.max\(1, Math\.min\(MEM\.keywordMinMatches, words\.length\)\)/);
  });
});

describe('conversation delete forgets what the chat taught (ADR 0024)', () => {
  it('deleteConversation forgets the chat (memories and chunks) BEFORE the row', () => {
    const body = fnBody(convSrc, 'deleteConversation');
    const forget = body.indexOf("await require('../memory').forgetConversation(userId, convId);");
    const convDel = body.indexOf('DELETE FROM conversations WHERE id = $1 AND user_id = $2');
    expect(forget).toBeGreaterThan(-1);
    expect(convDel).toBeGreaterThan(-1);
    // After the row goes, the FK's SET NULL has erased the link.
    expect(forget).toBeLessThan(convDel);
  });

  it('clearConversations forgets every chat BEFORE the rows', () => {
    const body = fnBody(convSrc, 'clearConversations');
    const forget = body.indexOf("await require('../memory').forgetAllConversations(userId);");
    const convDel = body.indexOf('DELETE FROM conversations WHERE user_id = $1');
    expect(forget).toBeGreaterThan(-1);
    expect(forget).toBeLessThan(convDel);
  });

  it('forgetConversation: the fence first, then the chunks and the memories, keyed on the user and the chat', () => {
    const body = fnBody(memorySrc, 'forgetConversation');
    const fence = body.indexOf('_recordWipeFence(userId, `conv:${conversationId}`);');
    const chunks = body.indexOf('DELETE FROM memory_chunks WHERE user_id = $1 AND source_ref = $2');
    const mems = body.indexOf('DELETE FROM user_memory WHERE user_id = $1 AND source_conversation_id = $2');
    expect(fence).toBeGreaterThan(-1);
    expect(fence).toBeLessThan(chunks);
    expect(chunks).toBeLessThan(mems);
    expect(body).toContain('_cacheInvalidate(userId);');
  });

  it('forgetAllConversations keeps meeting and imported memory: keyed on the user\'s chats', () => {
    const body = fnBody(memorySrc, 'forgetAllConversations');
    expect(body).toContain('_recordWipeFence(userId, CHATS_SCOPE);');
    expect(body).toMatch(/source_ref IN \(SELECT id FROM conversations WHERE user_id = \$1\)/);
    expect(body).toContain('DELETE FROM user_memory WHERE user_id = $1 AND source_conversation_id IS NOT NULL');
    expect(body).toContain('_cacheInvalidate(userId);');
  });

  it('the FK stays SET NULL: a cascade would follow the hist_ twin cleanup and take real memories', () => {
    const mig = require('fs').readFileSync(require('path').join(__dirname, '..', 'migrations.js'), 'utf8');
    expect(mig).toContain('source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL');
    expect(mig).not.toMatch(/source_conversation_id[^\n]*ON DELETE CASCADE/);
  });
});
