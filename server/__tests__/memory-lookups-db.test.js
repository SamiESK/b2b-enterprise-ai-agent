import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');
const DIMS = 4;
const ENV = { EMBEDDINGS_PROVIDER: 'tei', EMBEDDINGS_DIMS: String(DIMS) };

function vecOf(text) {
  const v = [0, 0, 0, 0];
  for (let i = 0; i < text.length; i++) v[i % DIMS] += text.charCodeAt(i) * (i + 1);
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

describe.skipIf(!URL_)('figures read from data sources stay out of later chats, against a real database', () => {
  let pool, M, Msg, endTurn;
  const saved = {};
  const seen = [];
  const systems = [];

  async function newUser(n) {
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email) VALUES ($1, $2) RETURNING id',
      [`00000000-0000-4000-8000-00000000000${n}`, `u${n}@x.example`]);
    return rows[0].id;
  }
  const conv = (id, userId) => pool.query('INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, $3)', [id, userId, 'Chat']);
  const contents = async (userId) => (await pool.query(
    'SELECT memory_type, content FROM user_memory WHERE user_id = $1 ORDER BY created_at', [userId])).rows;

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

    const { PROMPTS } = require('../config');
    const AI = require('../aiServices');
    AI.getBatchEmbeddings = async (texts) => texts.map(vecOf);
    AI.getEmbedding = async (text) => vecOf(String(text));
    require('../llmClient').backgroundCompletion = async (system, content) => {
      if (system.startsWith(PROMPTS.combinedExtraction)) {
        systems.push(system);
        seen.push(content);
        const facts = [];
        if (/124/.test(content)) facts.push('The fleet has 124 vehicles.');
        if (/short answers/.test(content)) facts.push('User wants short answers with the key number first.');
        const narrative = /124/.test(content)
          ? 'User asked about the fleet size, and the lookup put the fleet at 124 vehicles.'
          : 'User asked about the fleet size and wanted the current count of vehicles.';
        return JSON.stringify({ facts, narrative, preferences: [], open_loops: [], resolved_loops: [] });
      }
      if (system.startsWith(PROMPTS.conversationSummary)) {
        systems.push(system);
        seen.push(content);
        return /124/.test(content)
          ? 'User checked the fleet size over a few questions, and the fleet stood at 124 vehicles.'
          : 'User checked the fleet size over a few questions and asked for the current count each time.';
      }
      return '[]';
    };
    M = require('../memory');
    Msg = require('../db/messages');
  }, WAIT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('an answer read from data sources gives the memory step no figures to keep', async () => {
    const me = await newUser(1);
    await conv('qm_fleet', me);
    seen.length = 0;
    await M.extractAndSaveMemories(me, 'qm_fleet', 'how many vehicles are in the fleet?', 'The fleet has 124 vehicles right now.', 1, '', { dataLookup: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toMatch(/124/);
    expect(seen[0]).toMatch(/how many vehicles are in the fleet\?/);
    const rows = await contents(me);
    expect(rows.map((r) => r.content).join(' ')).not.toMatch(/124/);
    expect(rows.some((r) => r.memory_type === 'narrative')).toBe(true);
  });

  it('what the user says about themselves in that exchange is still kept', async () => {
    const me = await newUser(2);
    await conv('qm_pref', me);
    await M.extractAndSaveMemories(me, 'qm_pref', 'I like short answers. How many vehicles are in the fleet?', 'The fleet has 124 vehicles.', 1, '', { dataLookup: true });
    const facts = (await contents(me)).filter((r) => r.memory_type === 'fact').map((r) => r.content);
    expect(facts).toEqual(['User wants short answers with the key number first.']);
  });

  it('an exchange without a data source lookup is kept as before', async () => {
    const me = await newUser(3);
    await conv('qm_plain', me);
    await M.extractAndSaveMemories(me, 'qm_plain', 'I like short answers.', 'Noted, I will keep them short. Your fleet has 124 vehicles.', 1, '');
    const all = (await contents(me)).map((r) => r.content).join(' ');
    expect(all).toMatch(/User wants short answers/);
    expect(all).toMatch(/124/);
  });

  it('the conversation summary leaves out answers read from data sources', async () => {
    const me = await newUser(4);
    await Msg.appendExchange('qm_sum', me, 'how many vehicles are in the fleet?', 'The fleet has 124 vehicles.', null, null, null, null, { dataLookup: true });
    await Msg.appendExchange('qm_sum', me, 'thanks, and how should I plan the week?', 'Start with the inspections.');
    const msgs = await Msg.getConversationMessages('qm_sum');
    expect(msgs[1].dataLookup).toBe(true);
    expect(msgs[3].dataLookup).toBeUndefined();
    seen.length = 0;
    systems.length = 0;
    await M.extractAndSaveConversationSummary(me, 'qm_sum', msgs, { dataSources: true });
    expect(seen).toHaveLength(1);
    expect(systems[0]).toMatch(/Never record what a lookup in the company's data sources returned/);
    expect(seen[0]).not.toMatch(/124/);
    expect(seen[0]).toMatch(/Start with the inspections/);
    expect((await contents(me)).map((r) => r.content).join(' ')).not.toMatch(/124/);
  });

  it('a long task answer added to a chat is marked as read from data sources', async () => {
    const me = await newUser(5);
    await Msg.appendExchange('qm_job', me, 'count every trip this year', 'Started a long task.');
    await Msg.appendAssistant('qm_job', me, 'There were 5,210 trips.', { dataLookup: true });
    const msgs = await Msg.getConversationMessages('qm_job');
    expect(msgs[2].dataLookup).toBe(true);
    expect(msgs[1].dataLookup).toBeUndefined();
  });

  it('a desktop re-save of the chat keeps the mark', async () => {
    const me = await newUser(6);
    await Msg.appendExchange('qm_resave', me, 'how many vehicles are in the fleet?', 'The fleet has 124 vehicles.', null, null, null, null, { dataLookup: true });
    const C = require('../db/conversations');
    const listed = (await C.fetchConversations(me)).find((c) => c.id === 'qm_resave');
    expect(listed.messages[1].dataLookup).toBe(true);
    await C.saveConversation(me, { ...listed, messages: [...listed.messages, { role: 'user', content: 'and next week?' }, { role: 'assistant', content: 'I will check again.' }] });
    let msgs = await Msg.getConversationMessages('qm_resave');
    expect(msgs.map((m) => !!m.dataLookup)).toEqual([false, true, false, false]);
    await C.saveConversation(me, { id: 'qm_resave', title: 'Chat', messages: msgs.map(({ role, content }) => ({ role, content })) });
    msgs = await Msg.getConversationMessages('qm_resave');
    expect(msgs.map((m) => !!m.dataLookup)).toEqual([false, true, false, false]);
  });

  it('a user without data sources gets the memory prompts unchanged', async () => {
    const me = await newUser(7);
    await conv('qm_nosrc', me);
    systems.length = 0;
    await M.extractAndSaveMemories(me, 'qm_nosrc', 'I like short answers.', 'Noted.', 1, '');
    expect(systems).toEqual([require('../config').PROMPTS.combinedExtraction]);
    systems.length = 0;
    await M.extractAndSaveMemories(me, 'qm_nosrc', 'I like short answers.', 'Noted.', 2, '', { dataSources: true });
    expect(systems[0]).toMatch(/Never record what a lookup in the company's data sources returned/);
  });
});
