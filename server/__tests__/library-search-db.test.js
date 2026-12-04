import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');
const { makePdf } = require('./fixtures/makePdf');

const DIMS = 8;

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
const embedder = { model: 'fixture-embedder', dims: DIMS, maxChars: 2000, local: true };

describe.skipIf(!URL_)('searching the company library, against a real database', () => {
  let pool, store, indexer, search, settings, endTurn;
  const saved = {};
  let CO, OTHER, policyId, arabicId;
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const opts = (over = {}, embed = async (q) => vec(q)) => ({ db: pool, settings: { ...settings, ...over }, embed });

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'EMBEDDINGS_PROVIDER', 'EMBEDDINGS_DIMS']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    process.env.EMBEDDINGS_PROVIDER = 'tei';
    process.env.EMBEDDINGS_DIMS = String(DIMS);
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    store = require('../library/store');
    indexer = require('../library/indexer');
    search = require('../library/search');
    settings = require('../library/settings').librarySettings({});
    CO = (await one("INSERT INTO companies (name, seats) VALUES ('Acme', 10) RETURNING id")).id;
    OTHER = (await one("INSERT INTO companies (name, seats) VALUES ('Other', 10) RETURNING id")).id;
    await pool.query("INSERT INTO company_features (company_id, feature, enabled) VALUES ($1, 'library', true), ($2, 'library', true)", [CO, OTHER]);
    const audit = async () => true;
    policyId = (await store.addDocument({ companyId: CO, filename: 'Travel Policy 2026.pdf', buffer: makePdf([
      ['Travel and expenses policy', 'Staff travelling to a conference abroad receive a daily allowance of 150 dollars.'],
      ['Hotels', 'Hotels are booked through the travel desk and must not exceed four stars.'],
    ]) }, { db: pool, audit })).document.id;
    arabicId = (await store.addDocument({ companyId: CO, filename: 'hr.pdf', title: 'دليل الموظف', buffer: makePdf([
      ['سياسة الإجازات', 'يحصل الموظف على إجازة سنوية مدتها ثلاثون يوما.'],
      ['بدل السفر', 'البدل اليومي للسفر إلى الخارج ١٥٠ دولارا.'],
    ]) }, { db: pool, audit })).document.id;
    await store.addDocument({ companyId: OTHER, filename: 'other.txt', buffer: Buffer.from('Other company travel allowance is 999.') }, { db: pool, audit });
    await indexer.tick({ db: pool, embedder, embed: async (t) => t.map(vec), settings: { ...settings, embedPauseMs: 0 } });
    expect((await one("SELECT count(*)::int AS n FROM kb_documents WHERE status = 'ready'")).n).toBe(3);
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  it('finds an English passage by its words and gives its document and page', async () => {
    const en = await search.search({ companyId: CO, query: 'travel allowance for a conference abroad' }, opts({}, async () => null));
    expect(en.passages[0]).toMatchObject({ documentId: policyId, title: 'Travel Policy 2026', locator: { page: 1 }, matched: { keyword: true, vector: false } });
    const both = await search.search({ companyId: CO, query: 'travel allowance for a conference abroad' }, opts());
    expect(both.vector).toBe(true);
    expect(both.passages.some((p) => p.matched.vector && p.matched.keyword && p.documentId === policyId)).toBe(true);
  });

  it('finds Arabic passages across spelling variants and the article', async () => {
    const ar = await search.search({ companyId: CO, query: 'بدل سفر للخارج' }, opts({}, async () => null));
    expect(ar.passages[0]).toMatchObject({ documentId: arabicId, locator: { page: 2 } });
    const hamza = await search.search({ companyId: CO, query: 'اجازه سنويه' }, opts({}, async () => null));
    expect(hamza.passages[0]).toMatchObject({ documentId: arabicId, locator: { page: 1 } });
  });

  it('never returns another company\'s passages', async () => {
    const mine = await search.search({ companyId: CO, query: 'travel allowance' }, opts());
    expect(mine.passages.every((p) => p.documentId === policyId || p.documentId === arabicId)).toBe(true);
    expect(mine.passages.some((p) => /999/.test(p.content))).toBe(false);
    const theirs = await search.search({ companyId: OTHER, query: 'travel allowance' }, opts());
    expect(theirs.passages.map((p) => p.content)).toEqual(['Other company travel allowance is 999.']);
  });

  it('a query vector of another size falls back to word search instead of failing', async () => {
    const r = await search.search({ companyId: CO, query: 'travel allowance for a conference abroad' }, opts({}, async () => new Array(DIMS * 2).fill(0.1)));
    expect(r.vector).toBe(false);
    expect(r.passages[0]).toMatchObject({ documentId: policyId, locator: { page: 1 }, matched: { keyword: true, vector: false } });
  });

  it('returns nothing rather than far-off passages', async () => {
    expect((await search.search({ companyId: CO, query: 'zebra' }, opts({ maxDistance: 0.01 }))).passages).toEqual([]);
  });

  it('what it hands back is bounded: passages, passages per document, characters', async () => {
    const r = await search.search({ companyId: CO, query: 'travel hotels allowance staff' }, opts({ passagesPerDocument: 1, passageChars: 300 }));
    expect(new Set(r.passages.map((p) => p.documentId)).size).toBe(r.passages.length);
    expect(r.passages.reduce((a, p) => a + p.content.length, 0)).toBeLessThanOrEqual(301);
  });

  it('stops at its time limit and says so', async () => {
    const slow = () => new Promise((r) => setTimeout(() => r(vec('x')), 400));
    await expect(search.search({ companyId: CO, query: 'travel' }, opts({ searchTimeoutMs: 100 }, slow))).rejects.toBeInstanceOf(search.SearchTimeout);
  });

  it('reads one page of a document, never one of another company', async () => {
    const p = await search.readDocument({ companyId: CO, documentId: policyId, page: 2 }, { db: pool, settings });
    expect(p).toMatchObject({ title: 'Travel Policy 2026', locator: { page: 2 }, found: true, pages: 2 });
    expect(p.text).toContain('four stars');
    expect(await search.readDocument({ companyId: OTHER, documentId: policyId, page: 2 }, { db: pool, settings })).toBeNull();
    expect((await search.readDocument({ companyId: CO, documentId: policyId, page: 9 }, { db: pool, settings })).found).toBe(false);
  });

  it('keeps finding a document while it is indexed again', async () => {
    expect(await indexer.requeueOtherModel({ db: pool, embedder: { ...embedder, model: 'other-model' } })).toBe(3);
    const doc = await indexer.claim({ db: pool, settings });
    expect(doc).toBeTruthy();
    const mid = await search.search({ companyId: CO, query: 'travel allowance' }, opts({}, async () => null));
    expect(mid.passages.length).toBeGreaterThan(0);
  });
});
