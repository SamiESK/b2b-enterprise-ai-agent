// ESM like every other suite here — vitest runs with no globals config, so the
// test primitives are imported explicitly (this file was the lone CommonJS
// holdout, so `describe`/`test`/`expect` were undefined and the whole suite
// failed to load).
import { describe, test, it, expect } from 'vitest';
import {
  buildTranscribeVocabulary,
  extractProperNouns,
  stripKeywordBoost,
  WHISPER_PROMPT_MAX_CHARS,
} from '../transcribeVocabulary';

// ── stripKeywordBoost ─────────────────────────────────────────────────────────
// Nova-3 keyterm takes plain terms; the ':boost' suffix is Nova-2-only syntax.

describe('stripKeywordBoost', () => {
  test('strips integer and decimal boost suffixes', () => {
    expect(stripKeywordBoost('Waseem:2')).toBe('Waseem');
    expect(stripKeywordBoost('pgvector:1.5')).toBe('pgvector');
  });

  test('leaves terms without a boost untouched', () => {
    expect(stripKeywordBoost('QuickMind')).toBe('QuickMind');
  });

  test('only strips a trailing numeric suffix, not colons inside terms', () => {
    expect(stripKeywordBoost('foo:bar')).toBe('foo:bar');
    expect(stripKeywordBoost('foo:bar:2')).toBe('foo:bar');
  });
});

// ── extractProperNouns ────────────────────────────────────────────────────────

describe('extractProperNouns', () => {
  test('extracts ALL-CAPS abbreviations', () => {
    const result = extractProperNouns('Using BLE and HNSW algorithms in the codebase');
    expect(result).toContain('BLE');
    expect(result).toContain('HNSW');
  });

  test('does not extract single-letter caps', () => {
    const result = extractProperNouns('I went to A store');
    expect(result).not.toContain('I');
    expect(result).not.toContain('A');
  });

  test('does not extract sentence-starting words as proper nouns', () => {
    const result = extractProperNouns('The user asked a question. Another one followed.');
    // "Another" starts after ". " — should NOT be extracted
    expect(result).not.toContain('Another');
    expect(result).not.toContain('The');
  });

  test('extracts mid-sentence title-case proper nouns', () => {
    const result = extractProperNouns('The user works on QuickMind at Microsoft every day');
    expect(result).toContain('QuickMind');
    expect(result).toContain('Microsoft');
  });

  test('does not extract common skip words', () => {
    const result = extractProperNouns('Using This And That With Some New Files');
    expect(result).not.toContain('This');
    expect(result).not.toContain('And');
    expect(result).not.toContain('Some');
    expect(result).not.toContain('New');
    expect(result).not.toContain('Files');
  });

  test('extracts camelCase technical identifiers', () => {
    const result = extractProperNouns('The userId field maps to the appContext object');
    expect(result).toContain('userId');
    expect(result).toContain('appContext');
  });

  test('handles empty and null input', () => {
    expect(extractProperNouns('')).toEqual([]);
    expect(extractProperNouns(null)).toEqual([]);
    expect(extractProperNouns(undefined)).toEqual([]);
  });

  test('extracts mixed-case technical terms', () => {
    const result = extractProperNouns('The pgvector extension uses an HNSW index');
    // "HNSW" is all-caps → captured. "pgvector" → camelCase? No: all lowercase.
    // pgvector has no uppercase so it won't be extracted. That's correct — it's not a proper noun.
    expect(result).toContain('HNSW');
  });
});

// ── buildTranscribeVocabulary ─────────────────────────────────────────────────

describe('buildTranscribeVocabulary', () => {
  test('returns empty arrays for empty input', () => {
    const result = buildTranscribeVocabulary();
    expect(result.keywords).toEqual([]);
    expect(result.promptString).toBe('');
  });

  test('includes dictionary words with boost 2 suffix', () => {
    const result = buildTranscribeVocabulary({ dictionaryWords: ['pgvector', 'HNSW'] });
    expect(result.keywords).toContain('pgvector:2');
    expect(result.keywords).toContain('HNSW:2');
  });

  test('includes preference proper nouns with boost 1.5', () => {
    const result = buildTranscribeVocabulary({
      preferenceTexts: ['User works on QuickMind with Electron framework'],
    });
    // QuickMind and Electron appear mid-sentence (after "on" and "with"), so extracted
    const kws = result.keywords;
    expect(kws.some(k => k.startsWith('QuickMind:'))).toBe(true);
    expect(kws.find(k => k.startsWith('QuickMind:'))).toBe('QuickMind:1.5');
  });

  test('includes narrative proper nouns with boost 1', () => {
    const result = buildTranscribeVocabulary({
      narrativeTexts: ['User discussed the Azure deployment with the DevOps team'],
    });
    const kws = result.keywords;
    // "Azure" is title-case mid-sentence, "DevOps" is camelCase
    expect(kws.some(k => k.startsWith('Azure:'))).toBe(true);
    expect(kws.find(k => k.startsWith('Azure:'))).toBe('Azure:1');
  });

  test('prompt string does not exceed WHISPER_PROMPT_MAX_CHARS', () => {
    const manyWords = Array.from({ length: 200 }, (_, i) => `Word${i}Unique`);
    const result = buildTranscribeVocabulary({ dictionaryWords: manyWords });
    expect(result.promptString.length).toBeLessThanOrEqual(WHISPER_PROMPT_MAX_CHARS);
  });

  test('keywords array respects maxKeywords cap', () => {
    const manyWords = Array.from({ length: 200 }, (_, i) => `Term${i}`);
    const result = buildTranscribeVocabulary({ dictionaryWords: manyWords, maxKeywords: 100 });
    expect(result.keywords.length).toBeLessThanOrEqual(100);
  });

  test('custom maxKeywords is respected', () => {
    const words = Array.from({ length: 30 }, (_, i) => `Word${i}`);
    const result = buildTranscribeVocabulary({ dictionaryWords: words, maxKeywords: 10 });
    expect(result.keywords.length).toBeLessThanOrEqual(10);
  });

  test('deduplicates words case-insensitively', () => {
    const result = buildTranscribeVocabulary({
      dictionaryWords: ['BLE'],
      preferenceTexts: ['Uses BLE protocol for communication'],
    });
    // "BLE" is in dictionary (tier1). Preference extraction might also find "BLE" but it
    // should be deduplicated.
    const bleKeywords = result.keywords.filter(k => k.toLowerCase().startsWith('ble:'));
    expect(bleKeywords.length).toBe(1);
  });

  test('dictionary words are never truncated when narratives push over limit', () => {
    const dictWords = ['ImportantWord1', 'ImportantWord2', 'ImportantWord3'];
    // 200 narrative items each potentially generating keywords
    const narratives = Array.from({ length: 50 }, (_, i) =>
      `The NarrativeCompany${i} uses NarrativeTool${i} for NarrativeProcess${i}`
    );
    const result = buildTranscribeVocabulary({
      dictionaryWords: dictWords,
      narrativeTexts: narratives,
      maxKeywords: 20,
    });
    // All 3 dictionary words must be present
    for (const w of dictWords) {
      expect(result.keywords).toContain(`${w}:2`);
    }
    expect(result.keywords.length).toBeLessThanOrEqual(20);
  });

  test('preference words are never truncated when narratives push over limit', () => {
    const prefTexts = ['User works at Anthropic on the Claude team'];
    const narratives = Array.from({ length: 50 }, (_, i) =>
      `The NarrativeCompany${i} uses NarrativeTool${i}`
    );
    const result = buildTranscribeVocabulary({
      preferenceTexts: prefTexts,
      narrativeTexts: narratives,
      maxKeywords: 10,
    });
    // "Anthropic" and "Claude" are mid-sentence title-case nouns from preferences
    const hasAnthropicOrClaude = result.keywords.some(k =>
      k.startsWith('Anthropic:') || k.startsWith('Claude:')
    );
    expect(hasAnthropicOrClaude).toBe(true);
  });

  test('app context is included with preference boost', () => {
    const result = buildTranscribeVocabulary({ appContext: 'Figma, VS Code' });
    expect(result.keywords).toContain('Figma:1.5');
  });

  test('prompt string is comma-separated plain words without boost suffix', () => {
    const result = buildTranscribeVocabulary({ dictionaryWords: ['Alpha', 'Beta', 'Gamma'] });
    const words = result.promptString.split(', ');
    expect(words).toContain('Alpha');
    expect(words).toContain('Beta');
    expect(words).toContain('Gamma');
    // No boost suffixes in promptString
    expect(result.promptString).not.toContain(':2');
  });

  test('custom boost values are applied', () => {
    const result = buildTranscribeVocabulary({
      dictionaryWords: ['TestWord'],
      boostDictionary: 3,
    });
    expect(result.keywords).toContain('TestWord:3');
  });
});
