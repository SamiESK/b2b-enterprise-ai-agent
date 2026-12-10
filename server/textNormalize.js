'use strict';

const FEATURE = 'arabicText';

const ALEF = /[\u0622\u0623\u0625\u0671]/g;
const MARKS = /[\u064B-\u065F\u0670\u0640]/g;
const DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const PREFIX = /^(?:[\u0648\u0641]?(?:[\u0628\u0643\u0644]?\u0627\u0644|\u0644\u0644))(?=[\p{L}\p{N}]{3})/u;

const ARABIC_STOPWORDS = new Set([
  'في', 'من', 'الي', 'علي', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'تلك', 'التي', 'الذي', 'الذين',
  'كان', 'كانت', 'يكون', 'هل', 'ما', 'ماذا', 'لماذا', 'كيف', 'متي', 'اين', 'اي', 'او', 'ثم',
  'لكن', 'بعد', 'قبل', 'عند', 'كل', 'بعض', 'غير', 'بين', 'حتي', 'لقد', 'قد', 'انا', 'انت',
  'نحن', 'هو', 'هي', 'هم', 'لي', 'لنا', 'له', 'لها', 'عندي', 'اريد', 'ابغي', 'ممكن', 'لو',
]);

function normalizeSearch(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(MARKS, '')
    .replace(ALEF, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(DIGITS, (d) => String((d.charCodeAt(0) - (d.charCodeAt(0) >= 0x06F0 ? 0x06F0 : 0x0660))));
}

const isArabicWord = (w) => ARABIC.test(w);

const stripArabicPrefix = (w) => (ARABIC.test(w) ? w.replace(PREFIX, '') : w);

function keywordWords(text, { minLength = 3, stopwords = new Set() } = {}) {
  const words = normalizeSearch(text).match(/[\p{L}\p{N}]+/gu) || [];
  const out = [];
  for (const raw of words) {
    if (stopwords.has(raw) || ARABIC_STOPWORDS.has(raw)) continue;
    const w = stripArabicPrefix(raw);
    if (w.length < minLength) continue;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

const SQL_FUNCTION = 'qm_search_text';

const SEARCH_TEXT_MIGRATIONS = Object.freeze([
  `CREATE OR REPLACE FUNCTION ${SQL_FUNCTION}(t text) RETURNS text
     LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $fn$
     SELECT translate(
       regexp_replace(lower(t), '[\\u064B-\\u065F\\u0670\\u0640]', '', 'g'),
       'آأإٱىة٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹',
       'اااايه01234567890123456789')
   $fn$`,
]);

const SEARCH_EXPR = Object.freeze({
  user_memory: `${SQL_FUNCTION}(content)`,
  memory_chunks: `${SQL_FUNCTION}(content)`,
  notes: `${SQL_FUNCTION}(title || ' ' || body)`,
});

const SEARCH_INDEXES = Object.freeze(Object.entries(SEARCH_EXPR).map(([table, expr]) => Object.freeze({ name: `idx_${table}_search_trgm`, table, expr })));

async function ensureSearchIndexes(query, { log = console } = {}) {
  const made = [], problems = [];
  let schema = null, retry = false;
  try {
    const { rows } = await query(`SELECT n.nspname AS s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`);
    schema = rows[0] ? rows[0].s : null;
  } catch (e) { problems.push(`pg_trgm check failed: ${e.message}`); }
  if (!schema && !problems.length) problems.push('pg_trgm is not installed: Arabic keyword search stays unindexed');
  for (const ix of schema ? SEARCH_INDEXES : []) {
    try {
      const { rows } = await query('SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1', [ix.name]);
      if (rows[0] && rows[0].valid) continue;
      if (rows[0]) await query(`DROP INDEX CONCURRENTLY IF EXISTS ${ix.name}`);
      await query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ix.name} ON ${ix.table} USING gin ((${ix.expr}) "${schema.replace(/"/g, '""')}".gin_trgm_ops)`);
      made.push(ix.name);
    } catch (e) {
      retry = true;
      problems.push(`${ix.name} not created (${e.message}): Arabic keyword search on ${ix.table} stays unindexed`);
    }
  }
  for (const p of problems) log.warn(`[DB] ${p}`);
  return retry ? { made, problems, retry } : { made, problems };
}

const SEARCH_INDEX_LOCK_KEY = 727274120;

async function featureInUse(query) {
  const { rows } = await query('SELECT 1 FROM company_features WHERE feature = $1 AND enabled LIMIT 1', [FEATURE]);
  return rows.length > 0;
}

async function buildSearchIndexes({ pool = require('./db').pool, lockTimeoutMs = 120000, log = console } = {}) {
  const c = await pool.connect();
  let locked = false;
  try {
    if (!(await featureInUse((sql, params) => c.query(sql, params)))) return { made: [], problems: [], skipped: 'unused' };
    locked = (await c.query('SELECT pg_try_advisory_lock($1) AS ok', [SEARCH_INDEX_LOCK_KEY])).rows[0].ok === true;
    if (!locked) return { made: [], problems: [], skipped: 'busy' };
    await c.query(`SET lock_timeout = ${Math.max(1000, Math.floor(Number(lockTimeoutMs) || 0))}`);
    const r = await ensureSearchIndexes((sql, params) => c.query(sql, params), { log });
    if (r.made.length && typeof log.info === 'function') log.info(`[DB] Arabic search indexes built: ${r.made.join(', ')}`);
    return r;
  } finally {
    if (locked) {
      try { await c.query('RESET lock_timeout'); } catch { }
      try { await c.query('SELECT pg_advisory_unlock($1)', [SEARCH_INDEX_LOCK_KEY]); } catch { }
    }
    c.release();
  }
}

const mayBuildIndexes = (env = process.env) => Boolean(env.ECS_CONTAINER_METADATA_URI_V4) || env.RUN_MIGRATIONS === 'true';

const RETRY_MS = 10 * 60 * 1000;
const RETRIES = 6;

function buildSearchIndexesInBackground({ env = process.env, build = buildSearchIndexes, log = console, retries = RETRIES, retryMs = RETRY_MS } = {}) {
  if (!mayBuildIndexes(env)) return null;
  return Promise.resolve().then(() => build({ log })).then((r) => {
    if (r && r.retry && retries > 0) {
      log.warn(`[DB] Arabic search indexes: trying again in ${Math.round(retryMs / 1000)} seconds (${retries} tries left)`);
      const t = setTimeout(() => buildSearchIndexesInBackground({ env, build, log, retries: retries - 1, retryMs }), retryMs);
      if (t && typeof t.unref === 'function') t.unref();
    }
    return r;
  }).catch((e) => { log.warn(`[DB] search indexes not built: ${e.message}`); return null; });
}

async function enabledFor(company, { isOn } = {}) {
  if (!company || !company.id) return false;
  const check = isOn || require('./companyFeatures').isOn;
  try { return (await check(company.id, FEATURE)) === true; } catch { return false; }
}

module.exports = { FEATURE, normalizeSearch, keywordWords, stripArabicPrefix, isArabicWord, enabledFor, SQL_FUNCTION, SEARCH_EXPR, SEARCH_INDEXES, SEARCH_TEXT_MIGRATIONS, ensureSearchIndexes, buildSearchIndexes, buildSearchIndexesInBackground, mayBuildIndexes, featureInUse, ARABIC_STOPWORDS };
