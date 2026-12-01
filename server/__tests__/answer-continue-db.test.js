import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

// The rest of an answer joins that answer in the saved conversation
// (db/messages.js appendToLastAnswer, 2026-11-09), against a REAL Postgres:
// only the owner's conversation, only its LAST answer, and only when that
// answer ends the way the client's copy does (a Continue clicked before the
// first half was saved must not land on the answer before it).
// CI has no database, so this runs when QM_TEST_DATABASE_URL names one:
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/answer-continue-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('the rest of an answer, saved with it, against a real database', () => {
  let pool, M, endTurn;
  const saved = {};
  let seq = 0;
  async function user(email) {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id',
      [`00000000-0000-4000-9100-${String(seq).padStart(12, '0')}`, email, email.split('@')[0]]);
    return rows[0].id;
  }
  const lastAnswer = async (conv) => (await pool.query(
    "SELECT content FROM messages WHERE conversation_id = $1 AND role = 'assistant' ORDER BY position DESC LIMIT 1", [conv])).rows[0].content;
  const count = async (conv) => Number((await pool.query('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = $1', [conv])).rows[0].n);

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
  }, WAIT_MS + 60000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { /* closed */ }
    if (endTurn) await endTurn();
  });

  const CUT = 'The rollout has three phases. The first is hiring, the second is the most impor';

  it('joins the last answer, as one message: no "go on" message, nothing new in the thread', async () => {
    const me = await user('me@x.com');
    await M.appendExchange('qm_a', me, 'how do we roll out?', 'Earlier answer.');
    await M.appendExchange('qm_a', me, 'write the full plan', CUT);
    expect(await count('qm_a')).toBe(4);
    expect(await M.appendToLastAnswer('qm_a', me, 'tant, and it touches billing.', { expectTail: CUT })).toBe(true);
    expect(await lastAnswer('qm_a')).toBe(`${CUT}tant, and it touches billing.`);
    expect(await count('qm_a')).toBe(4);
    // The answer before it is untouched.
    const first = (await pool.query("SELECT content FROM messages WHERE conversation_id = 'qm_a' AND role = 'assistant' ORDER BY position ASC LIMIT 1")).rows[0].content;
    expect(first).toBe('Earlier answer.');
  });

  it('a client copy that ends differently (the first half not saved yet) lands nowhere', async () => {
    const me = await user('me2@x.com');
    await M.appendExchange('qm_b', me, 'q', 'An older, shorter answer.');
    expect(await M.appendToLastAnswer('qm_b', me, 'tant.', { expectTail: CUT })).toBe(false);
    expect(await lastAnswer('qm_b')).toBe('An older, shorter answer.');
  });

  it('trailing spaces and line breaks on either copy do not matter', async () => {
    const me = await user('me3@x.com');
    await M.appendExchange('qm_c', me, 'q', `${CUT}\n`);
    expect(await M.appendToLastAnswer('qm_c', me, 'tant.', { expectTail: `${CUT}  \n\n` })).toBe(true);
    expect(await lastAnswer('qm_c')).toBe(`${CUT}\ntant.`);
  });

  it('read from the saved conversation itself (the phone), no tail to compare: it joins', async () => {
    const me = await user('me4@x.com');
    await M.appendExchange('qm_d', me, 'q', CUT);
    expect(await M.appendToLastAnswer('qm_d', me, 'tant.')).toBe(true);
    expect(await lastAnswer('qm_d')).toBe(`${CUT}tant.`);
  });

  it('never someone else\'s conversation, and never one that is not there', async () => {
    const owner = await user('owner@x.com');
    const other = await user('other@x.com');
    await M.appendExchange('qm_e', owner, 'q', CUT);
    expect(await M.appendToLastAnswer('qm_e', other, 'stolen', { expectTail: CUT })).toBe(false);
    expect(await M.appendToLastAnswer('qm_e', other, 'stolen')).toBe(false);
    expect(await lastAnswer('qm_e')).toBe(CUT);
    expect(await M.appendToLastAnswer('qm_none', owner, 'x')).toBe(false);
    expect(await M.appendToLastAnswer('qm_e', owner, '')).toBe(false);
  });
});
