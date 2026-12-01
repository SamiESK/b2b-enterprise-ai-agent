'use strict';

/**
 * embeddings.js — which service turns text into vectors for memory search,
 * and how many numbers a vector has (ADR 0046).
 *
 *   voyage (the default): Voyage AI's API, voyage-large-2, 1536 numbers a
 *     text. QuickMind's own servers.
 *   tei: Hugging Face's Text Embeddings Inference, running beside the API on a
 *     company's own server (infra/host/stack/compose.selfhost.yaml). No text
 *     leaves the machine and nothing is billed.
 *
 * THE SIZE BELONGS TO THE DATABASE. user_memory.embedding and
 * memory_chunks.embedding are vector(N) columns built from embeddingDims()
 * (migrations.js), and every stored vector must have N numbers. So a server
 * keeps one model for life: while it has stored no vectors, a changed model
 * resizes the columns at boot (alignVectorColumns); after that a different size
 * is refused at boot with a sentence, never mixed in.
 *
 * A QUESTION AND A PASSAGE ARE NOT ENCODED ALIKE by the models a self-hosted
 * server runs (Qwen3-Embedding asks for an instruction before a search query
 * and none before a passage). kind: 'query' marks the text searched WITH;
 * everything stored is a 'document'. Voyage's model here takes no such hint,
 * so for it the kind changes nothing.
 */

const { MODELS } = require('./config');

const PROVIDERS = ['voyage', 'tei'];
// voyage-large-2; Qwen/Qwen3-Embedding-0.6B (TEI's own quick-start model).
const DEFAULT_DIMS = { voyage: 1536, tei: 1024 };
const DEFAULT_TEI_MODEL = 'Qwen/Qwen3-Embedding-0.6B';
// pgvector indexes a `vector` column with HNSW up to 2,000 numbers.
const MAX_DIMS = 2000;

function _posInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * The embedding settings, from the environment. Throws a sentence for a
 * setting that would otherwise fail later and quietly: an unknown provider (a
 * typo must not send a company's text to a service it did not choose) or a
 * size pgvector cannot index.
 */
function embeddingSettings(env = process.env) {
  const provider = String(env.EMBEDDINGS_PROVIDER || 'voyage').trim().toLowerCase();
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`EMBEDDINGS_PROVIDER=${env.EMBEDDINGS_PROVIDER} is not one QuickMind knows: use voyage or tei`);
  }
  const dims = env.EMBEDDINGS_DIMS ? Number(env.EMBEDDINGS_DIMS) : DEFAULT_DIMS[provider];
  if (!Number.isInteger(dims) || dims < 1 || dims > MAX_DIMS) {
    throw new Error(`EMBEDDINGS_DIMS=${env.EMBEDDINGS_DIMS} must be a whole number from 1 to ${MAX_DIMS}`);
  }
  if (provider === 'voyage') return { provider, local: false, dims, model: MODELS.embedding };
  return {
    provider,
    local: true,
    dims,
    model: env.EMBEDDINGS_MODEL || DEFAULT_TEI_MODEL,
    url: String(env.EMBEDDINGS_URL || 'http://tei:80').replace(/\/+$/, ''),
    // Names of the model's own prompts (its sentence-transformers config).
    // Empty means none. Qwen3-Embedding: 'query' for a search, none for text.
    queryPrompt: env.EMBEDDINGS_QUERY_PROMPT !== undefined ? env.EMBEDDINGS_QUERY_PROMPT : 'query',
    documentPrompt: env.EMBEDDINGS_DOCUMENT_PROMPT || '',
    // TEI takes 32 texts a request unless started with a larger
    // MAX_CLIENT_BATCH_SIZE (compose.selfhost.yaml keeps the two equal).
    batch: _posInt(env.EMBEDDINGS_BATCH, 32),
    // A CPU's time grows with the text: past this many characters a text is
    // searched by its start (about 500 tokens). Memory chunks are 1,500.
    maxChars: _posInt(env.EMBEDDINGS_MAX_CHARS, 2000),
    timeoutMs: _posInt(env.EMBEDDINGS_TIMEOUT_MS, 60000),
    // More texts than this in one attachment search, and the search is
    // skipped: the attachment goes to the answer whole (rag.js).
    ragMaxTexts: _posInt(env.EMBEDDINGS_RAG_MAX_TEXTS, 64),
  };
}

function embeddingDims(env = process.env) { return embeddingSettings(env).dims; }

class EmbeddingError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'EmbeddingError';
    this.status = status;
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function _teiPost(s, body, { fetchImpl, timeoutMs }) {
  let res;
  try {
    res = await fetchImpl(`${s.url}/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // Not up yet (a new server downloads its model first), restarting, or
    // slower than the wait.
    throw new EmbeddingError(`TEI at ${s.url} did not answer: ${e.message}`, { retryable: true });
  }
  if (res.ok) return res.json();
  let detail = '';
  try { const j = await res.json(); detail = j && (j.error || j.message) ? `: ${j.error || j.message}` : ''; } catch { /* no JSON body */ }
  const hint = res.status === 413
    ? ` (more texts in one request than TEI takes: EMBEDDINGS_BATCH must not exceed TEI's MAX_CLIENT_BATCH_SIZE)`
    : res.status === 422 && body.prompt_name
      ? ` (is "${body.prompt_name}" one of ${s.model}'s prompts? set EMBEDDINGS_QUERY_PROMPT / EMBEDDINGS_DOCUMENT_PROMPT)`
      : '';
  throw new EmbeddingError(`TEI refused the texts (HTTP ${res.status})${detail}${hint}`, {
    status: res.status,
    // 429: TEI's queue is full; 502/503: it is starting or behind a restart.
    retryable: res.status === 429 || res.status === 502 || res.status === 503,
  });
}

/**
 * Vectors for texts from TEI, in order, `batch` texts a request. A search
 * query waits at most `queryTimeoutMs` and is tried twice: a command is
 * waiting on it, and memory search has a keyword fallback. Stored text waits
 * longer and is tried more: nobody is waiting on it.
 */
async function teiEmbed(texts, {
  kind = 'document',
  settings = embeddingSettings(),
  fetchImpl = fetch,
  queryTimeoutMs = 15000,
  attempts = kind === 'query' ? 2 : 4,
  baseDelayMs = 1000,
} = {}) {
  const s = settings;
  const prompt = kind === 'query' ? s.queryPrompt : s.documentPrompt;
  const timeoutMs = kind === 'query' ? Math.min(s.timeoutMs, queryTimeoutMs) : s.timeoutMs;
  const out = [];
  for (let i = 0; i < texts.length; i += s.batch) {
    // An empty input is refused by some tokenizers; a space is nothing to find.
    const inputs = texts.slice(i, i + s.batch).map((t) => String(t == null ? '' : t).slice(0, s.maxChars) || ' ');
    const body = { inputs, normalize: true, truncate: true };
    if (prompt) body.prompt_name = prompt;
    let vectors;
    for (let attempt = 1; ; attempt++) {
      try { vectors = await _teiPost(s, body, { fetchImpl, timeoutMs }); break; }
      catch (e) {
        if (!e.retryable || attempt >= attempts) throw e;
        await sleep(baseDelayMs * 2 ** (attempt - 1));
      }
    }
    if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
      throw new EmbeddingError(`TEI answered ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for ${inputs.length} texts`);
    }
    for (const v of vectors) {
      if (!Array.isArray(v) || v.length !== s.dims) {
        throw new EmbeddingError(`${s.model} gives ${Array.isArray(v) ? v.length : 'no'} numbers a text, and this server's database holds ${s.dims} (EMBEDDINGS_DIMS)`);
      }
      out.push(v);
    }
  }
  return out;
}

/**
 * Make the database's vector columns the size the model gives, where that is
 * safe: a column that has stored no vector yet is resized (a new server whose
 * model was changed in its settings). One that has is left alone and named in
 * the returned problems, which the caller logs: those vectors would have to be
 * made again with the new model.
 *
 * `query(sql, params)` runs on the migration's one session.
 */
const VECTOR_COLUMNS = [['user_memory', 'embedding'], ['memory_chunks', 'embedding']];

async function alignVectorColumns(query, dims = embeddingDims()) {
  const changed = [];
  const problems = [];
  for (const [table, column] of VECTOR_COLUMNS) {
    const r = await query(
      `SELECT a.atttypmod AS dims FROM pg_attribute a
        WHERE a.attrelid = to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
      [table, column],
    );
    if (!r.rows.length) continue;
    const have = Number(r.rows[0].dims);
    if (have === dims) continue;
    const used = await query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} IS NOT NULL`);
    const n = used.rows[0].n;
    if (n === 0) {
      // The HNSW index on the column is rebuilt with it, empty.
      await query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE vector(${dims})`);
      changed.push(`${table}.${column}: ${have} -> ${dims}`);
    } else {
      problems.push(`${table}.${column} holds ${n} vector(s) of ${have} numbers and the embedding model gives ${dims}: memory search cannot use them until they are made again with this model`);
    }
  }
  return { changed, problems };
}

module.exports = {
  embeddingSettings,
  embeddingDims,
  teiEmbed,
  alignVectorColumns,
  EmbeddingError,
  DEFAULT_DIMS,
  DEFAULT_TEI_MODEL,
  MAX_DIMS,
};
