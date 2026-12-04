import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('Arabic keyword search in memory, against a real database', () => {
  let pool, M, T, endTurn, userId;
  const saved = {};

  const AR_FACT = 'ميزانيةُ مستشفى الملك فهد لعام ٢٠٢٦ هي أربعة ملايين';
  const AR_CHUNK = 'تقرير المدرسة: عدد الطلاب ٤٢٠ طالباً';
  const EN_FACT = 'The offsite budget is 18,000 euros';

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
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
    if (endTurn) await endTurn();
  });

  it('the migration adds the search text to a database that already has memories, fills it for them, and runs again without change', async () => {
    await pool.query('ALTER TABLE user_memory DROP COLUMN search_text');
    await pool.query('ALTER TABLE memory_chunks DROP COLUMN search_text');
    await pool.query('ALTER TABLE notes DROP COLUMN search_text');
    await pool.query(`INSERT INTO notes (user_id, title, body) VALUES ($1, 'مُذكّرة', 'قبل الترحيل')`, [userId]);
    await pool.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, $2, 'fact'), ($1, $3, 'fact')`, [userId, AR_FACT, EN_FACT]);
    await pool.query(`INSERT INTO memory_chunks (user_id, source_type, content) VALUES ($1, 'file', $2)`, [userId, AR_CHUNK]);

    await require('../migrations').runMigrations();
    await require('../migrations').runMigrations();

    const { rows } = await pool.query('SELECT content, search_text FROM user_memory UNION ALL SELECT content, search_text FROM memory_chunks');
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.search_text, r.content).toBe(T.normalizeSearch(r.content));
    const { rows: [note] } = await pool.query(`SELECT search_text FROM notes WHERE title = 'مُذكّرة'`);
    expect(note.search_text).toBe('مذكره قبل الترحيل');
    const { rows: [col] } = await pool.query(`SELECT is_generated FROM information_schema.columns WHERE table_name = 'user_memory' AND column_name = 'search_text'`);
    expect(col.is_generated).toBe('ALWAYS');
  }, 120000);

  it('the database and the server normalize text the same way', async () => {
    const samples = ['أحمد وإبراهيم وآمنة', 'مَدْرَسَةٌ', 'مستشفى', 'مـــحمد', '٠١٢٣٤٥٦٧٨٩ ۰۱۲۳۴۵۶۷۸۹', 'Budget Q3 ٱلكتاب', AR_FACT];
    for (const s of samples) {
      const { rows: [r] } = await pool.query('SELECT qm_search_text($1) AS t', [s]);
      expect(r.t, s).toBe(T.normalizeSearch(s));
    }
  });

  it('a new memory gets its search text when it is written', async () => {
    await pool.query(`INSERT INTO user_memory (user_id, content, memory_type) VALUES ($1, 'اجتماعُ الإدارة يوم الأحد', 'fact')`, [userId]);
    const { rows: [r] } = await pool.query(`SELECT search_text FROM user_memory WHERE content LIKE 'اجتماع%'`);
    expect(r.search_text).toBe('اجتماع الاداره يوم الاحد');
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
    const { rows: [n] } = await pool.query(`SELECT search_text FROM notes WHERE title LIKE 'ميزانية%'`);
    expect(n.search_text).toBe('ميزانيه المستشفي اربعه ملايين لعام 2026');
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
