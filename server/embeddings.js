'use strict';


const { MODELS } = require('./config');

const PROVIDERS = ['voyage', 'tei'];
const DEFAULT_DIMS = { voyage: 1536, tei: 1024 };
const DEFAULT_TEI_MODEL = 'Qwen/Qwen3-Embedding-0.6B';
const MAX_DIMS = 2000;

function _posInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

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
    queryPrompt: env.EMBEDDINGS_QUERY_PROMPT !== undefined ? env.EMBEDDINGS_QUERY_PROMPT : 'query',
    documentPrompt: env.EMBEDDINGS_DOCUMENT_PROMPT || '',
    batch: _posInt(env.EMBEDDINGS_BATCH, 32),
    maxChars: _posInt(env.EMBEDDINGS_MAX_CHARS, 2000),
    timeoutMs: _posInt(env.EMBEDDINGS_TIMEOUT_MS, 60000),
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
    throw new EmbeddingError(`TEI at ${s.url} did not answer: ${e.message}`, { retryable: true });
  }
  if (res.ok) return res.json();
  let detail = '';
  try { const j = await res.json(); detail = j && (j.error || j.message) ? `: ${j.error || j.message}` : ''; } catch { }
  const hint = res.status === 413
    ? ` (more texts in one request than TEI takes: EMBEDDINGS_BATCH must not exceed TEI's MAX_CLIENT_BATCH_SIZE)`
    : res.status === 422 && body.prompt_name
      ? ` (is "${body.prompt_name}" one of ${s.model}'s prompts? set EMBEDDINGS_QUERY_PROMPT / EMBEDDINGS_DOCUMENT_PROMPT)`
      : '';
  throw new EmbeddingError(`TEI refused the texts (HTTP ${res.status})${detail}${hint}`, {
    status: res.status,
    retryable: res.status === 429 || res.status === 502 || res.status === 503,
  });
}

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

const VECTOR_COLUMNS = [['user_memory', 'embedding'], ['memory_chunks', 'embedding'], ['kb_chunks', 'embedding']];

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
      await query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE vector(${dims})`);
      changed.push(`${table}.${column}: ${have} -> ${dims}`);
    } else {
      problems.push(`${table}.${column} holds ${n} vector(s) of ${have} numbers and the embedding model gives ${dims}: search cannot use them until they are made again with this model`);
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
