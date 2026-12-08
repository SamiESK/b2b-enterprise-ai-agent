import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const T = require_('../textNormalize');
const F = require_('../companyFeatures');

describe('Arabic search text is normalized the same way for the query and the stored text', () => {
  it('alef forms, taa marbuta, alef maqsura, diacritics, tatweel and Arabic-Indic digits', () => {
    expect(T.normalizeSearch('أحمد')).toBe(T.normalizeSearch('احمد'));
    expect(T.normalizeSearch('إبراهيم')).toBe('ابراهيم');
    expect(T.normalizeSearch('آمنة')).toBe('امنه');
    expect(T.normalizeSearch('مدرسة')).toBe(T.normalizeSearch('مدرسه'));
    expect(T.normalizeSearch('مستشفى')).toBe('مستشفي');
    expect(T.normalizeSearch('مُحَمَّد')).toBe('محمد');
    expect(T.normalizeSearch('مـــحمد')).toBe('محمد');
    expect(T.normalizeSearch('٢٠٢٦ و ۱۸')).toBe('2026 و 18');
    expect(T.normalizeSearch('Budget Q3')).toBe('budget q3');
  });

  it('keyword words keep Arabic letters, drop Arabic and English stop words, and strip the article from the query', () => {
    expect(T.keywordWords('ما هي ميزانية المستشفى في عام ٢٠٢٦؟')).toEqual(['ميزانيه', 'مستشفي', 'عام', '2026']);
    expect(T.keywordWords('والتقرير للمدرسة')).toEqual(['تقرير', 'مدرسه']);
    expect(T.keywordWords('what is the offsite budget', { stopwords: new Set(['what', 'the']) })).toEqual(['offsite', 'budget']);
    expect(T.keywordWords('100% of_the %x', { minLength: 1 })).toEqual(['100', 'of', 'the', 'x']);
  });

  it('one SQL function, no stored column: nothing in the migrations alters or rewrites a table', () => {
    expect(T.SEARCH_TEXT_MIGRATIONS).toHaveLength(1);
    expect(T.SEARCH_TEXT_MIGRATIONS[0]).toMatch(/CREATE OR REPLACE FUNCTION qm_search_text\(t text\)[\s\S]*IMMUTABLE/);
    expect(T.SEARCH_TEXT_MIGRATIONS.join('\n')).not.toMatch(/ALTER TABLE|GENERATED|\bsearch_text\b/);
    expect(require_('../migrations').STATEMENTS.slice(-1)).toEqual([...T.SEARCH_TEXT_MIGRATIONS]);
    expect(T.SEARCH_EXPR).toEqual({ user_memory: 'qm_search_text(content)', memory_chunks: 'qm_search_text(content)', notes: "qm_search_text(title || ' ' || body)" });
  });

  it('the indexes are built one at a time, concurrently, outside a transaction; a valid one is kept, a broken one is rebuilt, and no pg_trgm is a warning, not a failure', async () => {
    const run = async ({ trgm = 'public', state = {} } = {}) => {
      const sql = [];
      const warn = [];
      const query = async (q, params) => {
        sql.push(q);
        if (/FROM pg_extension/.test(q)) return { rows: trgm ? [{ s: trgm }] : [] };
        if (/FROM pg_index/.test(q)) return { rows: params[0] in state ? [{ valid: state[params[0]] }] : [] };
        return { rows: [] };
      };
      const r = await T.ensureSearchIndexes(query, { log: { warn: (m) => warn.push(m) } });
      return { sql, warn, r };
    };
    const fresh = await run();
    const creates = fresh.sql.filter((q) => /CREATE INDEX/.test(q));
    expect(creates).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_memory_search_trgm ON user_memory USING gin ((qm_search_text(content)) "public".gin_trgm_ops)',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memory_chunks_search_trgm ON memory_chunks USING gin ((qm_search_text(content)) "public".gin_trgm_ops)',
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notes_search_trgm ON notes USING gin ((qm_search_text(title || ' ' || body)) \"public\".gin_trgm_ops)",
    ]);
    expect(fresh.sql.some((q) => /BEGIN|DO \$\$|ALTER TABLE/.test(q))).toBe(false);
    const again = await run({ state: { idx_user_memory_search_trgm: true, idx_memory_chunks_search_trgm: false, idx_notes_search_trgm: true } });
    expect(again.sql.filter((q) => /INDEX CONCURRENTLY/.test(q))).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS idx_memory_chunks_search_trgm',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memory_chunks_search_trgm ON memory_chunks USING gin ((qm_search_text(content)) "public".gin_trgm_ops)',
    ]);
    const none = await run({ trgm: null });
    expect(none.sql.some((q) => /CREATE INDEX/.test(q))).toBe(false);
    expect(none.warn.join(' ')).toMatch(/pg_trgm is not installed/);
  });

  it('they are built after the server starts listening, in the background, never inside the migrations', () => {
    const fs = require_('node:fs');
    expect(fs.readFileSync(require_.resolve('../migrations'), 'utf8')).not.toMatch(/SearchIndexes/);
    expect(fs.readFileSync(require_.resolve('../index'), 'utf8')).toMatch(/startBackgroundJobs\(\);\s*if \(mayMigrate\) require\('\.\/textNormalize'\)\.buildSearchIndexesInBackground\(\);/);
  });

  it('a server where no company has the switch on builds nothing: no lock is taken and no index is made', async () => {
    const sql = [];
    const client = { query: async (q, params) => { sql.push([q, params]); return { rows: [] }; }, release: () => sql.push(['release']) };
    const r = await T.buildSearchIndexes({ pool: { connect: async () => client }, log: { warn: () => {} } });
    expect(r).toEqual({ made: [], problems: [], skipped: 'unused' });
    expect(sql[0]).toEqual(['SELECT 1 FROM company_features WHERE feature = $1 AND enabled LIMIT 1', ['arabicText']]);
    expect(sql.slice(1)).toEqual([['release']]);
  });

  it('turning the switch on for a company starts the build in the background, only where the server may change its database', async () => {
    const fs = require_('node:fs');
    expect(fs.readFileSync(require_.resolve('../routes/admin'), 'utf8')).toMatch(/const r = await companyFeatures\.set\(company\.id, req\.body\);[\s\S]*?if \(r\.changed\.includes\('arabicText'\) && r\.features\.arabicText\.on\) require\('\.\.\/textNormalize'\)\.buildSearchIndexesInBackground\(\);\s*res\.json\(/);
    const calls = [];
    const build = async () => { calls.push('build'); return { made: [] }; };
    expect(T.buildSearchIndexesInBackground({ env: {}, build })).toBe(null);
    expect(T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'false' }, build })).toBe(null);
    await T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'true' }, build });
    await T.buildSearchIndexesInBackground({ env: { ECS_CONTAINER_METADATA_URI_V4: 'x' }, build });
    expect(calls).toEqual(['build', 'build']);
    const warn = [];
    const failed = await T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'true' }, build: async () => { throw new Error('db down'); }, log: { warn: (m) => warn.push(m) } });
    expect(failed).toBe(null);
    expect(warn).toEqual(['[DB] search indexes not built: db down']);
  });

  it('an index a build could not make (a timed-out build leaves it invalid) is tried again in the background, without a restart, a set number of times', async () => {
    const results = [{ made: [], problems: ['x'], retry: true }, { made: [], problems: ['x'], retry: true }, { made: ['idx_notes_search_trgm'], problems: [] }];
    const calls = [];
    const warn = [];
    const build = async () => { calls.push('build'); return results[calls.length - 1] || { made: [], problems: [] }; };
    await T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'true' }, build, log: { warn: (m) => warn.push(m) }, retryMs: 5 });
    for (let i = 0; i < 50 && calls.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toEqual(['build', 'build', 'build']);
    expect(warn).toEqual(['[DB] Arabic search indexes: trying again in 0 seconds (6 tries left)', '[DB] Arabic search indexes: trying again in 0 seconds (5 tries left)']);
    const capped = [];
    await T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'true' }, build: async () => { capped.push(1); return { made: [], problems: ['x'], retry: true }; }, log: { warn: () => {} }, retries: 1, retryMs: 5 });
    await new Promise((r) => setTimeout(r, 80));
    expect(capped.length).toBe(2);
    const noTrgm = [];
    await T.buildSearchIndexesInBackground({ env: { RUN_MIGRATIONS: 'true' }, build: async () => { noTrgm.push(1); return { made: [], problems: ['pg_trgm is not installed'] }; }, log: { warn: () => {} }, retryMs: 5 });
    await new Promise((r) => setTimeout(r, 40));
    expect(noTrgm.length).toBe(1);
  });

  it('one server builds them at a time, with a lock timeout so a long transaction cannot hold it forever', async () => {
    const sql = [];
    const client = { query: async (q) => { sql.push(q); if (/FROM company_features/.test(q)) return { rows: [{ '?column?': 1 }] }; if (/pg_try_advisory_lock/.test(q)) return { rows: [{ ok: true }] }; if (/FROM pg_extension/.test(q)) return { rows: [] }; return { rows: [] }; }, release: () => sql.push('release') };
    await T.buildSearchIndexes({ pool: { connect: async () => client }, lockTimeoutMs: 5000, log: { warn: () => {} } });
    expect(sql[1]).toMatch(/pg_try_advisory_lock/);
    expect(sql).toContain('SET lock_timeout = 5000');
    expect(sql.slice(-3)).toEqual(['RESET lock_timeout', 'SELECT pg_advisory_unlock($1)', 'release']);
    const busy = [];
    const other = { query: async (q) => { busy.push(q); return { rows: [{ ok: false }] }; }, release: () => busy.push('release') };
    expect((await T.buildSearchIndexes({ pool: { connect: async () => other } })).skipped).toBe('busy');
    expect(busy.some((q) => /CREATE INDEX|SET lock_timeout/.test(q))).toBe(false);
  });
});

describe('notes search words', () => {
  const A = require_('../aiAppsFormat');
  it('with Arabic on, the query is normalized like the stored text, Arabic stop words go and the article is dropped', () => {
    expect(A.searchWords('ما هي ميزانية المستشفى؟', { arabic: true })).toEqual(['ميزانيه', 'مستشفي']);
    expect(A.likePatterns('التقارير', { arabic: true })).toEqual(['%تقارير%']);
    expect(A.likePatterns('مدرسة', { arabic: true })).toEqual(['%مدرسه%']);
    expect(A.searchWords('the offsite budgets', { arabic: true })).toEqual(['offsite', 'budget']);
  });
  it('without it, notes search words are as before', () => {
    expect(A.searchWords('ما هي ميزانية المستشفى؟')).toEqual(['ميزانية', 'المستشفى']);
    expect(A.searchWords('the offsite budgets')).toEqual(['offsite', 'budget']);
  });
});

describe('the arabicText company switch', () => {
  it('is off unless set, and an off switch is not told to the model as a turned-off feature', () => {
    expect(F.KEYS).toContain('arabicText');
    expect(F.view([]).arabicText).toEqual({ on: false, since: null });
    expect(F.offNote(F.view([]))).not.toMatch(/arabic|undefined/i);
  });

  it('is read per company and fails closed to the old behaviour', async () => {
    expect(await T.enabledFor(null)).toBe(false);
    expect(await T.enabledFor({ id: 'c1' }, { isOn: async (id, f) => id === 'c1' && f === 'arabicText' })).toBe(true);
    expect(await T.enabledFor({ id: 'c1' }, { isOn: async () => { throw new Error('db down'); } })).toBe(false);
  });
});

describe('the model is told which language to answer in', () => {
  it('one rule for any language: the language of the user\'s message, files in the language asked for', () => {
    const P = require_('../actionEngine').__prompt;
    for (const prompt of [P.COMBINED_SYSTEM_PROMPT, P.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS, P.livePrompt({})]) {
      expect(prompt).toMatch(/LANGUAGE: what you say TO the user .* is in the language the user wrote their message in, whatever that language is/);
      expect(prompt).toMatch(/a draft, a reply, a message to send, a rewrite or a fix of existing text\) follows the language of the thread it answers or of the text being changed, unless the user names a language/);
    }
    const prompt = P.COMBINED_SYSTEM_PROMPT;
    expect(prompt).toMatch(/A file you make is written in the language they ask for/);
  });
});
