'use strict';

const { pool } = require('../db');
const logger = require('../logger');
const { embeddingSettings, teiEmbed } = require('../embeddings');
const { librarySettings } = require('./settings');
const { extractDocument, ExtractError, EXTRACTOR_VERSION } = require('./extract');
const { chunkParts } = require('./chunk');
const N = require('./normalize');

const PER_TICK = 5;
const EMPTY_TEXT = 'no text was found in it (a scanned PDF needs text recognition, which the library does not do yet)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = { running: false, timer: null };

function _embedder(env = process.env) {
  const s = embeddingSettings(env);
  return s.local ? s : null;
}

const COLUMN_TTL_MS = 60_000;
const column = { at: 0, dims: null, warned: null };

async function columnDims({ db = pool, now = Date.now() } = {}) {
  if (now - column.at < COLUMN_TTL_MS) return column.dims;
  const { rows } = await db.query(
    "SELECT a.atttypmod AS dims FROM pg_attribute a WHERE a.attrelid = to_regclass('kb_chunks') AND a.attname = 'embedding' AND NOT a.attisdropped"
  );
  column.dims = rows.length ? Number(rows[0].dims) : null;
  column.at = now;
  return column.dims;
}

async function usableEmbedder({ db = pool, embedder = _embedder() } = {}) {
  if (!embedder) return null;
  const dims = await columnDims({ db });
  if (dims === embedder.dims) return embedder;
  if (column.warned !== `${dims}:${embedder.dims}`) {
    column.warned = `${dims}:${embedder.dims}`;
    logger.warn('library', `kb_chunks.embedding holds ${dims} numbers and ${embedder.model} gives ${embedder.dims}: documents are indexed for word search only until the API restarts with the column emptied and resized`);
  }
  return null;
}

async function requeueOtherModel({ db = pool, embedder = _embedder() } = {}) {
  const { rowCount } = await db.query(
    `UPDATE kb_documents SET status = 'queued', attempts = 0, updated_at = NOW()
      WHERE status = 'ready' AND (embed_model IS DISTINCT FROM $1 OR embed_dims IS DISTINCT FROM $2 OR extractor_version IS DISTINCT FROM $3)`,
    [embedder ? embedder.model : null, embedder ? embedder.dims : null, EXTRACTOR_VERSION]
  );
  return rowCount;
}

async function claim({ db = pool, settings = librarySettings() } = {}) {
  const staleSecs = Math.ceil(settings.extractTimeoutMs / 1000) + 1800;
  await db.query(
    `UPDATE kb_documents SET status = 'failed', locked_at = NULL, updated_at = NOW(),
            error = COALESCE(error, 'indexing stopped ' || attempts || ' times before it finished')
      WHERE status IN ('queued', 'extracting', 'embedding') AND attempts >= $2
        AND (status = 'queued' OR locked_at < NOW() - make_interval(secs => $1))`,
    [staleSecs, settings.attempts]
  );
  const { rows } = await db.query(
    `UPDATE kb_documents d
        SET status = 'extracting', attempts = d.attempts + 1, locked_at = NOW(), updated_at = NOW()
      WHERE d.id = (
        SELECT k.id FROM kb_documents k
         WHERE (k.status = 'queued' OR (k.status IN ('extracting', 'embedding') AND k.locked_at < NOW() - make_interval(secs => $1)))
           AND k.attempts < $2
           AND EXISTS (SELECT 1 FROM company_features f WHERE f.company_id = k.company_id AND f.feature = 'library' AND f.enabled)
         ORDER BY k.created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING d.id, d.company_id, d.collection_id, d.title, d.filename, d.mime, d.version, d.attempts`,
    [staleSecs, settings.attempts]
  );
  return rows[0] || null;
}

async function _finish(db, id, status, error) {
  await db.query(
    'UPDATE kb_documents SET status = $2, error = $3, locked_at = NULL, updated_at = NOW() WHERE id = $1',
    [id, status, error ? String(error).slice(0, 400) : null]
  );
}

async function _insertChunks(db, doc, version, rows, vectors) {
  const cols = 9;
  const values = [];
  const params = [];
  rows.forEach((c, i) => {
    const b = i * cols;
    values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}, $${b + 8}, $${b + 9}::vector)`);
    params.push(doc.id, doc.collection_id, doc.company_id, version, c.ord, JSON.stringify(c.locator || {}), c.content, N.forSearch(c.content),
      vectors ? JSON.stringify(vectors[i]) : null);
  });
  await db.query(
    `INSERT INTO kb_chunks (document_id, collection_id, company_id, version, ord, locator, content, content_norm, embedding)
     VALUES ${values.join(', ')}`,
    params
  );
}

async function indexOne(doc, { db = pool, settings = librarySettings(), embedder = _embedder(), extract = extractDocument, embed = teiEmbed, ledger = require('../usageLedger') } = {}) {
  const version = Number(doc.version) + 1;
  await db.query('DELETE FROM kb_chunks WHERE document_id = $1 AND version >= $2', [doc.id, version]);
  const file = await db.query('SELECT bytes FROM kb_files WHERE document_id = $1', [doc.id]);
  if (!file.rows.length) { await _finish(db, doc.id, 'failed', 'the original file is missing'); return 'failed'; }

  let out;
  try {
    out = await extract({ buffer: file.rows[0].bytes, name: doc.filename, mime: doc.mime }, { settings });
  } catch (e) {
    if (e instanceof ExtractError) { await _finish(db, doc.id, e.status, e.message); return e.status; }
    throw e;
  }
  const chunks = chunkParts(out.parts, { maxChars: embedder ? embedder.maxChars : 2000 });
  if (!chunks.length) { await _finish(db, doc.id, 'empty', EMPTY_TEXT); return 'empty'; }
  if (chunks.length > settings.maxChunks) { await _finish(db, doc.id, 'too_large', `it makes ${chunks.length} passages; the limit is ${settings.maxChunks}`); return 'too_large'; }
  const total = await db.query('SELECT count(*)::int AS n FROM kb_chunks WHERE company_id = $1 AND document_id <> $2', [doc.company_id, doc.id]);
  if (total.rows[0].n + chunks.length > settings.maxTotalChunks) {
    await _finish(db, doc.id, 'too_large', `the library would hold more than ${settings.maxTotalChunks} passages`);
    return 'too_large';
  }

  await db.query("UPDATE kb_documents SET status = 'embedding', locked_at = NOW(), updated_at = NOW() WHERE id = $1", [doc.id]);
  try {
    for (let i = 0; i < chunks.length; i += settings.embedBatch) {
      const batch = chunks.slice(i, i + settings.embedBatch);
      let vectors = null;
      if (embedder) {
        const t0 = Date.now();
        vectors = await embed(batch.map((c) => c.content), { kind: 'document', settings: { ...embedder, batch: settings.embedBatch } });
        try {
          ledger.recordEmbedding({ companyId: doc.company_id, label: 'library-index', tokens: Math.ceil(batch.reduce((a, c) => a + c.content.length, 0) / 4), local: true });
        } catch { }
        if (settings.embedPauseMs) await sleep(Math.min(settings.embedPauseMs * 5, Math.max(settings.embedPauseMs, Date.now() - t0)));
      }
      await _insertChunks(db, doc, version, batch, vectors);
    }
  } catch (e) {
    await db.query('DELETE FROM kb_chunks WHERE document_id = $1 AND version = $2', [doc.id, version]).catch(() => {});
    const last = Number(doc.attempts) >= settings.attempts;
    await _finish(db, doc.id, last ? 'failed' : 'queued', `indexing failed: ${String(e && e.message || e).slice(0, 200)}`).catch(() => {});
    logger.warn('library', `document ${doc.id}: indexing failed (attempt ${doc.attempts}): ${e && e.message}`);
    return last ? 'failed' : 'queued';
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE kb_documents SET version = $2, status = 'ready', error = NULL, pages = $3, chars = $4, chunk_count = $5,
              embed_model = $6, embed_dims = $7, extractor_version = $8, indexed_at = NOW(), locked_at = NULL, updated_at = NOW()
        WHERE id = $1`,
      [doc.id, version, out.pages, out.chars, chunks.length, embedder ? embedder.model : null, embedder ? embedder.dims : null, EXTRACTOR_VERSION]
    );
    if (upd.rowCount) await client.query('DELETE FROM kb_chunks WHERE document_id = $1 AND version <> $2', [doc.id, version]);
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    throw e;
  } finally {
    client.release();
  }
  logger.info('library', `document ${doc.id}: ready, ${chunks.length} passage(s)${out.pages ? ` from ${out.pages} page(s)` : ''}${embedder ? '' : ' (keyword search only: the embedder is not local)'}`);
  return 'ready';
}

async function tick(deps = {}) {
  if (state.running) return 0;
  state.running = true;
  let n = 0;
  try {
    const embedder = await usableEmbedder({ db: deps.db || pool, embedder: deps.embedder !== undefined ? deps.embedder : _embedder() });
    const run = { ...deps, embedder };
    await requeueOtherModel(run);
    while (n < PER_TICK) {
      const doc = await claim(run);
      if (!doc) break;
      n++;
      try { await indexOne(doc, run); }
      catch (e) {
        logger.warn('library', `document ${doc.id}: ${e && e.message}`);
        await _finish(deps.db || pool, doc.id, 'queued', `indexing stopped: ${String(e && e.message || e).slice(0, 200)}`).catch(() => {});
      }
    }
  } catch (e) {
    logger.warn('library', `indexing pass stopped: ${e && e.message}`);
  } finally {
    state.running = false;
  }
  return n;
}

function kick() {
  const t = setTimeout(() => { tick().catch(() => {}); }, 0);
  if (t.unref) t.unref();
}

module.exports = { tick, kick, claim, indexOne, requeueOtherModel, usableEmbedder, columnDims, EMPTY_TEXT, PER_TICK, _state: state, _column: column };
