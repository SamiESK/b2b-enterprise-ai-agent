'use strict';

/**
 * embeddingBackfill.js — give stored memory the embedding it was saved without.
 *
 * A memory (user_memory) or a chunk (memory_chunks) is saved even when its
 * embedding cannot be made at that moment ("Batch embedding failed … saving
 * without embeddings"), so nothing the person said is lost. But a row without an
 * embedding is invisible to vector search: memory falls back to keywords for it,
 * for good, because nothing went back for it.
 *
 * That is what a GOFSCO tester found (2026-11-29): the on-prem server ran an
 * image from before TEI support, so every memory was saved with none (0 of 26
 * memories, 0 of 14 chunks). The new image embeds new memory locally, and this
 * fills in the old: hourly, it embeds rows that have none, with whatever the
 * server is set to (local TEI on a self-hosted or on-prem server, Voyage on
 * QuickMind's cloud), in batches, oldest first. Also the safety net for a row
 * saved while TEI was briefly down.
 *
 * Careful by construction: superseded rows are skipped (retrieval skips them
 * anyway); a write only lands on a row still without an embedding (a wiped or
 * re-embedded row is left alone); a vector of the wrong size is never written;
 * one provider failure ends the pass (asked again next hour, no hammering); and
 * a pass is capped, so a large backlog is worked through over several hours
 * rather than all at once.
 */

const { pool } = require('./db');
const logger = require('./logger');
const { embeddingSettings } = require('./embeddings');

const TABLES = ['user_memory', 'memory_chunks'];
const NIL = '00000000-0000-0000-0000-000000000000';

/** Whether this server can make embeddings at all (TEI always; Voyage with its key). */
function canEmbed(env = process.env) {
  let s;
  try { s = embeddingSettings(env); } catch { return false; }
  return s.provider === 'tei' || !!env.VOYAGE_API_KEY;
}

/**
 * One pass. Resolves { user_memory, memory_chunks, stopped } — rows embedded per
 * table, and why it stopped early (null when it got through everything it may).
 */
async function backfillMissingEmbeddings({
  db = pool,
  embed = null,
  batch = 32,
  maxRows = 2000,
  env = process.env,
} = {}) {
  const done = { user_memory: 0, memory_chunks: 0, stopped: null };
  if (!canEmbed(env)) { done.stopped = 'no_provider'; return done; }
  const dims = embeddingSettings(env).dims;
  const embedFn = embed || ((texts) => require('./aiServices').getBatchEmbeddings(texts, null, { kind: 'document' }));
  let budget = maxRows;

  for (const table of TABLES) {
    let after = NIL;
    while (budget > 0) {
      const { rows } = await db.query(
        `SELECT id, content FROM ${table}
          WHERE embedding IS NULL AND superseded_at IS NULL AND id > $1
          ORDER BY id LIMIT $2`,
        [after, Math.min(batch, budget)]
      );
      if (!rows.length) break;
      after = rows[rows.length - 1].id;
      budget -= rows.length;

      let vectors;
      try {
        vectors = await embedFn(rows.map((r) => String(r.content || '')));
      } catch (e) {
        // The provider is down or refusing: stop here, try again next pass.
        done.stopped = `embed_failed: ${e.message}`;
        return done;
      }
      for (let i = 0; i < rows.length; i++) {
        const v = vectors && vectors[i];
        if (!Array.isArray(v) || v.length !== dims) continue; // never write a vector of the wrong size
        const { rowCount } = await db.query(
          `UPDATE ${table} SET embedding = $1::vector WHERE id = $2 AND embedding IS NULL`,
          [JSON.stringify(v), rows[i].id]
        );
        done[table] += rowCount;
      }
    }
  }
  if (budget <= 0) done.stopped = 'pass_limit';
  return done;
}

/** The job's wrapper: one pass, logged. Never throws. */
async function runBackfill(opts = {}) {
  try {
    const r = await backfillMissingEmbeddings(opts);
    if (r.stopped === 'no_provider') return r;
    const n = r.user_memory + r.memory_chunks;
    if (n) logger.info('embeddings', `Backfilled ${r.user_memory} memories and ${r.memory_chunks} chunks that were saved without an embedding${r.stopped === 'pass_limit' ? ' (more next pass)' : ''}`);
    if (r.stopped && r.stopped !== 'pass_limit') logger.warn('embeddings', `Backfill stopped: ${r.stopped}`);
    return r;
  } catch (e) {
    logger.error('embeddings', `Backfill failed: ${e.message}`);
    return null;
  }
}

module.exports = { backfillMissingEmbeddings, runBackfill, canEmbed };
