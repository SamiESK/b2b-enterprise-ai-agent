'use strict';


const { pool } = require('./db');
const logger = require('./logger');
const { embeddingSettings } = require('./embeddings');

const TABLES = ['user_memory', 'memory_chunks'];
const NIL = '00000000-0000-0000-0000-000000000000';

function canEmbed(env = process.env) {
  let s;
  try { s = embeddingSettings(env); } catch { return false; }
  return s.provider === 'tei' || !!env.VOYAGE_API_KEY;
}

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
        done.stopped = `embed_failed: ${e.message}`;
        return done;
      }
      for (let i = 0; i < rows.length; i++) {
        const v = vectors && vectors[i];
        if (!Array.isArray(v) || v.length !== dims) continue;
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
