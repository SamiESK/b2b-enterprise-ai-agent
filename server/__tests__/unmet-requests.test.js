import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const read = (f) => readFileSync(path.join(SERVER, f), 'utf8');

const paths = { svc: require_.resolve('../aiServices'), ae: require_.resolve('../actionEngine') };
const saved = {};
let reply = '';
let AE;
const L = require_('../usageLedger');
const UM = require_('../usageMeter');
const A = require_('../llmAuth');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER = '99999999-8888-4777-8666-555555555555';
const USER_TEXT = 'draw the floor plan of ward 7 for Dr Example';
const ANSWER_TEXT = 'I cannot draw a floor plan, so here is a written description.';

beforeAll(() => {
  saved.svc = require_.cache[paths.svc];
  saved.ae = require_.cache[paths.ae];
  async function* stream() {
    yield { __modelUsed: 'Model', __modelId: 'anthropic/claude-sonnet-5.5' };
    for (let i = 0; i < reply.length; i += 7) yield reply.slice(i, i + 7);
  }
  require_.cache[paths.svc] = { id: paths.svc, filename: paths.svc, loaded: true, exports: { fastChatCompletionStream: stream, fastChatCompletionStreamWithHistory: stream } };
  delete require_.cache[paths.ae];
  AE = require_('../actionEngine');
});

afterAll(() => {
  for (const k of Object.keys(paths)) { if (saved[k]) require_.cache[paths[k]] = saved[k]; else delete require_.cache[paths[k]]; }
});

async function events(text, opts = {}, conversation = null) {
  reply = text;
  const out = [];
  const gen = conversation
    ? AE.processConversationStream('', conversation, USER_TEXT, '', opts)
    : AE.processCommandStream('', USER_TEXT, 'professional', '', opts);
  for await (const ev of AE.guardRunawayTranscript(gen)) out.push(ev);
  return out;
}

const shown = (evs) => evs.filter((e) => e.type === 'chunk').map((e) => e.content).join('');
const unmet = (evs) => evs.filter((e) => e.type === 'unmet').map((e) => e.kind);

describe('the UNMET field on the first line', () => {
  it('reads each kind the prompt names', () => {
    for (const kind of L.UNMET_KINDS) {
      expect(AE.__header._takeUnmet(`INTENT:general UNMET:${kind} PASTE:false SEARCH:none IMAGES:none`).kind).toBe(kind);
    }
    expect(L.UNMET_KINDS).toEqual(['image', 'map_or_drawing', 'diagram', 'file_conversion', 'file_edit', 'web_file', 'audio_video', 'app_action', 'data_source', 'calculation', 'other']);
  });

  it('a value that is not on the list becomes other', () => {
    expect(AE.__header._takeUnmet('INTENT:general UNMET:teleport PASTE:false').kind).toBe('other');
    expect(AE.__header._takeUnmet('INTENT:general UNMET:Image-Gen! PASTE:false').kind).toBe('other');
    expect(AE.__header._takeUnmet('INTENT:general UNMET:DIAGRAM PASTE:false').kind).toBe('diagram');
    expect(L.unmetKind('x'.repeat(500))).toBe('other');
  });

  it('none, an empty value and no field at all mean nothing happened', () => {
    expect(AE.__header._takeUnmet('INTENT:general UNMET:none PASTE:false').kind).toBeNull();
    expect(AE.__header._takeUnmet('INTENT:general UNMET: PASTE:false').kind).toBeNull();
    expect(AE.__header._takeUnmet('INTENT:general PASTE:false SEARCH:none IMAGES:none').kind).toBeNull();
    expect(AE.__header._headerRequests('INTENT:general UNMET:none PASTE:false SEARCH:none IMAGES:none').map((e) => e.type)).toEqual(['images_query']);
  });

  it('the other fields read the same wherever the field sits', () => {
    const want = [
      { type: 'unmet', kind: 'diagram' },
      { type: 'lookup', query: 'the kitchen quote' },
      { type: 'analyze', query: 'total by region' },
      { type: 'search', query: 'price of copper' },
      { type: 'images_query', query: 'copper wire' },
    ];
    const opts = { lookups: true, analysis: true };
    for (const line of [
      'INTENT:general UNMET:diagram PASTE:false LOOKUP:the kitchen quote ANALYZE:total by region SEARCH:price of copper IMAGES:copper wire',
      'INTENT:general PASTE:false LOOKUP:the kitchen quote UNMET:diagram ANALYZE:total by region SEARCH:price of copper IMAGES:copper wire',
      'INTENT:general PASTE:false LOOKUP:the kitchen quote ANALYZE:total by region SEARCH:price of copper UNMET:diagram IMAGES:copper wire',
      'INTENT:general PASTE:false LOOKUP:the kitchen quote ANALYZE:total by region SEARCH:price of copper IMAGES:copper wire UNMET:diagram',
    ]) expect(AE.__header._headerRequests(line, opts), line).toEqual(want);
  });

  it('a streamed answer gives the kind as its own event and never as text', async () => {
    for (const conv of [null, [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }]]) {
      const evs = await events(`INTENT:general UNMET:map_or_drawing PASTE:false SEARCH:none IMAGES:none\n${ANSWER_TEXT}`, {}, conv);
      expect(unmet(evs)).toEqual(['map_or_drawing']);
      expect(shown(evs)).toBe(ANSWER_TEXT);
      expect(JSON.stringify(evs.filter((e) => e.type !== 'unmet'))).not.toMatch(/UNMET|map_or_drawing/);
      expect(evs.find((e) => e.type === 'intent')).toEqual({ type: 'intent', intent: 'general', paste: false });
    }
  });

  it('a first line with nothing after it is read the same way', async () => {
    for (const conv of [null, [{ role: 'user', content: 'hello' }]]) {
      const evs = await events('INTENT:general UNMET:audio_video PASTE:false SEARCH:none IMAGES:none', {}, conv);
      expect(unmet(evs)).toEqual(['audio_video']);
      expect(shown(evs)).toBe('');
    }
  });

  it('an answer without the field, or with none, gives no event', async () => {
    expect(unmet(await events(`INTENT:explain PASTE:false SEARCH:none IMAGES:none\nAn answer.`))).toEqual([]);
    const evs = await events(`INTENT:explain UNMET:none PASTE:false SEARCH:none IMAGES:none\nAn answer.`);
    expect(unmet(evs)).toEqual([]);
    expect(shown(evs)).toBe('An answer.');
  });

  it('every prompt carries the rule once, with the same kinds the server accepts', () => {
    const P = AE.__prompt;
    expect(P.UNMET_RULES).toContain(`Kinds: ${L.UNMET_KINDS.join(', ')}.`);
    for (const p of [P.COMBINED_SYSTEM_PROMPT, P.COMBINED_SYSTEM_PROMPT_LOOKUPS, P.COMBINED_SYSTEM_PROMPT_ANALYSIS, P.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS]) {
      expect(p.split('UNMET field:').length).toBe(2);
    }
    expect(P.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS).toContain('INTENT:general UNMET:diagram PASTE:false ANALYZE:none LOOKUP:none SEARCH:none IMAGES:none');
    expect(P.UNMET_RULES.length).toBeLessThan(600);
  });
});

describe('what the server keeps', () => {
  let db;
  const fakeDb = () => {
    const seen = [];
    return { seen, async query(sql, params) { seen.push({ sql, params: params || [] }); return { rows: [], rowCount: 0 }; } };
  };
  const auth = () => ({ companyId: COMPANY, owner: 'company', keys: {} });

  beforeEach(() => { db = fakeDb(); L._reset(db); });
  afterAll(() => L._reset());

  it('one row per event: time, request, company, person, feature and kind, and nothing else', async () => {
    await A.runWithLlmAuth(auth(), async () => {
      UM.startTxn({ label: 'command', userId: USER });
      L.recordUnmet({ kind: 'diagram' });
    });
    await L.flush();
    const q = db.seen.filter((x) => x.sql.startsWith('INSERT INTO usage_unmet '));
    expect(q.length).toBe(1);
    expect(q[0].sql).toBe('INSERT INTO usage_unmet (created_at, request_id, company_id, user_id, feature, kind) VALUES ($1, $2, $3, $4, $5, $6)');
    const [at, requestId, company, user, , kind] = q[0].params;
    expect(at).toBeInstanceOf(Date);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect([company, user, kind]).toEqual([COMPANY, USER, 'diagram']);
  });

  it('nothing is recorded for none, an empty value or no value', async () => {
    for (const kind of ['none', 'NONE', '', null, undefined]) L.recordUnmet({ kind });
    L.recordUnmet();
    expect(L._state.unmet).toEqual([]);
    await L.flush();
    expect(db.seen).toEqual([]);
  });

  it('text handed in by mistake is not stored: the row has no place for it and the kind is one of the list', async () => {
    L.recordUnmet({ kind: USER_TEXT, command: USER_TEXT, answer: ANSWER_TEXT, text: USER_TEXT, userId: USER, companyId: COMPANY });
    await L.flush();
    const all = JSON.stringify(db.seen);
    expect(all).not.toContain(USER_TEXT);
    expect(all).not.toContain(ANSWER_TEXT);
    expect(db.seen[0].params[5]).toBe('other');
  });

  it('the table has no column that could hold text from a chat', () => {
    const mig = read('migrations.js');
    const table = mig.slice(mig.indexOf('CREATE TABLE IF NOT EXISTS usage_unmet'), mig.indexOf('ALTER TABLE usage_unmet ENABLE ROW LEVEL SECURITY'));
    const cols = [...table.matchAll(/^\s{4}([a-z_]+)\s+([A-Z]+)/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(cols).toEqual(['id BIGSERIAL', 'created_at TIMESTAMPTZ', 'request_id UUID', 'company_id UUID', 'user_id UUID', 'feature TEXT', 'kind TEXT']);
    expect(table).toContain(`CHECK (kind ~ '^[a-z_]{1,40}$')`);
    expect(L.UNMET_COLS).toEqual(['created_at', 'request_id', 'company_id', 'user_id', 'feature', 'kind']);
    expect(mig).not.toMatch(/ALTER TABLE usage_unmet (ADD|ALTER)/);
  });

  it('nothing is recorded when the usage ledger is turned off on the server', async () => {
    L._state.enabled = false;
    L.recordUnmet({ kind: 'image' });
    expect(L._state.unmet).toEqual([]);
    L._state.enabled = true;
  });

  it('deleting a person or a company deletes their rows; wiping all data unlinks the person', async () => {
    L.recordUnmet({ kind: 'image', userId: USER, companyId: COMPANY });
    await L.unlinkUser(USER, { person: true, db });
    expect(L._state.unmet.map((r) => r.user_id)).toEqual([null]);
    L.recordUnmet({ kind: 'image', userId: USER, companyId: COMPANY });
    await L.forgetUser(USER, { db });
    expect(L._state.unmet.length).toBe(1);
    await L.forgetCompany(COMPANY, { db });
    expect(L._state.unmet).toEqual([]);
    const sql = db.seen.map((q) => q.sql).filter((s) => s.includes('usage_unmet'));
    expect(sql).toEqual([
      'UPDATE usage_unmet SET user_id = NULL WHERE user_id = $1',
      'DELETE FROM usage_unmet WHERE user_id = $1',
      'DELETE FROM usage_unmet WHERE company_id = $1',
    ]);
  });

  it('rows older than the ledger keeps are deleted with the rest', () => {
    const src = read('usageLedger.js');
    const roll = src.slice(src.indexOf('async function rollUp'), src.indexOf('async function secret'));
    expect(roll).toContain(`await client.query('DELETE FROM usage_unmet WHERE created_at < $1', [at]);`);
    expect(roll.indexOf('DELETE FROM usage_unmet')).toBeLessThan(roll.indexOf(`'COMMIT'`));
  });
});

describe('the request flow', () => {
  const ai = read('routes/ai.js');

  it('takes the event out of the stream before anything is written to the app', () => {
    const loop = ai.slice(ai.indexOf('for await (const event of stream) {'), ai.indexOf('[TIMING] stream complete'));
    const take = loop.indexOf(`if (event.type === 'unmet') { _unmet = event.kind; continue; }`);
    expect(take).toBeGreaterThan(0);
    expect(take).toBeLessThan(loop.indexOf('res.write('));
    expect(loop).toContain(`if (event.type === 'intent') _unmet = null;`);
  });

  it('records the kind once, after the answer, and hands over nothing but the kind', () => {
    expect(ai.split('recordUnmet(').length).toBe(2);
    expect(ai).toContain(`if (_unmet) require('../usageLedger').recordUnmet({ kind: _unmet });`);
    expect(ai.indexOf('recordUnmet(')).toBeGreaterThan(ai.indexOf('[TIMING] stream complete'));
  });
});
