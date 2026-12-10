import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('Arabic keyword search in memory, against a real database', () => {
  let pool, M, T, endTurn, userId, admin;
  const saved = {};
  const OWN_DB = 'qmtest_arabic_search';
  const ownUrl = () => { const u = new URL(URL_); u.pathname = `/${OWN_DB}`; return u.toString(); };

  const AR_FACT = 'ميزانيةُ مستشفى الملك فهد لعام ٢٠٢٦ هي أربعة ملايين';
  const AR_CHUNK = 'تقرير المدرسة: عدد الطلاب ٤٢٠ طالباً';
  const EN_FACT = 'The offsite budget is 18,000 euros';

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    const { Client } = require('pg');
    admin = new Client({ connectionString: URL_ });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${OWN_DB}`);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = ownUrl();
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await require('../migrations').runMigrations();
    require('../aiServices').getEmbedding = async () => { throw new Error('no embeddings in this test'); };
    M = require('../memory');
    T = require('../textNormalize');
    const { rows } = await pool.query(`INSERT INTO users (supabase_id, email, name) VALUES ('arabic-search-1', 'a@example.test', 'a') RETURNING id`);
    userId = rows[0].id;
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    try { await admin.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`); await admin.end(); } catch { }
    if (endTurn) await endTurn();
  });

  const searchIndexes = async () => (await pool.query(`SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname LIKE '%_search_trgm' ORDER BY c.relname`)).rows;

  it('a server where no company has the switch on builds no search index, at boot or later', async () => {
    const co = (await pool.query(`INSERT INTO companies (name, seats) VALUES ('Off Co', 5) RETURNING id`)).rows[0].id;
    await require('../companyFeatures').set(co, { arabicText: false, voice: true });
    expect(await T.buildSearchIndexes({ pool, log: { warn: () => {} } })).toEqual({ made: [], problems: [], skipped: 'unused' });
    expect(await searchIndexes()).toEqual([]);
    const { rows: [l] } = await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 727274120 AND objsubid = 1`);
    expect(l.n).toBe(0);
    const co2 = (await pool.query(`INSERT INTO companies (name, seats) VALUES ('On Co', 5) RETURNING id`)).rows[0].id;
    await require('../companyFeatures').set(co2, { arabicText: true });
  });

  it('the migration adds only the function and expression indexes: no table, and no vector index, is rewritten, and it runs again without change', async () => {
    const files = async () => (await pool.query(`SELECT relname, pg_relation_filenode(oid::regclass) AS f FROM pg_class
      WHERE relname IN ('user_memory', 'memory_chunks', 'notes', 'idx_user_memory_embedding', 'idx_memory_chunks_embedding') ORDER BY relname`)).rows;
    for (const ix of T.SEARCH_INDEXES) await pool.query(`DROP INDEX IF EXISTS ${ix.name}`);
    await pool.query(`DROP FUNCTION IF EXISTS qm_search_text(text)`);
    await pool.query(`INSERT INTO notes (user_id, title, body) VALUES ($1, 'مُذكّرة', 'قبل الترحيل')`, [userId]);
    await pool.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, $2, 'fact'), ($1, $3, 'fact')`, [userId, AR_FACT, EN_FACT]);
    await pool.query(`INSERT INTO memory_chunks (user_id, source_type, content) VALUES ($1, 'file', $2)`, [userId, AR_CHUNK]);
    const before = await files();
    expect(before).toHaveLength(5);

    await require('../migrations').runMigrations();
    const built = await T.buildSearchIndexes({ pool, log: { warn: () => {} } });
    expect(built.made.sort()).toEqual(['idx_memory_chunks_search_trgm', 'idx_notes_search_trgm', 'idx_user_memory_search_trgm']);
    await require('../migrations').runMigrations();
    expect((await T.buildSearchIndexes({ pool, log: { warn: () => {} } })).made).toEqual([]);

    expect(await files()).toEqual(before);
    const { rows: cols } = await pool.query(`SELECT table_name FROM information_schema.columns WHERE column_name = 'search_text'`);
    expect(cols).toEqual([]);
    const { rows: ixs } = await pool.query(`SELECT c.relname, i.indisvalid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname LIKE '%_search_trgm' ORDER BY c.relname`);
    expect(ixs.map((r) => [r.relname, r.indisvalid])).toEqual([['idx_memory_chunks_search_trgm', true], ['idx_notes_search_trgm', true], ['idx_user_memory_search_trgm', true]]);
    for (const r of ixs) expect(r.def).toMatch(/USING gin \(qm_search_text\(/);
  }, 120000);

  it('while the indexes are built, the tables keep taking writes: only a share update exclusive lock is held, and no table is rewritten', async () => {
    const { Client } = require('pg');
    const files = async () => (await pool.query(`SELECT relname, pg_relation_filenode(oid::regclass) AS f FROM pg_class WHERE relname IN ('user_memory', 'memory_chunks', 'notes') ORDER BY relname`)).rows;
    for (const ix of T.SEARCH_INDEXES) await pool.query(`DROP INDEX IF EXISTS ${ix.name}`);
    const before = await files();
    const open = new Client({ connectionString: ownUrl() });
    const writer = new Client({ connectionString: ownUrl() });
    await open.connect();
    await writer.connect();
    try {
      await open.query('BEGIN');
      await open.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, 'معاملة مفتوحة', 'fact')`, [userId]);
      const building = T.buildSearchIndexes({ pool, log: { warn: () => {} } });
      let waiting = null;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows } = await pool.query(`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'CREATE INDEX CONCURRENTLY%' AND wait_event_type = 'Lock'`);
        waiting = rows[0] || null;
        if (!waiting) await new Promise((r) => setTimeout(r, 100));
      }
      expect(waiting).toBeTruthy();
      const { rows: held } = await pool.query(`SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid = $1 AND l.granted AND c.relname IN ('user_memory', 'memory_chunks', 'notes')`, [waiting.pid]);
      expect(held.length).toBeGreaterThan(0);
      for (const h of held) expect(h.mode, h.relname).toBe('ShareUpdateExclusiveLock');
      await writer.query(`SET lock_timeout = '2s'`);
      await writer.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, 'كتابة اثناء البناء', 'fact')`, [userId]);
      await writer.query(`INSERT INTO memory_chunks (user_id, source_type, content) VALUES ($1, 'file', 'كتابة اثناء البناء')`, [userId]);
      await writer.query(`INSERT INTO notes (user_id, title, body) VALUES ($1, 'اثناء البناء', 'كتابة')`, [userId]);
      await writer.query(`UPDATE user_memory SET content = content WHERE user_id = $1`, [userId]);
      await open.query('COMMIT');
      const built = await building;
      expect(built.made.sort()).toEqual(['idx_memory_chunks_search_trgm', 'idx_notes_search_trgm', 'idx_user_memory_search_trgm']);
    } finally {
      try { await open.query('ROLLBACK'); } catch { }
      await open.end();
      await writer.end();
    }
    expect((await searchIndexes()).map((r) => r.indisvalid)).toEqual([true, true, true]);
    expect(await files()).toEqual(before);
    const { rows: [l] } = await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 727274120 AND objsubid = 1`);
    expect(l.n).toBe(0);
  }, 120000);

  it('an index left invalid by a build that timed out is rebuilt by the background build, without a restart', async () => {
    const { Client } = require('pg');
    for (const ix of T.SEARCH_INDEXES) await pool.query(`DROP INDEX IF EXISTS ${ix.name}`);
    const open = new Client({ connectionString: ownUrl() });
    await open.connect();
    const build = (o) => T.buildSearchIndexes({ ...o, pool, lockTimeoutMs: 1000 });
    let first;
    try {
      await open.query('BEGIN');
      await open.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, 'معاملة طويلة', 'fact')`, [userId]);
      first = await T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'true' }, build, log: { warn: () => {}, info: () => {} }, retryMs: 300 });
      expect(first.retry).toBe(true);
      expect((await searchIndexes()).some((r) => r.indisvalid === false)).toBe(true);
    } finally {
      try { await open.query('ROLLBACK'); } catch { }
      await open.end();
    }
    let ixs = [];
    for (let i = 0; i < 100; i++) {
      ixs = await searchIndexes();
      if (ixs.length === 3 && ixs.every((r) => r.indisvalid)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(ixs.map((r) => [r.relname, r.indisvalid])).toEqual([['idx_memory_chunks_search_trgm', true], ['idx_notes_search_trgm', true], ['idx_user_memory_search_trgm', true]]);
  }, 60000);

  it('the Arabic search expression can use its index', async () => {
    const c = await pool.connect();
    try {
      await c.query('SET enable_seqscan = off');
      const { rows } = await c.query(`EXPLAIN SELECT 1 FROM user_memory WHERE ${T.SEARCH_EXPR.user_memory} LIKE '%ميزانيه%'`);
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/idx_user_memory_search_trgm/);
      const { rows: n } = await c.query(`EXPLAIN SELECT 1 FROM notes WHERE ${T.SEARCH_EXPR.notes} ILIKE '%ميزانيه%'`);
      expect(n.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/idx_notes_search_trgm/);
    } finally {
      await c.query('RESET enable_seqscan');
      c.release();
    }
  });

  it('the database and the server normalize text the same way', async () => {
    const samples = ['أحمد وإبراهيم وآمنة', 'مَدْرَسَةٌ', 'مستشفى', 'مـــحمد', '٠١٢٣٤٥٦٧٨٩ ۰۱۲۳۴۵۶۷۸۹', 'Budget Q3 ٱلكتاب', AR_FACT];
    for (const s of samples) {
      const { rows: [r] } = await pool.query('SELECT qm_search_text($1) AS t', [s]);
      expect(r.t, s).toBe(T.normalizeSearch(s));
    }
  });

  it('a memory written now is found through the same expression', async () => {
    await pool.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, 'اجتماعُ الإدارة يوم الأحد', 'fact')`, [userId]);
    const { rows: [r] } = await pool.query(`SELECT ${T.SEARCH_EXPR.user_memory} AS t FROM user_memory WHERE content LIKE 'اجتماع%'`);
    expect(r.t).toBe('اجتماع الاداره يوم الاحد');
  });

  it('an Arabic question finds an Arabic memory by keyword with the switch on, spelled differently; with it off the keyword half finds nothing', async () => {
    const q = 'ما هي ميزانية المستشفي لعام 2026؟';
    const on = await M.retrieveRelevantMemories(userId, q, 10, null, { arabic: true });
    expect(on[0]).toContain('ميزانيةُ مستشفى');
    expect(on.some((m) => m.includes('offsite'))).toBe(false);
    const nothingFound = await M.retrieveRelevantMemories(userId, 'قققق', 10, null, {});
    expect(await M.retrieveRelevantMemories(userId, q, 10, null, {})).toEqual(nothingFound);
    expect(on).not.toEqual(nothingFound);
  });

  it('notes: an Arabic question finds an Arabic note spelled differently with the switch on, and only then; English note search is unchanged', async () => {
    const S = require('../aiAppsService');
    await pool.query(`INSERT INTO notes (user_id, title, body) VALUES ($1, 'ميزانيةُ المستشفى', 'أربعة ملايين لعام ٢٠٢٦'), ($1, 'Offsite', 'The offsite budget is 18,000')`, [userId]);
    const { rows: [n] } = await pool.query(`SELECT ${T.SEARCH_EXPR.notes} AS t FROM notes WHERE title LIKE 'ميزانية%'`);
    expect(n.t).toBe('ميزانيه المستشفي اربعه ملايين لعام 2026');
    const on = await S.listNotes(userId, { query: 'ميزانيه المستشفي 2026', arabic: true });
    expect(on.notes.map((x) => x.title)).toEqual(['ميزانيةُ المستشفى']);
    const off = await S.listNotes(userId, { query: 'ميزانيه المستشفي 2026' });
    expect(off.notes).toEqual([]);
    for (const arabic of [true, false]) {
      const en = await S.listNotes(userId, { query: 'offsite budgets', arabic });
      expect(en.notes.map((x) => x.title), String(arabic)).toEqual(['Offsite']);
    }
  });

  it('a file excerpt is found too, and English keyword search works as before with the switch on', async () => {
    const chunk = await M.retrieveRelevantMemories(userId, 'كم عدد طلاب المدرسة؟', 10, null, { arabic: true });
    expect(chunk.some((m) => m.includes('تقرير المدرسة'))).toBe(true);
    for (const arabic of [true, false]) {
      const en = await M.retrieveRelevantMemories(userId, 'how much is the offsite budget?', 10, null, { arabic });
      expect(en.some((m) => m.includes('offsite budget')), String(arabic)).toBe(true);
    }
  });
});
