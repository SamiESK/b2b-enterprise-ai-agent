import { describe, it, expect } from 'vitest';
import { billedDictationSeconds } from '../dictationMeter.js';
import { hit } from '../rateLimit.js';


const OPTS = { maxWordsPerSecond: 6, capSeconds: 600 };
const words = (n) => Array.from({ length: n }, () => 'word').join(' ');

describe('billedDictationSeconds — transcript-derived floor', () => {
  it('honest report at or above the floor is billed as reported (never over-billed)', () => {
    expect(billedDictationSeconds(words(12), 20, OPTS)).toBe(20);
  });

  it('under-reporting is floored up to what the transcript implies (the abuse case)', () => {
    expect(billedDictationSeconds(words(120), 0.5, OPTS)).toBe(20);
  });

  it('an omitted / NaN / negative duration still bills the floor', () => {
    expect(billedDictationSeconds(words(60), undefined, OPTS)).toBe(10);
    expect(billedDictationSeconds(words(60), NaN, OPTS)).toBe(10);
    expect(billedDictationSeconds(words(60), -5, OPTS)).toBe(10);
    expect(billedDictationSeconds(words(60), '0', OPTS)).toBe(10);
  });

  it('a client-sent wordCount is irrelevant — the count comes from the transcript', () => {
    expect(billedDictationSeconds.length).toBe(3);
    expect(billedDictationSeconds(words(90), 0, OPTS)).toBe(15);
  });

  it('empty/whitespace transcript with no reported time bills nothing', () => {
    expect(billedDictationSeconds('', 0, OPTS)).toBe(0);
    expect(billedDictationSeconds('   \n  ', undefined, OPTS)).toBe(0);
  });

  it('is capped per report, whether the spike comes from the client or the floor', () => {
    expect(billedDictationSeconds(words(10), 99999, OPTS)).toBe(600);
    expect(billedDictationSeconds(words(100000), 0, OPTS)).toBe(600);
  });

  it('collapses irregular whitespace when counting words', () => {
    expect(billedDictationSeconds('one   two\tthree\nfour  five six', 0, OPTS)).toBe(1);
  });
});

describe('rateLimit.hit — mint backstop (in-process path, no Redis in tests)', () => {
  it('allows up to the limit, then denies within the window', async () => {
    const id = `u-${Math.round(performance.now())}-${process.pid}`;
    const opts = { max: 3, windowSeconds: 3600 };
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push((await hit('test-ns', id, opts)).ok);
    expect(seen).toEqual([true, true, true, false, false]);
  });

  it('counts each subject independently', async () => {
    const opts = { max: 1, windowSeconds: 3600 };
    const a = `a-${Math.round(performance.now())}`;
    const b = `b-${Math.round(performance.now())}`;
    expect((await hit('test-ns2', a, opts)).ok).toBe(true);
    expect((await hit('test-ns2', b, opts)).ok).toBe(true);
    expect((await hit('test-ns2', a, opts)).ok).toBe(false);
  });

  it('reports the running count and the limit', async () => {
    const id = `c-${Math.round(performance.now())}`;
    const r1 = await hit('test-ns3', id, { max: 2, windowSeconds: 3600 });
    expect(r1).toMatchObject({ ok: true, count: 1, limit: 2 });
  });
});
