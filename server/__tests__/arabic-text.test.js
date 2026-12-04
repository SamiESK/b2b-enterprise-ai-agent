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

  it('the stored column is a generated column from one SQL function, added only if missing', () => {
    expect(T.SEARCH_TEXT_MIGRATIONS[0]).toMatch(/CREATE OR REPLACE FUNCTION qm_search_text\(t text\)[\s\S]*IMMUTABLE/);
    for (const table of ['user_memory', 'memory_chunks']) {
      expect(T.SEARCH_TEXT_MIGRATIONS.some((s) => s.includes(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (qm_search_text(content)) STORED`)), table).toBe(true);
    }
    expect(require_('../migrations').STATEMENTS.slice(-T.SEARCH_TEXT_MIGRATIONS.length)).toEqual([...T.SEARCH_TEXT_MIGRATIONS]);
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
  it('notes get a generated search column from title and body', () => {
    expect(T.SEARCH_TEXT_MIGRATIONS.some((s) => s.includes(`ALTER TABLE notes ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (qm_search_text(title || ' ' || body)) STORED`))).toBe(true);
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
      expect(prompt).toMatch(/LANGUAGE: answer in the language the user wrote their message in, whatever that language is/);
    }
    const prompt = P.COMBINED_SYSTEM_PROMPT;
    expect(prompt).toMatch(/A file you make is written in the language they ask for/);
  });
});
