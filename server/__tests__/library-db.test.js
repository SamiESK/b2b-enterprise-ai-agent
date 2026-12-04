import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');
const { makePdf } = require('./fixtures/makePdf');

const DIMS = 8;
const TOKEN = 'library-test-token-'.padEnd(48, 'x');

function vec(text) {
  const v = new Array(DIMS).fill(0);
  for (const w of require('../library/normalize').tokens(text)) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    v[h % DIMS] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}
const embed = async (texts) => texts.map(vec);
const embedder = { model: 'fixture-embedder', dims: DIMS, maxChars: 2000, local: true };

describe.skipIf(!URL_)('the company library, against a real database', () => {
  let pool, store, indexer, settings, endTurn, server, base, L;
  const saved = {};
  let CO, OTHER;
  let kicks = 0;

  const deps = (over = {}) => ({ db: pool, embedder, embed, settings: { ...settings, embedPauseMs: 0, ...over } });
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'EMBEDDINGS_PROVIDER', 'EMBEDDINGS_DIMS', 'ADMIN_API_TOKEN']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    process.env.EMBEDDINGS_PROVIDER = 'tei';
    process.env.EMBEDDINGS_DIMS = String(DIMS);
    process.env.ADMIN_API_TOKEN = TOKEN;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    await require('../migrations').runMigrations();
    store = require('../library/store');
    indexer = require('../library/indexer');
    indexer.kick = () => { kicks += 1; };
    settings = require('../library/settings').librarySettings({});
    L = require('../usageLedger');
    L._reset(pool);
    CO = (await one("INSERT INTO companies (name, seats) VALUES ('Acme', 10) RETURNING id")).id;
    OTHER = (await one("INSERT INTO companies (name, seats) VALUES ('Other', 10) RETURNING id")).id;
    await pool.query("INSERT INTO company_features (company_id, feature, enabled) VALUES ($1, 'library', true)", [CO]);
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', require('../routes/admin'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/api/admin`;
  }, WAIT_MS + 120000);

  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  const upload = (company, buf, name, { title, token = TOKEN } = {}) => fetch(`${base}/companies/${company}/library/documents`, {
    method: 'POST',
    headers: { 'x-admin-token': token, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), ...(title ? { 'x-title': encodeURIComponent(title) } : {}) },
    body: buf,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const policy = makePdf([
    ['Travel and expenses policy', 'Staff travelling to a conference abroad receive a daily allowance of 150 dollars.'],
    ['Hotels', 'Hotels are booked through the travel desk and must not exceed four stars.'],
  ]);
  const arabic = makePdf([['سياسة الإجازات', 'يحصل الموظف على إجازة سنوية مدتها ثلاثون يوما.'], ['بدل السفر', 'البدل اليومي للسفر إلى الخارج ١٥٠ دولارا.']]);
  let policyId, arabicId;

  it('the operator adds documents through the staff API; the same file twice is one document; the switch and the token are checked', async () => {
    expect((await upload(CO, policy, 'policy.pdf', { token: 'x'.repeat(48) })).status).toBe(403);
    const a = await upload(CO, policy, 'Travel Policy 2026.pdf');
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ duplicate: false, document: { title: 'Travel Policy 2026', filename: 'Travel Policy 2026.pdf', status: 'queued', statusText: 'waiting to be read' } });
    policyId = a.body.document.id;
    const again = await upload(CO, policy, 'copy.pdf');
    expect(again).toMatchObject({ status: 200, body: { duplicate: true, document: { id: policyId } } });
    const b = await upload(CO, arabic, 'سياسة الموارد البشرية.pdf', { title: 'دليل الموظف' });
    expect(b.body.document).toMatchObject({ title: 'دليل الموظف', filename: 'سياسة الموارد البشرية.pdf' });
    arabicId = b.body.document.id;
    expect(kicks).toBe(2);
    expect(await upload(OTHER, policy, 'p.pdf')).toMatchObject({ status: 409, body: { code: 'feature_off' } });
    expect(await upload(CO, Buffer.from('x'), 'old.doc')).toMatchObject({ status: 415, body: { code: 'unsupported' } });
    expect(await upload(CO, Buffer.alloc(0), 'empty.pdf')).toMatchObject({ status: 400, body: { code: 'empty' } });
    const audit = await pool.query("SELECT summary FROM company_audit WHERE company_id = $1 AND action = 'library.add' ORDER BY created_at", [CO]);
    expect(audit.rows.map((r) => r.summary)).toEqual(['Library: "Travel Policy 2026" added', 'Library: "دليل الموظف" added']);
    expect((await one('SELECT octet_length(bytes) AS n FROM kb_files WHERE document_id = $1', [policyId])).n).toBe(policy.length);
  });

  it('indexing reads each page, stores passages with their page, embeds them, and writes local ledger rows for the company', async () => {
    expect(await indexer.tick(deps())).toBe(2);
    const doc = await one('SELECT status, pages, chunk_count, embed_model, embed_dims, version, error FROM kb_documents WHERE id = $1', [policyId]);
    expect(doc).toMatchObject({ status: 'ready', pages: 2, chunk_count: 2, embed_model: 'fixture-embedder', embed_dims: DIMS, version: 2, error: null });
    const chunks = (await pool.query('SELECT locator, content, embedding IS NOT NULL AS has FROM kb_chunks WHERE document_id = $1 ORDER BY ord', [arabicId])).rows;
    expect(chunks.map((c) => c.locator)).toEqual([{ page: 1 }, { page: 2 }]);
    expect(chunks[1].content).toContain('البدل اليومي للسفر');
    expect(chunks.every((c) => c.has)).toBe(true);
    await L.flush();
    const ledger = (await pool.query("SELECT company_id, label, cost_usd FROM usage_calls WHERE label = 'library-index'")).rows;
    expect(ledger.length).toBeGreaterThan(0);
    expect(ledger.every((r) => r.company_id === CO && Number(r.cost_usd) === 0)).toBe(true);
    const list = await fetch(`${base}/companies/${CO}/library`, { headers: { 'x-admin-token': TOKEN } }).then((r) => r.json());
    expect(list).toMatchObject({ on: true, count: 2 });
    expect(list.documents.map((d) => d.statusText)).toEqual(['ready', 'ready']);
  });

  it('a company whose library is off is never indexed', async () => {
    const r = await store.addDocument({ companyId: OTHER, buffer: Buffer.from('Other company secret plan'), filename: 'plan.txt' }, { db: pool });
    expect(await indexer.tick(deps())).toBe(0);
    expect((await one('SELECT status FROM kb_documents WHERE id = $1', [r.document.id])).status).toBe('queued');
  });

  it('re-indexing for another embedding model keeps the old passages in place until the new ones replace them', async () => {
    const other = { ...embedder, model: 'fixture-embedder-2' };
    expect(await indexer.requeueOtherModel({ db: pool, embedder: other })).toBe(2);
    const doc = await indexer.claim({ db: pool, settings });
    expect(doc).toBeTruthy();
    const live = 'SELECT count(*)::int AS n FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id AND d.version = c.version WHERE d.id = $1';
    const before = (await one(live, [doc.id])).n;
    expect(before).toBeGreaterThan(0);
    expect(await indexer.indexOne(doc, { ...deps(), embedder: other })).toBe('ready');
    const after = await one('SELECT version, embed_model, chunk_count, (SELECT count(*)::int FROM kb_chunks c WHERE c.document_id = d.id) AS n FROM kb_documents d WHERE id = $1', [doc.id]);
    expect(after).toMatchObject({ version: 3, embed_model: 'fixture-embedder-2' });
    expect(after.n).toBe(after.chunk_count);
    expect((await one(live, [doc.id])).n).toBe(after.chunk_count);
    await indexer.tick({ ...deps(), embedder: other });
  });

  it('a failed embedding is tried again, then the document is marked failed with the reason', async () => {
    const r = await store.addDocument({ companyId: CO, buffer: Buffer.from('Parking rules for visitors.'), filename: 'parking.txt' }, { db: pool });
    const broken = async () => { throw new Error('TEI at tei did not answer'); };
    for (let i = 0; i < settings.attempts; i++) await indexer.tick({ ...deps(), embedder: { ...embedder, model: 'fixture-embedder-2' }, embed: broken });
    const doc = await one('SELECT status, error, attempts, (SELECT count(*)::int FROM kb_chunks WHERE document_id = $1) AS n FROM kb_documents WHERE id = $1', [r.document.id]);
    expect(doc).toMatchObject({ status: 'failed', attempts: settings.attempts, n: 0 });
    expect(doc.error).toContain('TEI at tei did not answer');
  });

  it('after a TEI outage, adding the same file again or retrying queues the failed documents again, and they index', async () => {
    const e2 = { ...embedder, model: 'fixture-embedder-2' };
    const parking = await one("SELECT id FROM kb_documents WHERE filename = 'parking.txt'");
    const again = await upload(CO, Buffer.from('Parking rules for visitors.'), 'parking.txt');
    expect(again).toMatchObject({ status: 200, body: { duplicate: true, requeued: true, document: { id: parking.id, status: 'queued' } } });
    expect(kicks).toBe(3);
    await indexer.tick({ ...deps(), embedder: e2 });
    expect((await one('SELECT status FROM kb_documents WHERE id = $1', [parking.id])).status).toBe('ready');
    const ready = await upload(CO, Buffer.from('Parking rules for visitors.'), 'parking.txt');
    expect(ready.body).toMatchObject({ duplicate: true, requeued: false, document: { status: 'ready' } });

    const r = await store.addDocument({ companyId: CO, buffer: Buffer.from('Canteen opening hours.'), filename: 'canteen.txt' }, { db: pool });
    const broken = async () => { throw new Error('TEI at tei did not answer'); };
    for (let i = 0; i < settings.attempts; i++) await indexer.tick({ ...deps(), embedder: e2, embed: broken });
    expect((await one('SELECT status FROM kb_documents WHERE id = $1', [r.document.id])).status).toBe('failed');
    const retry = await fetch(`${base}/companies/${CO}/library/retry`, { method: 'POST', headers: { 'x-admin-token': TOKEN } }).then((x) => x.json());
    expect(retry).toEqual({ requeued: 1, ids: [r.document.id] });
    await indexer.tick({ ...deps(), embedder: e2 });
    expect((await one('SELECT status, attempts, error FROM kb_documents WHERE id = $1', [r.document.id]))).toMatchObject({ status: 'ready', attempts: 1, error: null });
  });

  it('when the embedding size changes, documents are indexed for word search instead of failing on insert', async () => {
    indexer._column.at = 0;
    const bigger = { ...embedder, model: 'fixture-embedder-16', dims: 16 };
    expect(await indexer.usableEmbedder({ db: pool, embedder: bigger })).toBeNull();
    expect(await indexer.usableEmbedder({ db: pool, embedder: { ...embedder, model: 'fixture-embedder-2' } })).toMatchObject({ dims: DIMS });
    const r = await store.addDocument({ companyId: CO, buffer: Buffer.from('Fire drill every March.'), filename: 'fire.txt' }, { db: pool });
    await indexer.tick({ ...deps(), embedder: bigger, embed: async (t) => t.map(() => new Array(16).fill(0.25)) });
    const doc = await one("SELECT status, embed_model, (SELECT count(*)::int FROM kb_chunks c WHERE c.document_id = d.id AND c.embedding IS NOT NULL) AS vectors FROM kb_documents d WHERE id = $1", [r.document.id]);
    expect(doc).toEqual({ status: 'ready', embed_model: null, vectors: 0 });
    indexer._column.at = 0;
  });

  it('a text with nothing in it is marked empty, and a library over its size limit refuses more', async () => {
    const r = await store.addDocument({ companyId: CO, buffer: makePdf([[]]), filename: 'scan.pdf' }, { db: pool });
    while (await indexer.tick({ ...deps(), embedder: { ...embedder, model: 'fixture-embedder-2' } }) > 0) { }
    expect(await one('SELECT status, error FROM kb_documents WHERE id = $1', [r.document.id])).toMatchObject({ status: 'empty', error: indexer.EMPTY_TEXT });
    await expect(store.addDocument({ companyId: CO, buffer: Buffer.from('more'), filename: 'more.txt' }, { db: pool, settings: { ...settings, maxTotalBytes: 100 } }))
      .rejects.toMatchObject({ status: 413, code: 'library_full' });
  });

  it('removing a document removes its file and passages, and is recorded', async () => {
    const r = await fetch(`${base}/companies/${CO}/library/documents/${policyId}`, { method: 'DELETE', headers: { 'x-admin-token': TOKEN } });
    expect(r.status).toBe(200);
    expect((await one('SELECT count(*)::int AS n FROM kb_chunks WHERE document_id = $1', [policyId])).n).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM kb_files WHERE document_id = $1', [policyId])).n).toBe(0);
    expect((await fetch(`${base}/companies/${CO}/library/documents/${policyId}`, { method: 'DELETE', headers: { 'x-admin-token': TOKEN } })).status).toBe(404);
    expect((await fetch(`${base}/companies/${OTHER}/library/documents/${arabicId}`, { method: 'DELETE', headers: { 'x-admin-token': TOKEN } })).status).toBe(404);
    expect((await one("SELECT summary FROM company_audit WHERE action = 'library.remove'")).summary).toBe('Library: "Travel Policy 2026" removed');
  });

  it('the vector column follows the embedding size like memory\'s, and the migrations are safe to run again with documents in place', async () => {
    expect((await one("SELECT a.atttypmod AS d FROM pg_attribute a WHERE a.attrelid = 'kb_chunks'::regclass AND a.attname = 'embedding'")).d).toBe(DIMS);
    await require('../migrations').runMigrations();
    expect((await one('SELECT count(*)::int AS n FROM kb_documents')).n).toBeGreaterThan(0);
  });
});
