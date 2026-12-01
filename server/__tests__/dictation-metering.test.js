import { describe, it, expect } from 'vitest';
import { billedDictationSeconds } from '../dictationMeter.js';
import { hit } from '../rateLimit.js';

// Streaming dictation goes client→Deepgram directly and the client self-reports
// its duration to /log-dictation, so the number is untrusted. These cover the two
// lightweight server-side backstops:
//   1. a transcript-derived billing FLOOR (billedDictationSeconds), and
//   2. a mint rate-limit on the raw streaming credential (rateLimit.hit).

const OPTS = { maxWordsPerSecond: 6, capSeconds: 600 };
const words = (n) => Array.from({ length: n }, () => 'word').join(' ');

describe('billedDictationSeconds — transcript-derived floor', () => {
  it('honest report at or above the floor is billed as reported (never over-billed)', () => {
    // 12 words → floor 2s; the user honestly reports 20s → bill 20s.
    expect(billedDictationSeconds(words(12), 20, OPTS)).toBe(20);
  });

  it('under-reporting is floored up to what the transcript implies (the abuse case)', () => {
    // 120 words CANNOT have been spoken in 0.5s — floor 120/6 = 20s wins.
    expect(billedDictationSeconds(words(120), 0.5, OPTS)).toBe(20);
  });

  it('an omitted / NaN / negative duration still bills the floor', () => {
    expect(billedDictationSeconds(words(60), undefined, OPTS)).toBe(10);
    expect(billedDictationSeconds(words(60), NaN, OPTS)).toBe(10);
    expect(billedDictationSeconds(words(60), -5, OPTS)).toBe(10);
    expect(billedDictationSeconds(words(60), '0', OPTS)).toBe(10);
  });

  it('a client-sent wordCount is irrelevant — the count comes from the transcript', () => {
    // The function has no wordCount parameter; only rawText drives the floor.
    expect(billedDictationSeconds.length).toBe(3); // (rawText, duration, opts)
    expect(billedDictationSeconds(words(90), 0, OPTS)).toBe(15); // 90/6
  });

  it('empty/whitespace transcript with no reported time bills nothing', () => {
    expect(billedDictationSeconds('', 0, OPTS)).toBe(0);
    expect(billedDictationSeconds('   \n  ', undefined, OPTS)).toBe(0);
  });

  it('is capped per report, whether the spike comes from the client or the floor', () => {
    expect(billedDictationSeconds(words(10), 99999, OPTS)).toBe(600);   // client spike
    expect(billedDictationSeconds(words(100000), 0, OPTS)).toBe(600);   // floor spike
  });

  it('collapses irregular whitespace when counting words', () => {
    expect(billedDictationSeconds('one   two\tthree\nfour  five six', 0, OPTS)).toBe(1); // 6/6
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
    expect((await hit('test-ns2', b, opts)).ok).toBe(true); // b unaffected by a
    expect((await hit('test-ns2', a, opts)).ok).toBe(false); // a now over
  });

  it('reports the running count and the limit', async () => {
    const id = `c-${Math.round(performance.now())}`;
    const r1 = await hit('test-ns3', id, { max: 2, windowSeconds: 3600 });
    expect(r1).toMatchObject({ ok: true, count: 1, limit: 2 });
  });
});
