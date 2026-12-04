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
  `ALTER TABLE user_memory ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (${SQL_FUNCTION}(content)) STORED`,
  `ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (${SQL_FUNCTION}(content)) STORED`,
  `ALTER TABLE notes ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (${SQL_FUNCTION}(title || ' ' || body)) STORED`,
  `DO $$
   DECLARE s TEXT;
   BEGIN
     SELECT n.nspname INTO s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'pg_trgm';
     IF s IS NOT NULL THEN
       EXECUTE format('CREATE INDEX IF NOT EXISTS idx_notes_search_trgm ON notes USING gin (search_text %I.gin_trgm_ops)', s);
       EXECUTE format('CREATE INDEX IF NOT EXISTS idx_user_memory_search_trgm ON user_memory USING gin (search_text %I.gin_trgm_ops)', s);
       EXECUTE format('CREATE INDEX IF NOT EXISTS idx_memory_chunks_search_trgm ON memory_chunks USING gin (search_text %I.gin_trgm_ops)', s);
     END IF;
   EXCEPTION WHEN OTHERS THEN
     RAISE NOTICE 'search_text trigram indexes not created (%), Arabic keyword retrieval stays unindexed', SQLERRM;
   END $$`,
]);

async function enabledFor(company, { isOn } = {}) {
  if (!company || !company.id) return false;
  const check = isOn || require('./companyFeatures').isOn;
  try { return (await check(company.id, FEATURE)) === true; } catch { return false; }
}

module.exports = { FEATURE, normalizeSearch, keywordWords, stripArabicPrefix, isArabicWord, enabledFor, SQL_FUNCTION, SEARCH_TEXT_MIGRATIONS, ARABIC_STOPWORDS };
