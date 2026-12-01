import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// The app sends up to 200,000 characters of an attached file's text (desktop
// lib/attachLimits.js, 2026-11-08). The search that picks the parts relevant
// to the question only ever looked at its first 120 chunks, about 62,000
// characters, and sent every chunk to Voyage in one request (its limit is 128
// texts). Now it searches all of it, 100 texts a request.
const require = createRequire(import.meta.url);
const aiPath = require.resolve('../aiServices');
const ragPath = require.resolve('../rag');
let saved;
let calls = [];
let R;

beforeAll(() => {
  saved = require.cache[aiPath];
  require.cache[aiPath] = { id: aiPath, filename: aiPath, loaded: true, exports: {
    // A vector per text that scores a chunk by whether it holds "Acme".
    getBatchEmbeddings: async (texts) => { calls.push(texts.length); return texts.map((t) => [/Acme/.test(t) ? 1 : 0, 1]); },
  } };
  delete require.cache[ragPath];
  R = require('../rag');
});
afterAll(() => { if (saved) require.cache[aiPath] = saved; else delete require.cache[aiPath]; delete require.cache[ragPath]; });

describe('a long attachment is searched whole', () => {
  it('its 200,000 characters fit in the chunks searched, even when every chunk steps back to a sentence\'s end', () => {
    const text = 'Plain sentence about nothing much. '.repeat(6000);   // 210,000 characters
    const chunks = R.chunkText(text);
    const covered = chunks.reduce((a, c) => a + c.length, 0) - (chunks.length - 1) * 80;
    expect(R.MAX_CHUNKS).toBe(460);
    expect(covered).toBeGreaterThan(200000);
  });

  it('a document is cut into the chunks it has, its end once: never padded to 460 with copies of its tail', () => {
    const text = `${'Plain sentence about nothing much. '.repeat(300)}The Acme renewal is $32 a seat. ${'More filler text here. '.repeat(100)}`;
    const chunks = R.chunkText(text);
    expect(text.length).toBe(12832);
    expect(chunks.length).toBeLessThan(30);   // was 460: the last 80 characters, 435 times
    expect(chunks.filter((c) => c.length < 100)).toEqual([]);   // no stub of the tail
    expect(chunks.at(-1).endsWith('More filler text here.')).toBe(true);
  });

  it('a fact near the end is found, and no request carries more than 100 texts', async () => {
    calls = [];
    const text = `${'Plain sentence about nothing much. '.repeat(5000)}The Acme renewal is $32 a seat. ${'More filler text here. '.repeat(400)}`;
    const out = await R.retrieveRelevantChunks('what is the Acme price?', text);
    expect(out).toContain('The Acme renewal is $32 a seat.');
    expect(Math.max(...calls)).toBeLessThanOrEqual(R.EMBED_BATCH);
    expect(R.EMBED_BATCH).toBeLessThanOrEqual(128);
    expect(calls.reduce((a, n) => a + n, 0)).toBe(R.chunkText(text).length + 1);   // every chunk and the question, once
  });
});
