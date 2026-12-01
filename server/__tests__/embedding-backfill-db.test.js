import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Memory saved without an embedding gets one (embeddingBackfill.js), against a
// REAL Postgres with pgvector: a GOFSCO tester found 0 of 26 memories and 0 of
// 14 chunks embedded on the on-prem server (its image predated TEI), so memory
// search ran on keywords only, and nothing ever went back for them. Runs when
// QM_TEST_DATABASE_URL names a database (it DROPS the public schema of it):
//
//   QM_TEST_DATABASE_URL=postgres://qm@127.0.0.1:5432/qmtest npx vitest run __tests__/embedding-backfill-db.test.js
//
// The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');
const DIMS = 4;
const vec = (n) => Array.from({ length: DIMS }, (_, i) => (n + i) / 10);
const ENV = { EMBEDDINGS_PROVIDER: 'tei', EMBEDDINGS_DIMS: String(DIMS) };

describe.skipIf(!URL_)('memory saved without an embedding, against a real database', () => {
  let pool, B, endTurn, userId;
  const saved = {};

  async function mem(content, { embedded = false, superseded = false } = {}) {
    const { rows } = await pool.query(
      `INSERT INTO user_memory (user_id, content, memory_type, embedding, superseded_at)
       VALUES ($1, $2, 'fact', $3::vector, $4) RETURNING id`,
      [userId, content, embedded ? JSON.stringify(vec(9)) : null, superseded ? new Date() : null]);
    return rows[0].id;
  }
  async function chunk(content) {
    const { rows } = await pool.query(
      `INSERT INTO memory_chunks (user_id, source_type, content, content_hash) VALUES ($1, 'chat', $2, md5($2)) RETURNING id`,
      [userId, content]);
    return rows[0].id;
  }
  const embeddingOf = async (table, id) => (await pool.query(`SELECT embedding::text AS e FROM ${table} WHERE id = $1`, [id])).rows[0].e;
  const fake = (calls = []) => async (texts) => { calls.push(texts.length); return texts.map((_, i) => vec(i)); };

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'EMBEDDINGS_PROVIDER', 'EMBEDDINGS_DIMS']) saved[k] = process.env[k];
    Object.assign(process.env, { DATABASE_URL: URL_, DB_SSL: 'false' }, ENV);
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    for (const s of STATEMENTS) await pool.query(s);
    B = require('../embeddingBackfill');
    userId = (await pool.query("INSERT INTO users (supabase_id, email) VALUES ('00000000-0000-4000-8000-000000000001', 'm@x.example') RETURNING id")).rows[0].id;
  }, WAIT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('embeds every memory and chunk saved without one; leaves embedded and superseded rows alone', async () => {
    const m1 = await mem('Prefers morning meetings');
    const m2 = await mem('Works at GOFSCO');
    const kept = await mem('Already embedded', { embedded: true });
    const old = await mem('Moved to Denver', { superseded: true });
    const c1 = await chunk('We talked about the Q3 roadmap');
    const before = await embeddingOf('user_memory', kept);
    const r = await B.backfillMissingEmbeddings({ embed: fake(), env: ENV });
    expect(r).toMatchObject({ user_memory: 2, memory_chunks: 1, stopped: null });
    for (const id of [m1, m2]) expect(await embeddingOf('user_memory', id)).not.toBe(null);
    expect(await embeddingOf('memory_chunks', c1)).not.toBe(null);
    expect(await embeddingOf('user_memory', kept)).toBe(before);
    expect(await embeddingOf('user_memory', old)).toBe(null);
    // A second pass finds nothing left.
    const calls = [];
    expect(await B.backfillMissingEmbeddings({ embed: fake(calls), env: ENV })).toMatchObject({ user_memory: 0, memory_chunks: 0 });
    expect(calls).toEqual([]);
  });

  it('never writes a vector of the wrong size', async () => {
    const id = await mem('Has a dog named Rex');
    const r = await B.backfillMissingEmbeddings({ embed: async (t) => t.map(() => [0.1, 0.2]), env: ENV });
    expect(r.user_memory).toBe(0);
    expect(await embeddingOf('user_memory', id)).toBe(null);
    await B.backfillMissingEmbeddings({ embed: fake(), env: ENV });
  });

  it('the provider failing ends the pass and writes nothing; the next pass picks up', async () => {
    const id = await mem('Likes espresso');
    const r = await B.backfillMissingEmbeddings({ embed: async () => { throw new Error('connect ECONNREFUSED tei:80'); }, env: ENV });
    expect(r.stopped).toMatch(/embed_failed: connect ECONNREFUSED/);
    expect(await embeddingOf('user_memory', id)).toBe(null);
    expect((await B.backfillMissingEmbeddings({ embed: fake(), env: ENV })).user_memory).toBe(1);
  });

  it('a large backlog goes in batches, a capped number per pass', async () => {
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push(await mem(`Fact ${i}`));
    const calls = [];
    const first = await B.backfillMissingEmbeddings({ embed: fake(calls), env: ENV, batch: 2, maxRows: 5 });
    expect(first).toMatchObject({ user_memory: 5, stopped: 'pass_limit' });
    expect(calls).toEqual([2, 2, 1]);
    const second = await B.backfillMissingEmbeddings({ embed: fake(), env: ENV, batch: 2, maxRows: 5 });
    expect(second).toMatchObject({ user_memory: 2, stopped: null });
  });

  it('a server with no way to embed touches nothing (Voyage without its key)', async () => {
    const id = await mem('Speaks French');
    const r = await B.backfillMissingEmbeddings({ embed: fake(), env: { EMBEDDINGS_PROVIDER: 'voyage', EMBEDDINGS_DIMS: String(DIMS) } });
    expect(r.stopped).toBe('no_provider');
    expect(await embeddingOf('user_memory', id)).toBe(null);
    await B.backfillMissingEmbeddings({ embed: fake(), env: ENV });
  });

  it('finding the rows to embed uses the partial index, not a scan', async () => {
    const { rows } = await pool.query("SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_user_memory_no_embedding', 'idx_memory_chunks_no_embedding') ORDER BY 1");
    expect(rows.map((r) => r.indexname)).toEqual(['idx_memory_chunks_no_embedding', 'idx_user_memory_no_embedding']);
  });
});

describe('the job', () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const jobs = readFileSync(path.join(HERE, '..', 'jobs.js'), 'utf8');
  it('runs about 30s after boot and then hourly, under the job lock', () => {
    expect(jobs).toMatch(/backfillEmbeddings\(\);\s*\n\s*setInterval\(backfillEmbeddings, EMBED_BACKFILL_MS\)\.unref\(\);/);
    expect(jobs).toMatch(/_acquireJobLock\('embedding-backfill'/);
  });
});
