import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const memorySrc = readFileSync(path.join(__dirname, '..', 'memory.js'), 'utf8');
const aiSrc = readFileSync(path.join(__dirname, '..', 'routes', 'ai.js'), 'utf8');
const servicesSrc = readFileSync(path.join(__dirname, '..', 'aiServices.js'), 'utf8');
const authSrc = readFileSync(path.join(__dirname, '..', 'routes', 'authRoutes.js'), 'utf8');
const deletionSrc = readFileSync(path.join(__dirname, '..', 'accountDeletion.js'), 'utf8');

function fnBody(src, name) {
  const start = src.indexOf(`async function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const next = src.slice(start + 1).search(/\n(?:async function |function |\/\/ ──)/);
  return next === -1 ? src.slice(start) : src.slice(start, start + 1 + next);
}

describe('index-friendly vector retrieval (HNSW can only serve ORDER BY distance)', () => {
  it('the inner query orders by raw distance so the HNSW index drives the scan', () => {
    const body = fnBody(memorySrc, 'retrieveRelevantMemories');
    expect(body).toMatch(/ORDER BY embedding <=> \$2::vector\s*\n\s*LIMIT \$7/);
    expect(body).toMatch(/\) nearest\s*\n\s*ORDER BY score ASC LIMIT \$8/);
  });

  it('no vector query orders by the composite score directly anymore', () => {
    const body = fnBody(memorySrc, 'retrieveRelevantMemories');
    expect(body).not.toMatch(/AS score FROM (user_memory|memory_chunks)\s*\n\s*WHERE[\s\S]{0,200}ORDER BY score/);
  });

  it('candidate pool is ≥ 4× the per-type limit with a floor of 40', () => {
    const body = fnBody(memorySrc, 'retrieveRelevantMemories');
    expect(body).toMatch(/const candidateK = \(n\) => Math\.max\(40, n \* 4\);/);
  });
});

describe('embedding cache key + write policy', () => {
  it('the Redis key includes the embedding model id (a model change never serves old vectors)', () => {
    const body = fnBody(servicesSrc, 'getEmbedding');
    expect(body).toMatch(/`embed:\$\{settings\.model\}:\$\{kind\}:\$\{crypto/);
    expect(require('../embeddings').embeddingSettings({}).model).toBe(require('../config').MODELS.embedding);
  });

  it('long blended inputs (one-shot retrieval queries) skip the cache WRITE but still read', () => {
    expect(servicesSrc).toMatch(/const EMBED_CACHE_MAX_WRITE_CHARS = 2000;/);
    const body = fnBody(servicesSrc, 'getEmbedding');
    expect(body).toMatch(/await redisClient\.get\(key\)/);
    expect(body).toMatch(/if \(input\.length <= EMBED_CACHE_MAX_WRITE_CHARS\) \{\s*\n\s*redisClient\.setex\(/);
  });
});

describe('Free plan gets no always-on memory context', () => {
  it('narratives + pinned preferences are gated on _plan.memory like retrieval', () => {
    expect(aiSrc).toMatch(/_plan\.memory \? getRecentNarratives\(userId\)\s*: Promise\.resolve\(\[\]\)/);
    expect(aiSrc).toMatch(/_plan\.memory \? getPinnedPreferences\(userId\)\s*: Promise\.resolve\(\[\]\)/);
  });
});

describe('recent-narratives fallback: old work is age-stamped, never framed as current', () => {
  it('selects created_at, caps at 3 rows, and prefixes each with an age tag', () => {
    const body = fnBody(memorySrc, 'getRecentNarratives');
    const at = body.indexOf('const { rows: fallback } = await pool.query(');
    expect(at).toBeGreaterThan(-1);
    const fallback = body.slice(at);
    expect(fallback).toMatch(/SELECT content, created_at FROM user_memory/);
    expect(fallback).toMatch(/ORDER BY created_at DESC LIMIT 3/);
    expect(fallback).toMatch(/_ageStamp\(r\.created_at\)/);
    expect(fallback).toMatch(/`\(from \$\{age\}\) \$\{r\.content\}`/);
  });
});

describe('dedup runs BEFORE embeddings are paid for', () => {
  it('saveMemories exact-content pre-check precedes the batch embed, which covers novel entries only', () => {
    const body = fnBody(memorySrc, 'saveMemories');
    const exactCheck = body.indexOf(`content = ANY($3::text[])`);
    const embed = body.indexOf('getBatchEmbeddings');
    expect(exactCheck).toBeGreaterThan(-1);
    expect(embed).toBeGreaterThan(-1);
    expect(exactCheck).toBeLessThan(embed);
    expect(body).toMatch(/\.filter\(i => !duplicateIds\.has\(i\)\)/);
  });

  it('saveChunks content-hash existence check precedes the batch embed', () => {
    const body = fnBody(memorySrc, 'saveChunks');
    const hashCheck = body.indexOf('content_hash = ANY($3::text[])');
    const embed = body.indexOf('getBatchEmbeddings');
    expect(hashCheck).toBeGreaterThan(-1);
    expect(embed).toBeGreaterThan(-1);
    expect(hashCheck).toBeLessThan(embed);
  });

  it('an exact-duplicate preference refresh never nulls the stored embedding', () => {
    const body = fnBody(memorySrc, 'saveMemories');
    expect(body).toMatch(/embedding = COALESCE\(\$2::vector, embedding\)/);
  });
});

describe('race-losing slow context is salvaged for the next request', () => {
  it('a lost race stashes the eventual result; the stash is one-shot', () => {
    expect(aiSrc).toMatch(/const _slowCtxStash = new Map\(\)/);
    expect(aiSrc).toMatch(/_slowCtxStashPut\(_slowStashKey, r\)/);
    expect(aiSrc).toMatch(/function _slowCtxStashTake\(key\) \{\s*const e = _slowCtxStash\.get\(key\);\s*if \(!e\) return null;\s*_slowCtxStash\.delete\(key\);/);
  });

  it('a stash hit replaces the fresh fetch entirely (no duplicate spend)', () => {
    expect(aiSrc).toMatch(/const slowContextPromise = _stashedSlowCtx \? null : Promise\.all\(\[/);
  });

  it('lean mode and email-search intent never consume the stash', () => {
    expect(aiSrc).toMatch(/\(_leanContext \|\| isEmailSearchIntent\) \? null : _slowCtxStashTake\(_slowStashKey\)/);
  });
});

describe('vision history arrays are validated, not passed through', () => {
  const histSrc = readFileSync(path.join(__dirname, '..', 'conversationHistory.js'), 'utf8');
  it('array content is rebuilt item-by-item with only known part shapes', () => {
    expect(aiSrc).toContain("require('../conversationHistory')");
    expect(histSrc).toMatch(/sanitizeContentArray\(m\.content\)/);
    expect(histSrc).toMatch(/if \(typeof m\.content === 'string'\) return \{ role: m\.role, content: m\.content \};/);
    expect(histSrc.match(/content: m\.content \}/g)).toHaveLength(1);
    const fn = histSrc.slice(histSrc.indexOf('function sanitizeContentArray'));
    expect(fn).toMatch(/p\.type === 'text' && typeof p\.text === 'string'/);
    expect(fn).toMatch(/p\.type === 'image_url' && p\.image_url && typeof p\.image_url\.url === 'string'/);
  });

  it('text items go whole; image payloads honor the screenshot byte cap', () => {
    const fn = histSrc.slice(histSrc.indexOf('function sanitizeContentArray'));
    expect(fn).toMatch(/parts\.push\(\{ type: 'text', text: p\.text \}\)/);
    expect(fn).toMatch(/p\.image_url\.url\.length <= TOKENS\.screenCaptureMaxBytes/);
  });
});

describe('account delete purges the user\'s Redis residue', () => {
  it('conversation ids are snapshotted BEFORE the cascade delete, then per-user keys deleted', () => {
    const start = deletionSrc.indexOf('async function deleteAccount(');
    const body = deletionSrc.slice(start);
    const snapshot = body.indexOf('SELECT id FROM conversations WHERE user_id = $1');
    const userDel = body.indexOf('DELETE FROM users WHERE id = $1');
    expect(snapshot).toBeGreaterThan(-1);
    expect(userDel).toBeGreaterThan(-1);
    expect(snapshot).toBeLessThan(userDel);
    for (const key of ['`uid:${sub}`', '`aon:narratives:${userId}`', '`aon:preferences:${userId}`',
                       '`aon:rules:${userId}`', '`memwipe:${userId}`', 'const k = cacheKeys(userId, cid); keys.push(k.img, k.file);']) {
      expect(body).toContain(key);
    }
  });
});
