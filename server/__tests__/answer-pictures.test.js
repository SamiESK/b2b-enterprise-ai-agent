import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(SERVER, p), 'utf8');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';

function fakeDb() {
  const rows = [];
  let seq = 0;
  const calls = [];
  return {
    rows, calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/^\s*INSERT INTO generated_files/.test(sql)) {
        seq += 1;
        const id = `${String(seq).padStart(8, '0')}-0000-4000-8000-000000000000`;
        rows.push({ id, user_id: params[0], spec_key: params[1], filename: params[2], mime: params[3], size: params[4], bytes: params[5], age: 0 });
        return { rows: [{ id }] };
      }
      if (/^\s*SELECT id, filename, mime, bytes FROM generated_files/.test(sql)) {
        return { rows: rows.filter((r) => r.id === params[0] && r.user_id === params[1] && r.age < params[2]) };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

describe('the picture event', () => {
  const P = require('../answerPictures');

  it('one event per picture: an id, a name, a type and a size, never the bytes', async () => {
    const events = [];
    let n = 0;
    const keep = async (userId, f) => ({ id: n++ ? ID_B : ID_A, name: f.name, mime: f.mime, size: f.buffer.length });
    const shown = await P.send([{ name: 'by_region.png', buffer: PNG }, { name: 'trend.png', buffer: PNG }], { userId: 'u1', write: (e) => events.push(e), keep });
    expect(events).toEqual([
      { type: 'picture', picture: { id: ID_A, name: 'by_region.png', mime: 'image/png', size: PNG.length, kind: 'chart' } },
      { type: 'picture', picture: { id: ID_B, name: 'trend.png', mime: 'image/png', size: PNG.length, kind: 'chart' } },
    ]);
    expect(shown).toEqual(events.map((e) => e.picture));
    expect(JSON.stringify(events)).not.toContain(PNG.toString('base64'));
  });

  it('a picture from another tool goes down the same path with its own kind, type and description', async () => {
    const events = [];
    const keep = async (userId, f) => ({ id: ID_A, name: f.name, mime: f.mime, size: f.buffer.length });
    await P.send([{ name: 'logo.webp', mime: 'image/webp', kind: 'made', alt: 'A blue logo', buffer: PNG }], { userId: 'u1', write: (e) => events.push(e), keep });
    expect(events[0].picture).toEqual({ id: ID_A, name: 'logo.webp', mime: 'image/webp', size: PNG.length, kind: 'made', alt: 'A blue logo' });
  });

  it('a picture that could not be kept is not announced, and an empty one is skipped', async () => {
    const events = [];
    const shown = await P.send([{ name: 'a.png', buffer: PNG }, { name: 'empty.png', buffer: Buffer.alloc(0) }, null], { userId: 'u1', write: (e) => events.push(e), keep: async () => null });
    expect([events, shown]).toEqual([[], []]);
  });

  it('what is saved with the answer is the same small record', () => {
    expect(P.forHistory([{ id: ID_A, name: 'a.png', mime: 'image/png', size: 12, kind: 'chart', base64: 'AAAA' }, { name: 'no id' }, null]))
      .toEqual([{ id: ID_A, name: 'a.png', mime: 'image/png', size: 12, kind: 'chart' }]);
    expect(P.forHistory(null)).toEqual([]);
  });
});

describe('a kept picture is fetched only by the user it belongs to', () => {
  const F = require('../generatedFiles');

  it('kept with an id; its user gets the very bytes back', async () => {
    const db = fakeDb();
    const kept = await F.keepPicture('user-1', { name: 'by_region.png', mime: 'image/png', buffer: PNG }, { db });
    expect(kept).toEqual({ id: db.rows[0].id, name: 'by_region.png', mime: 'image/png', size: PNG.length });
    const f = await F.fetchOwn('user-1', kept.id, { db });
    expect([f.id, f.filename, f.mime, f.buffer.equals(PNG)]).toEqual([kept.id, 'by_region.png', 'image/png', true]);
  });

  it('another user gets nothing for the same id', async () => {
    const db = fakeDb();
    const kept = await F.keepPicture('user-1', { name: 'a.png', buffer: PNG }, { db });
    expect(await F.fetchOwn('user-2', kept.id, { db })).toBe(null);
    const q = db.calls[db.calls.length - 1];
    expect(q.sql).toMatch(/WHERE id = \$1 AND user_id = \$2/);
    expect(q.params.slice(0, 2)).toEqual([kept.id, 'user-2']);
  });

  it('after the keep time it is gone', async () => {
    const db = fakeDb();
    const kept = await F.keepPicture('user-1', { name: 'a.png', buffer: PNG }, { db });
    db.rows[0].age = F.KEEP_HOURS + 1;
    expect(await F.fetchOwn('user-1', kept.id, { db })).toBe(null);
    expect(db.calls[db.calls.length - 1].sql).toMatch(/created_at > NOW\(\) - make_interval\(hours => \$3\)/);
  });

  it('no user, or an id that is not an id: no query is made', async () => {
    const db = fakeDb();
    expect(await F.fetchOwn(null, ID_A, { db })).toBe(null);
    expect(await F.fetchOwn('user-1', "x' OR 1=1 --", { db })).toBe(null);
    expect(await F.fetchOwn('user-1', undefined, { db })).toBe(null);
    expect(db.calls).toEqual([]);
  });

  it('nothing to keep: no row and no id', async () => {
    const db = fakeDb();
    expect(await F.keepPicture('user-1', { name: 'a.png', buffer: Buffer.alloc(0) }, { db })).toBe(null);
    expect(await F.keepPicture(null, { name: 'a.png', buffer: PNG }, { db })).toBe(null);
    expect(db.calls).toEqual([]);
  });
});

describe('GET /api/files/generated/:id', () => {
  let server, base;
  const stubbed = [];
  const db = fakeDb();
  let keptId;

  function stub(rel, exports) {
    const file = require.resolve(rel);
    stubbed.push([file, require.cache[file]]);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  }

  beforeAll(async () => {
    const F = require('../generatedFiles');
    keptId = (await F.keepPicture('user-1', { name: 'by_region.png', buffer: PNG }, { db })).id;
    stub('../middleware/authenticate', (req, res, next) => {
      const who = req.headers['x-test-user'];
      if (!who) return res.status(401).json({ error: 'Sign in first' });
      req.user = { sub: who };
      next();
    });
    stub('../conversationSync', { upsertUser: async (sub) => sub });
    stub('../logger', { error() {}, warn() {}, info() {} });
    stub('../generatedFiles', { ...F, fetchOwn: (userId, id) => F.fetchOwn(userId, id, { db }) });
    delete require.cache[require.resolve('../routes/files')];
    const express = require('express');
    const app = express();
    app.use('/api/files', require('../routes/files'));
    await new Promise((ok) => { server = app.listen(0, '127.0.0.1', ok); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    for (const [file, was] of stubbed) { if (was) require.cache[file] = was; else delete require.cache[file]; }
    delete require.cache[require.resolve('../routes/files')];
    await new Promise((ok) => server.close(ok));
  });

  const get = async (id, user) => {
    const r = await fetch(`${base}/api/files/generated/${id}`, { headers: user ? { 'x-test-user': user } : {} });
    return { status: r.status, body: await r.json(), cache: r.headers.get('cache-control') };
  };

  it('the user it belongs to gets the picture', async () => {
    const r = await get(keptId, 'user-1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: keptId, filename: 'by_region.png', mime: 'image/png', size: PNG.length, base64: PNG.toString('base64') });
    expect(r.cache).toBe('private, no-store');
  });

  it('another signed-in user gets "no longer kept", not the picture', async () => {
    const r = await get(keptId, 'user-2');
    expect([r.status, r.body.code, r.body.base64]).toEqual([404, 'file_gone', undefined]);
  });

  it('nobody signed in gets nothing', async () => {
    const r = await get(keptId, null);
    expect([r.status, r.body.base64]).toEqual([401, undefined]);
  });

  it('an unknown id is "no longer kept"', async () => {
    const r = await get(ID_B, 'user-1');
    expect([r.status, r.body.code]).toEqual([404, 'file_gone']);
  });

  it('is mounted for signed-in users only', () => {
    expect(read('index.js')).toContain("app.use('/api/files',         apiLimiter,  filesRouter);");
    expect(read('routes/files.js')).toContain('router.use(authenticate);');
  });
});

describe('pictures saved with the answer, and read back with the chat', () => {
  const stubbed = [];
  const queries = [];
  let M;
  let rowsToReturn = [];

  beforeAll(() => {
    const file = require.resolve('../db');
    stubbed.push([file, require.cache[file]]);
    require.cache[file] = { id: file, filename: file, loaded: true, exports: { pool: { query: async (sql, params) => { queries.push({ sql, params }); return { rows: rowsToReturn }; } } } };
    delete require.cache[require.resolve('../db/messages')];
    M = require('../db/messages');
  });

  afterAll(() => {
    for (const [file, was] of stubbed) { if (was) require.cache[file] = was; else delete require.cache[file]; }
    delete require.cache[require.resolve('../db/messages')];
  });

  it('saved on the last answer of that user\'s chat, as small records', async () => {
    rowsToReturn = [{ id: 'm1' }];
    const ok = await M.setLastAnswerPictures('conv-1', 'user-1', [{ id: ID_A, name: 'a.png', mime: 'image/png', size: 9, kind: 'chart', base64: 'AAAA' }]);
    const q = queries[queries.length - 1];
    expect(ok).toBe(true);
    expect(q.sql).toMatch(/UPDATE messages m SET pictures = \$3::jsonb/);
    expect(q.sql).toMatch(/c\.user_id = \$2 AND m2\.role = 'assistant'/);
    expect(q.params.slice(0, 2)).toEqual(['conv-1', 'user-1']);
    expect(JSON.parse(q.params[2])).toEqual([{ id: ID_A, name: 'a.png', mime: 'image/png', size: 9, kind: 'chart' }]);
  });

  it('nothing to save: no query', async () => {
    const before = queries.length;
    expect(await M.setLastAnswerPictures('conv-1', 'user-1', [])).toBe(false);
    expect(await M.setLastAnswerPictures('conv-1', null, [{ id: ID_A }])).toBe(false);
    expect(queries.length).toBe(before);
  });

  it('a reopened chat gets them back on the answer; an answer without pictures has no such field', async () => {
    const pics = [{ id: ID_A, name: 'a.png', mime: 'image/png', size: 9, kind: 'chart' }];
    rowsToReturn = [
      { role: 'user', content: 'chart my sales', images: null, sources: null, pictures: null, created_at: new Date(0) },
      { role: 'assistant', content: 'Here it is.', images: null, sources: null, pictures: pics, created_at: new Date(0) },
      { role: 'assistant', content: 'An older answer.', images: [{ imageUrl: 'https://example.com/a.jpg' }], sources: null, pictures: null, created_at: new Date(0) },
    ];
    const msgs = await M.getConversationMessages('conv-1');
    expect(queries[queries.length - 1].sql).toMatch(/images, sources, pictures, created_at FROM messages/);
    expect(msgs[1].pictures).toEqual(pics);
    expect('pictures' in msgs[0]).toBe(false);
    expect('pictures' in msgs[2]).toBe(false);
    expect(msgs[2].images).toEqual([{ imageUrl: 'https://example.com/a.jpg' }]);
    await M.getConversationMessages('conv-1', 50, { latest: true });
    expect(queries[queries.length - 1].sql).toMatch(/images, sources, pictures, created_at, position FROM messages/);
  });

  it('the column is its own, so image search results are stored as before', () => {
    const { STATEMENTS } = require('../migrations');
    expect(STATEMENTS).toContain('ALTER TABLE messages ADD COLUMN IF NOT EXISTS pictures JSONB');
    expect(STATEMENTS).toContain('ALTER TABLE messages ADD COLUMN IF NOT EXISTS images JSONB');
  });
});

describe('a chat the app uploads or lists keeps its pictures', () => {
  const CONVS = read('db/conversations.js');

  it('an uploaded chat stores each answer\'s pictures as small records', () => {
    expect(CONVS).toContain("const pictures = m.role === 'assistant' ? forHistory(m.pictures) : [];");
    expect(CONVS).toContain('INSERT INTO messages (conversation_id, role, content, position, pictures, data_lookup) VALUES');
  });

  it('the chat list returns them with the answer', () => {
    expect(CONVS).toContain('SELECT conversation_id, role, content, position, pictures, created_at');
    expect(CONVS).toContain('...(Array.isArray(m.pictures) && m.pictures.length ? { pictures: m.pictures } : {}),');
  });

  it('the app asks for a picture with the signed-in request and tells "gone" from "unreachable"', () => {
    const API = read('apiClient.js');
    expect(API).toContain("await request('GET', `/api/files/generated/${encodeURIComponent(String(id || ''))}`, undefined, { timeoutMs: 30000 });");
    expect(API).toContain('return { ok: false, gone: !!(e && e.statusCode === 404), error: e && e.message };');
  });
});

describe('the command route', () => {
  const AI = read('routes/ai.js');
  const block = AI.slice(AI.indexOf('if (_analysisCharts.length && !clientGone) {'), AI.indexOf('if (!_made.action && _emailAsked) {'));

  it('sends the pictures first, then the file older apps show', () => {
    const pics = block.indexOf("require('../answerPictures').send(_analysisCharts, { userId, write:");
    const file = block.indexOf("type: 'file_ready', file: _chartsFile");
    expect(pics).toBeGreaterThan(-1);
    expect(file).toBeGreaterThan(pics);
  });

  it('marks that file with the picture ids only when every chart was sent as a picture', () => {
    expect(block).toContain('if (_shownPictures.length === _analysisCharts.length) _chartsFile.pictureIds = _shownPictures.map((p) => p.id);');
  });

  it('saves them with the answer, and image search results stay where they were', () => {
    expect(AI).toContain('setLastAnswerPictures(activeConvId, userId, _shownPictures)');
    expect(AI).toMatch(/appendExchange\([^)]*_shownImages, _sources, \{ dataLookup: _dataLookup \}\)/);
    expect(AI).toContain("res.write(`data: ${JSON.stringify({ type: 'images', images })}\\n\\n`);");
  });
});
