import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// What the AI reads of a long chat is its LATEST messages (db/messages.js
// getConversationMessages `latest`, 2026-11-09), against a REAL Postgres. The
// phone's follow-ups and a Continue read the saved thread, and it was read
// from its first message, 200 deep: past 200 messages the "recent exchanges"
// were the chat's oldest, and Continue found the wrong answer. A long answer
// comes back whole.
// CI has no database, so this runs when QM_TEST_DATABASE_URL names one:
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/conversation-latest-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('a long chat\'s latest messages, against a real database', () => {
  let pool, M, endTurn, me;
  const saved = {};

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    const { STATEMENTS } = require('../migrations');
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS (users|conversations|messages) \(/.test(s)
      || /ALTER TABLE messages ADD COLUMN IF NOT EXISTS/.test(s);
    for (const s of STATEMENTS.filter(wanted)) await pool.query(s);
    M = require('../db/messages');
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id',
      ['00000000-0000-4000-9200-000000000001', 'long@x.com', 'long']);
    me = rows[0].id;
    // 130 exchanges: 260 messages, the last answer a 183-facility list.
    for (let i = 1; i <= 129; i++) await M.appendExchange('qm_long', me, `question ${i}`, `answer ${i}`);
    await M.appendExchange('qm_long', me, 'list every facility', `${'Facility line. '.repeat(10000)}183. the last one`);
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { /* closed */ }
    if (endTurn) await endTurn();
  });

  it('the first 200 are the chat\'s oldest (what the AI read before)', async () => {
    const first = await M.getConversationMessages('qm_long', 200);
    expect(first).toHaveLength(200);
    expect(first[0].content).toBe('question 1');
    expect(first[first.length - 1].content).toBe('answer 100');
  });

  it('`latest` is its last 200, oldest first, ending with the newest answer, whole', async () => {
    const latest = await M.getConversationMessages('qm_long', 200, { latest: true });
    expect(latest).toHaveLength(200);
    expect(latest[0].content).toBe('question 31');
    expect(latest[latest.length - 2].content).toBe('list every facility');
    const last = latest[latest.length - 1];
    expect(last.role).toBe('assistant');
    expect(last.content.endsWith('183. the last one')).toBe(true);
    expect(last.content.length).toBeGreaterThan(150000);
    // Positions only order the rows; they never reach the caller.
    expect(last).not.toHaveProperty('position');
  });

  it('a short chat reads the same either way', async () => {
    await M.appendExchange('qm_short', me, 'hi', 'hello');
    expect(await M.getConversationMessages('qm_short', 200, { latest: true })).toEqual(await M.getConversationMessages('qm_short', 200));
  });
});
