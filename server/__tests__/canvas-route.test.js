import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const express = require('express');
const { build } = require('../routes/canvas');

const CO = '22222222-2222-4222-8222-222222222222';
let featureOn = true;
let company = { id: CO };
let kept = null;
let docs = [];
const keptFiles = [];

const store = {
  limits: () => ({ maxChars: 1000, maxVersions: 3 }),
  droppedNote: require('../canvas/store').droppedNote,
  latest: async (u, c) => docs.filter((d) => d.u === u && d.c === c).slice(-1)[0] || null,
  versions: async (u, c) => docs.filter((d) => d.u === u && d.c === c).map(({ content, ...d }) => ({ ...d, chars: content.length })).reverse(),
  version: async (u, c, v) => docs.find((d) => d.u === u && d.c === c && d.version === v) || null,
  save: async (row) => {
    if (row.content.length > 1000) throw Object.assign(new Error('The document has too many characters. Nothing was saved.'), { status: 413, code: 'canvas_too_large', limit: 1000 });
    const mine = docs.filter((d) => d.c === row.conversationId);
    const cur = mine.length ? mine[mine.length - 1].version : 0;
    if (row.baseVersion != null && row.baseVersion !== cur) throw Object.assign(new Error('The document changed since you opened it.'), { status: 409, code: 'canvas_changed', latest: cur });
    const d = { u: row.userId, c: row.conversationId, version: cur + 1, content: row.content, by: row.by, note: row.note };
    docs.push(d);
    const before = docs.length;
    docs = docs.filter((x) => x.c !== row.conversationId || x.version > d.version - 3);
    return { ...d, dropped: before - docs.length, maxVersions: 3 };
  },
  remove: async (u, c) => { const n = docs.length; docs = docs.filter((d) => !(d.u === u && d.c === c)); return n - docs.length; },
};

let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/canvas', build({
    authenticate: (req, _res, next) => { req.user = { sub: 's' }; req.company = company; next(); },
    userIdOf: async () => 'u1',
    features: { isOn: async (_id, f) => f === 'canvas' && featureOn, offBody: require('../companyFeatures').offBody },
    store,
    generatedFiles: { KEEP_HOURS: 24, find: async () => kept, keep: async (...a) => { keptFiles.push(a); return true; } },
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/canvas`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { featureOn = true; company = { id: CO }; kept = null; docs = []; keptFiles.length = 0; });

const call = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};

describe('canvas routes', () => {
  it('status says off when the switch is off or the person has no company, and on with the limits', async () => {
    featureOn = false;
    expect((await call('GET', '/status')).body).toEqual({ on: false });
    featureOn = true;
    company = null;
    expect((await call('GET', '/status')).body).toEqual({ on: false });
    company = { id: CO };
    expect((await call('GET', '/status')).body).toEqual({ on: true, limits: { maxChars: 1000, maxVersions: 3 } });
  });

  it('every document route is refused while the switch is off', async () => {
    featureOn = false;
    for (const [m, p] of [['GET', '/c1'], ['POST', '/c1'], ['POST', '/c1/restore'], ['POST', '/c1/export'], ['POST', '/c1/from-file'], ['DELETE', '/c1']]) {
      const r = await call(m, p, m === 'GET' || m === 'DELETE' ? undefined : { content: 'x' });
      expect([m, p, r.status, r.body.code, r.body.feature]).toEqual([m, p, 403, 'feature_off', 'canvas']);
    }
    expect(docs).toEqual([]);
  });

  it('an edit by the person saves a new version; a stale edit is refused with the latest version', async () => {
    expect((await call('GET', '/c1')).body.document).toBe(null);
    const a = await call('POST', '/c1', { content: '# A\r\n\r\nfirst', baseVersion: 0 });
    expect(a.status).toBe(201);
    expect(a.body.document).toMatchObject({ version: 1, content: '# A\n\nfirst', by: 'person' });
    const b = await call('POST', '/c1', { content: '# A\n\nsecond', baseVersion: 1 });
    expect(b.body.document.version).toBe(2);
    const stale = await call('POST', '/c1', { content: '# A\n\nthird', baseVersion: 1 });
    expect(stale).toMatchObject({ status: 409, body: { code: 'canvas_changed', latest: 2 } });
    const got = (await call('GET', '/c1')).body;
    expect(got.document.content).toBe('# A\n\nsecond');
    expect(got.versions.map((v) => v.version)).toEqual([2, 1]);
  });

  it('too large a document is refused with the limit, nothing saved', async () => {
    const r = await call('POST', '/c1', { content: 'x'.repeat(1001) });
    expect(r).toMatchObject({ status: 413, body: { code: 'canvas_too_large', limit: 1000 } });
    expect(docs).toEqual([]);
  });

  it('steps back to an earlier version as a new version, and says when old versions were dropped', async () => {
    await call('POST', '/c1', { content: 'one' });
    await call('POST', '/c1', { content: 'two' });
    await call('POST', '/c1', { content: 'three' });
    const v1 = await call('GET', '/c1/versions/1');
    expect(v1.body.document.content).toBe('one');
    const r = await call('POST', '/c1/restore', { version: 1 });
    expect(r.body.document).toMatchObject({ version: 4, content: 'one', by: 'restore', note: 'Back to version 1', dropped: 1 });
    expect(r.body.document.droppedNote).toBe('Only the last 3 versions are kept, so the oldest version was removed.');
    expect((await call('POST', '/c1/restore', { version: 1 })).status).toBe(404);
  });

  it('opens a made file in the canvas while the server still keeps it, and says so when it has expired', async () => {
    const spec = { type: 'docx', filename: 'Plan.docx', title: 'Plan', sections: [{ heading: 'Goals', body: 'Grow' }] };
    const gone = await call('POST', '/c1/from-file', { spec });
    expect(gone.status).toBe(410);
    expect(gone.body.code).toBe('canvas_file_expired');
    expect(gone.body.error).toMatch(/no longer kept on the server \(files are kept for 24 hours\)/);
    kept = { filename: 'Plan.docx' };
    const ok = await call('POST', '/c1/from-file', { spec });
    expect(ok.status).toBe(201);
    expect(ok.body.document).toMatchObject({ version: 1, content: '# Plan\n\n## Goals\n\nGrow', by: 'file', note: 'Opened from Plan.docx' });
  });

  it('exports the current version, or a named one, to Word or PDF', async () => {
    await call('POST', '/c1', { content: '# Plan\n\n## Goals\n\n- Grow' });
    await call('POST', '/c1', { content: '# Plan v2\n\n## Goals\n\n- Grow more' });
    const w = await call('POST', '/c1/export', { type: 'docx' });
    expect(w.status).toBe(200);
    expect(w.body.file).toMatchObject({ filename: 'Plan v2.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    expect(Buffer.from(w.body.file.base64, 'base64').slice(0, 2).toString()).toBe('PK');
    expect(w.body.version).toBe(2);
    const p = await call('POST', '/c1/export', { type: 'pdf', version: 1 });
    expect(p.body.file.filename).toBe('Plan.pdf');
    expect(Buffer.from(p.body.file.base64, 'base64').slice(0, 5).toString()).toBe('%PDF-');
    expect(keptFiles).toHaveLength(2);
    expect((await call('POST', '/c1/export', { type: 'xlsx' })).status).toBe(400);
    expect((await call('POST', '/c2/export', { type: 'pdf' })).status).toBe(404);
  });

  it('closing the canvas for good deletes its versions', async () => {
    await call('POST', '/c1', { content: 'one' });
    await call('POST', '/c2', { content: 'other chat' });
    expect((await call('DELETE', '/c1')).body).toEqual({ removed: 1 });
    expect(docs.map((d) => d.c)).toEqual(['c2']);
  });
});
