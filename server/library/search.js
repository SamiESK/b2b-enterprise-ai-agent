'use strict';

const { pool } = require('../db');
const logger = require('../logger');
const { embeddingSettings } = require('../embeddings');
const { librarySettings } = require('./settings');
const N = require('./normalize');

const RRF_K = 60;
const CANDIDATES = 40;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SearchTimeout extends Error { }

function _withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new SearchTimeout('the search took too long')), ms); })])
    .finally(() => clearTimeout(t));
}

async function _queryVector(query, { embed, timeoutMs }) {
  if (embed) return _withTimeout(Promise.resolve(embed(query)), timeoutMs);
  const s = embeddingSettings();
  if (!s.local) return null;
  const { getEmbedding } = require('../aiServices');
  return _withTimeout(getEmbedding(query, null, { kind: 'query' }), timeoutMs);
}

function fuse(vecRows, kwRows, { maxDistance }) {
  const fused = new Map();
  vecRows.forEach((r, rank) => {
    const e = fused.get(r.id) || { row: r, rrf: 0, dist: null, kw: 0 };
    e.rrf += 1 / (RRF_K + rank + 1);
    e.dist = Number(r.dist);
    fused.set(r.id, e);
  });
  kwRows.forEach((r, rank) => {
    const e = fused.get(r.id) || { row: r, rrf: 0, dist: null, kw: 0 };
    e.rrf += 1 / (RRF_K + rank + 1);
    e.kw = Number(r.kw) || 0;
    fused.set(r.id, e);
  });
  return [...fused.values()]
    .filter((e) => e.kw > 0 || (e.dist !== null && e.dist <= maxDistance))
    .sort((a, b) => (b.rrf - a.rrf) || (b.kw - a.kw));
}

function pick(ranked, { limit, perDocument, maxChars }) {
  const out = [];
  const perDoc = new Map();
  let used = 0;
  for (const e of ranked) {
    if (out.length >= limit) break;
    const d = e.row.document_id;
    if ((perDoc.get(d) || 0) >= perDocument) continue;
    const room = maxChars - used;
    if (room < 200) break;
    const content = e.row.content.length > room ? `${e.row.content.slice(0, room)}…` : e.row.content;
    used += content.length;
    perDoc.set(d, (perDoc.get(d) || 0) + 1);
    out.push({
      chunkId: String(e.row.id), documentId: d, title: e.row.title, locator: e.row.locator || {}, ord: e.row.ord,
      content, score: Math.round(e.rrf * 10000) / 10000, matched: { vector: e.dist !== null, keyword: e.kw > 0 },
    });
  }
  return out;
}

const COLS = 'c.id, c.document_id, c.ord, c.locator, c.content, d.title';
const JOIN = 'FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id AND d.version = c.version';

async function search({ companyId, query }, { db = pool, settings = librarySettings(), embed = null } = {}) {
  const company = UUID_RE.test(String(companyId || '')) ? String(companyId).toLowerCase() : null;
  const q = String(query || '').slice(0, 400).trim();
  if (!company || !q) return { passages: [], words: [] };
  const words = N.queryWords(q);
  const deadline = Date.now() + settings.searchTimeoutMs;
  let vector = null;
  try { vector = await _queryVector(q, { embed, timeoutMs: settings.searchTimeoutMs }); }
  catch (e) { if (e instanceof SearchTimeout) throw e; logger.warn('library', `query embedding failed, keyword search only: ${e.message}`); }
  const left = deadline - Date.now();
  if (left < 50) throw new SearchTimeout('the search took too long');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${Math.max(50, Math.floor(left))}`);
    await client.query('SAVEPOINT scan');
    try { await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'"); await client.query('RELEASE SAVEPOINT scan'); }
    catch { await client.query('ROLLBACK TO SAVEPOINT scan'); }
    let vec = [];
    if (vector) {
      await client.query('SAVEPOINT vec');
      try {
        vec = (await client.query(
          `SELECT * FROM (SELECT ${COLS}, (c.embedding <=> $2::vector) AS dist ${JOIN}
            WHERE c.company_id = $1 AND c.embedding IS NOT NULL
            ORDER BY c.embedding <=> $2::vector LIMIT ${CANDIDATES}) v ORDER BY dist`,
          [company, JSON.stringify(vector)])).rows;
        await client.query('RELEASE SAVEPOINT vec');
      } catch (e) {
        if (e && e.code === '57014') throw e;
        await client.query('ROLLBACK TO SAVEPOINT vec');
        logger.warn('library', `vector search skipped, word search only: ${e.message}`);
        vector = null;
      }
    }
    const tsq = N.tsQuery(words);
    const kw = tsq
      ? (await client.query(
        `SELECT ${COLS}, ts_rank(c.tsv, $2::tsquery) AS kw ${JOIN}
          WHERE c.company_id = $1 AND c.tsv @@ $2::tsquery
          ORDER BY kw DESC, c.id LIMIT ${CANDIDATES}`,
        [company, tsq])).rows
      : [];
    await client.query('COMMIT');
    const ranked = fuse(vec, kw, settings);
    return {
      passages: pick(ranked, { limit: settings.passages, perDocument: settings.passagesPerDocument, maxChars: settings.passageChars }),
      words,
      vector: !!vector,
    };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    if (e && e.code === '57014') throw new SearchTimeout('the search took too long');
    throw e;
  } finally {
    client.release();
  }
}

function _locatorMatch(loc, want) {
  const l = loc || {};
  if (want.page != null) return Number(l.page) === Number(want.page);
  if (want.slide != null) return Number(l.slide) === Number(want.slide);
  if (want.sheet != null) return String(l.sheet || '').toLowerCase() === String(want.sheet).toLowerCase();
  if (want.section != null) return String(l.section || '').toLowerCase().includes(String(want.section).toLowerCase());
  return true;
}

async function readDocument({ companyId, documentId, page, slide, sheet, section, passage }, { db = pool, settings = librarySettings() } = {}) {
  const company = UUID_RE.test(String(companyId || '')) ? String(companyId).toLowerCase() : null;
  const id = UUID_RE.test(String(documentId || '')) ? String(documentId).toLowerCase() : null;
  if (!company || !id) return null;
  const doc = await db.query(
    'SELECT id, title, version, pages, chunk_count FROM kb_documents WHERE id = $1 AND company_id = $2 AND indexed_at IS NOT NULL',
    [id, company]
  );
  if (!doc.rows.length) return null;
  const d = doc.rows[0];
  const want = { page: page ?? null, slide: slide ?? null, sheet: sheet ?? null, section: section ?? null };
  const any = Object.values(want).some((v) => v != null && v !== '');
  let rows;
  if (any) {
    rows = (await db.query('SELECT id, ord, locator, content FROM kb_chunks WHERE document_id = $1 AND version = $2 ORDER BY ord', [d.id, d.version])).rows
      .filter((r) => _locatorMatch(r.locator, want));
  } else {
    const from = Number.isInteger(Number(passage)) ? Math.max(0, Number(passage)) : 0;
    rows = (await db.query(
      'SELECT id, ord, locator, content FROM kb_chunks WHERE document_id = $1 AND version = $2 AND ord >= $3 ORDER BY ord LIMIT 12',
      [d.id, d.version, from])).rows;
  }
  let text = '';
  const kept = [];
  for (const r of rows) {
    if (text.length >= settings.readChars) break;
    const piece = r.content.slice(0, settings.readChars - text.length);
    text += (text ? '\n\n' : '') + piece;
    kept.push(r);
  }
  const more = rows.length > kept.length || text.length >= settings.readChars;
  return {
    documentId: d.id, title: d.title, pages: d.pages, passages: d.chunk_count,
    locator: kept.length ? kept[0].locator : (any ? want : {}),
    firstPassage: kept.length ? kept[0].ord : null,
    lastPassage: kept.length ? kept[kept.length - 1].ord : null,
    text, more: !!more, found: kept.length > 0,
  };
}

module.exports = { search, readDocument, fuse, pick, SearchTimeout, _locatorMatch };
