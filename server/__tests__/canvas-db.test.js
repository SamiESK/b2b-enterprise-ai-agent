import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('canvas versions, against a real database', () => {
  let pool, S, endTurn;
  const saved = {};
  let seq = 0;

  async function user() {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id',
      [`00000000-0000-4000-9100-${String(seq).padStart(12, '0')}`, `p${seq}@x.test`, `p${seq}`]);
    return rows[0].id;
  }
  async function company() {
    const { rows } = await pool.query("INSERT INTO companies (name, seats) VALUES ('Co', 5) RETURNING id");
    return rows[0].id;
  }
  const count = async (sql, p) => Number((await pool.query(sql, p)).rows[0].n);

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'CANVAS_MAX_VERSIONS', 'CANVAS_MAX_CHARS']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    await require('../migrations').runMigrations();
    S = require('../canvas/store');
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('migrations run twice at boot without harm, and each save is a new version', async () => {
    const me = await user();
    const co = await company();
    const a = await S.save({ userId: me, companyId: co, conversationId: 'chat-a', content: '# A\n\none', by: 'person', baseVersion: 0 });
    const b = await S.save({ userId: me, companyId: co, conversationId: 'chat-a', content: '# A\n\ntwo', by: 'agent', note: 'Shorter', baseVersion: 1 });
    expect([a.version, b.version, b.by, b.note]).toEqual([1, 2, 'agent', 'Shorter']);
    expect((await S.latest(me, 'chat-a')).content).toBe('# A\n\ntwo');
    expect((await S.version(me, 'chat-a', 1)).content).toBe('# A\n\none');
    expect((await S.versions(me, 'chat-a')).map((v) => [v.version, v.chars])).toEqual([[2, 8], [1, 8]]);
    const conv = (await pool.query('SELECT user_id, title FROM conversations WHERE id = $1', ['chat-a'])).rows[0];
    expect([String(conv.user_id), conv.title]).toEqual([String(me), 'Canvas']);
  });

  it('a stale base version is refused and nothing is saved', async () => {
    const me = await user();
    await S.save({ userId: me, conversationId: 'chat-b', content: 'one', by: 'person' });
    await expect(S.save({ userId: me, conversationId: 'chat-b', content: 'two', by: 'person', baseVersion: 0 }))
      .rejects.toMatchObject({ status: 409, code: 'canvas_changed', latest: 1 });
    expect((await S.latest(me, 'chat-b')).content).toBe('one');
  });

  it('keeps only the newest versions up to the cap and reports how many were dropped', async () => {
    process.env.CANVAS_MAX_VERSIONS = '3';
    try {
      const me = await user();
      let last;
      for (let i = 1; i <= 5; i++) last = await S.save({ userId: me, conversationId: 'chat-c', content: `v${i}`, by: 'person' });
      expect([last.version, last.dropped, last.maxVersions]).toEqual([5, 1, 3]);
      expect((await S.versions(me, 'chat-c')).map((v) => v.version)).toEqual([5, 4, 3]);
      expect(S.droppedNote(last)).toBe('Only the last 3 versions are kept, so the oldest version was removed.');
    } finally { delete process.env.CANVAS_MAX_VERSIONS; }
  });

  it('refuses a document over the size cap, with the numbers, and saves nothing', async () => {
    process.env.CANVAS_MAX_CHARS = '1000';
    try {
      const me = await user();
      await expect(S.save({ userId: me, conversationId: 'chat-d', content: 'x'.repeat(1001), by: 'person' }))
        .rejects.toMatchObject({ status: 413, code: 'canvas_too_large', limit: 1000 });
      expect(await S.latest(me, 'chat-d')).toBe(null);
    } finally { delete process.env.CANVAS_MAX_CHARS; }
  });

  it('nobody reads or writes the canvas of another person\'s chat', async () => {
    const first = await user();
    const other = await user();
    await S.save({ userId: first, conversationId: 'chat-e', content: 'mine', by: 'person' });
    expect(await S.latest(other, 'chat-e')).toBe(null);
    await expect(S.save({ userId: other, conversationId: 'chat-e', content: 'theirs', by: 'person' }))
      .rejects.toMatchObject({ status: 404 });
    expect((await S.latest(first, 'chat-e')).content).toBe('mine');
  });

  it('is deleted with the chat, with the person, and with the company', async () => {
    const a = await user();
    const b = await user();
    const co = await company();
    await S.save({ userId: a, companyId: co, conversationId: 'chat-f1', content: 'f1', by: 'person' });
    await S.save({ userId: a, companyId: null, conversationId: 'chat-f2', content: 'f2', by: 'person' });
    await S.save({ userId: b, companyId: co, conversationId: 'chat-f3', content: 'f3', by: 'person' });
    await S.save({ userId: b, companyId: null, conversationId: 'chat-f4', content: 'f4', by: 'person' });

    await require('../db/conversations').deleteConversation('chat-f1', a);
    expect(await count("SELECT COUNT(*) AS n FROM canvas_versions WHERE conversation_id = 'chat-f1'")).toBe(0);

    await pool.query('DELETE FROM users WHERE id = $1', [a]);
    expect(await count('SELECT COUNT(*) AS n FROM canvas_versions WHERE user_id = $1', [a])).toBe(0);

    await pool.query('DELETE FROM companies WHERE id = $1', [co]);
    expect(await count("SELECT COUNT(*) AS n FROM canvas_versions WHERE conversation_id = 'chat-f3'")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM canvas_versions WHERE conversation_id = 'chat-f4'")).toBe(1);
  });

  it('closing the canvas removes its versions and keeps the chat', async () => {
    const me = await user();
    await S.save({ userId: me, conversationId: 'chat-g', content: 'g', by: 'person' });
    expect(await S.remove(me, 'chat-g')).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM conversations WHERE id = 'chat-g'")).toBe(1);
  });
});
