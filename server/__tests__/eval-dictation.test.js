import { describe, it, expect } from 'vitest';

const {
  tokenize, editRatio, mineSubstitutions, analyzePairs, formatReport,
} = await import('../scripts/evalDictationLib.js');

describe('tokenize', () => {
  it('splits words and strips edge punctuation, keeping case and apostrophes', () => {
    expect(tokenize("Hey, I'm here.")).toEqual(['Hey', "I'm", 'here']);
  });

  it('strips markdown markers', () => {
    expect(tokenize('use **bold** and `code`')).toEqual(['use', 'bold', 'and', 'code']);
  });

  it('handles empty input', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize(null)).toEqual([]);
  });
});

describe('editRatio', () => {
  it('is 0 for identical wording', () => {
    expect(editRatio('send the file', 'send the file')).toBe(0);
  });

  it('ignores punctuation and casing the cleanup adds', () => {
    expect(editRatio('hey whats the plan for tomorrow', "Hey, what's the plan for tomorrow?")).toBeLessThan(0.2);
  });

  it('grows with real word changes', () => {
    const r = editRatio('send it to bob today', 'send it to alice today');
    expect(r).toBeGreaterThan(0);
    expect(r).toBeLessThan(0.5);
  });

  it('is high when everything changed', () => {
    expect(editRatio('one two three', 'four five six')).toBe(1);
  });
});

describe('mineSubstitutions', () => {
  it('finds real word substitutions (mishears)', () => {
    const { mishears } = mineSubstitutions(
      'open the deep gram dashboard',
      'open the Deepgram dashboard'
    );
    // "deep gram" → "Deepgram" shows up as a sub + del (or similar) — at least one sub
    expect(mishears.length).toBeGreaterThan(0);
  });

  it('reports casing-only fixes as dictionary candidates, not mishears', () => {
    const { mishears, casings } = mineSubstitutions(
      'push it to github now',
      'Push it to GitHub now'
    );
    expect(mishears).toEqual([]);
    expect(casings).toContainEqual({ raw: 'github', cleaned: 'GitHub' });
    // Sentence-start "push"→"Push" is also a casing pair — fine, it gets
    // filtered later by the min-count threshold across many rows.
  });

  it('does not count removed fillers as substitutions', () => {
    const { mishears } = mineSubstitutions('um so uh send the file', 'So send the file');
    expect(mishears).toEqual([]);
  });

  it('skips numeral formatting changes', () => {
    const { mishears } = mineSubstitutions('meet at eight pm', 'meet at 8pm');
    // "eight"→"8pm" involves a numeral — excluded
    expect(mishears.every(s => !/^\d+$/.test(s.cleaned))).toBe(true);
  });
});

describe('analyzePairs', () => {
  const mkRow = (over = {}) => ({
    raw_text: 'hello world', cleaned_text: 'Hello world', confidence: 0.95,
    cleanup_path: 'fast', app_context: 'Slack', word_count: 2,
    skipped_llm: true, model_used: null, created_at: new Date().toISOString(),
    ...over,
  });

  it('counts path distribution and confidence buckets', () => {
    const a = analyzePairs([
      mkRow({ cleanup_path: 'fast', confidence: 0.95 }),
      mkRow({ cleanup_path: 'llm_groq', confidence: 0.65 }),
      mkRow({ cleanup_path: 'llm_groq', confidence: 0.85 }),
      mkRow({ cleanup_path: 'safety_reject', confidence: 0.97 }),
    ]);
    expect(a.total).toBe(4);
    expect(a.paths.llm_groq).toBe(2);
    expect(a.safetyRejects).toBe(1);
    expect(a.confidence.belowRetranscribeThreshold).toBe(1); // 0.65
    expect(a.confidence.belowFastPathGate).toBe(2);          // 0.65 + 0.85
  });

  it('flags confident-but-heavily-edited rows (STT confidently wrong)', () => {
    const a = analyzePairs([
      mkRow({
        raw_text: 'the quick brown fox jumps over the lazy dog',
        cleaned_text: 'a slow red cat walks under a sleepy hound today',
        confidence: 0.96,
        cleanup_path: 'llm_groq',
      }),
      mkRow(), // benign row
    ]);
    expect(a.editRatio.confidentButHeavilyEdited).toBe(1);
  });

  it('aggregates recurring dictionary candidates above the min count', () => {
    const rows = [
      mkRow({ raw_text: 'check quickmind logs', cleaned_text: 'Check QuickMind logs' }),
      mkRow({ raw_text: 'restart quickmind now', cleaned_text: 'Restart QuickMind now' }),
      mkRow({ raw_text: 'open zoom', cleaned_text: 'Open Zoom' }), // only once → filtered
    ];
    const a = analyzePairs(rows, { minSubCount: 2 });
    expect(a.dictionaryCandidates).toContainEqual({ fix: 'quickmind → QuickMind', count: 2 });
    expect(a.dictionaryCandidates.find(c => c.fix.includes('zoom'))).toBeUndefined();
  });

  it('lists worst samples sorted by lowest confidence', () => {
    const a = analyzePairs([
      mkRow({ confidence: 0.99, raw_text: 'fine', cleaned_text: 'Fine' }),
      mkRow({ confidence: 0.41, raw_text: 'garbled words here', cleaned_text: 'Something else entirely' }),
      mkRow({ confidence: 0.70, raw_text: 'meh', cleaned_text: 'Meh' }),
    ], { worstSamples: 2 });
    expect(a.worstSamples).toHaveLength(2);
    expect(a.worstSamples[0].confidence).toBe(0.41);
    expect(a.worstSamples[1].confidence).toBe(0.70);
  });

  it('handles empty input', () => {
    const a = analyzePairs([]);
    expect(a.total).toBe(0);
    expect(a.confidence.p50).toBeNull();
  });
});

describe('formatReport', () => {
  it('produces a readable report with the key sections', () => {
    const a = analyzePairs([
      { raw_text: 'um check the api', cleaned_text: 'Check the API', confidence: 0.88, cleanup_path: 'llm_groq', app_context: 'Notion' },
      { raw_text: 'check the api again', cleaned_text: 'Check the API again', confidence: 0.93, cleanup_path: 'fast', app_context: 'Notion' },
    ]);
    const report = formatReport(a);
    expect(report).toContain('Dictation Accuracy Report');
    expect(report).toContain('Cleanup path distribution');
    expect(report).toContain('STT confidence');
    expect(report).toContain('How to read this');
  });
});
