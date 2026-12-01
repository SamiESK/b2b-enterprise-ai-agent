import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// A company's own server starts from an EMPTY database (ADR 0046), where
// QuickMind's production database was restored from a copy: the boot
// migrations must build everything from nothing, in order, and again on every
// boot after. They did not: user_memory led the list, before the users and
// conversations it references, and the first boot of an empty database failed
// there. This runs the real runner (lock and all) on an empty schema.
//
// It also holds the memory vectors to the embedding model's size: 1536 for
// Voyage, the model's own for TEI, and resized at boot only while empty.
//
// CI has no database, so this runs when QM_TEST_DATABASE_URL names one with
// pgvector installed:
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run --root server __tests__/migrations-fresh-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('an empty database is built by the boot migrations', () => {
  let pool, endTurn;
  const saved = {};
  const KEYS = ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'EMBEDDINGS_PROVIDER', 'EMBEDDINGS_DIMS'];

  // migrations.js reads the vector size when it loads: load it afresh.
  function migrations() {
    delete require.cache[require.resolve('../migrations')];
    return require('../migrations');
  }
  async function dims(table) {
    const { rows } = await pool.query(
      `SELECT atttypmod AS d FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedding'`, [table]);
    return rows[0] ? Number(rows[0].d) : null;
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    delete process.env.EMBEDDINGS_PROVIDER;
    delete process.env.EMBEDDINGS_DIMS;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
  }, WAIT_MS + 60000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete require.cache[require.resolve('../migrations')];
    try { await pool.end(); } catch { /* closed */ }
    if (endTurn) await endTurn();
  });

  it('every statement runs, in order, on nothing at all, and again on the next boot', async () => {
    const M = migrations();
    await M.runMigrations();
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`);
    expect(rows[0].n).toBeGreaterThan(40);
    for (const t of ['users', 'conversations', 'user_memory', 'memory_chunks', 'companies', 'generated_files']) {
      expect(await pool.query('SELECT to_regclass($1) AS t', [t]).then((r) => r.rows[0].t)).toBe(t);
    }
    await M.runMigrations();   // idempotent: the boot after
  }, 60000);

  it('the memory vectors are Voyage\'s 1536 numbers by default', async () => {
    expect([await dims('user_memory'), await dims('memory_chunks')]).toEqual([1536, 1536]);
  });

  it('a server switched to TEI before storing anything gets its model\'s size at the next boot', async () => {
    process.env.EMBEDDINGS_PROVIDER = 'tei';
    await migrations().runMigrations();
    expect([await dims('user_memory'), await dims('memory_chunks')]).toEqual([1024, 1024]);
  }, 60000);

  it('once a column holds vectors, a model of another size leaves it alone (and the empty one follows)', async () => {
    const u = await pool.query(
      "INSERT INTO users (supabase_id, email, name) VALUES ('00000000-0000-4000-9000-000000000001', 'a@x.com', 'a') RETURNING id");
    await pool.query(
      `INSERT INTO memory_chunks (user_id, source_type, content, embedding) VALUES ($1, 'test', 'kept', $2::vector)`,
      [u.rows[0].id, JSON.stringify(Array(1024).fill(0.01))]);
    process.env.EMBEDDINGS_PROVIDER = 'voyage';
    await migrations().runMigrations();   // boots: says why, does not fail
    expect([await dims('user_memory'), await dims('memory_chunks')]).toEqual([1536, 1024]);
    expect((await pool.query('SELECT count(*)::int AS n FROM memory_chunks')).rows[0].n).toBe(1);
  }, 60000);
});
