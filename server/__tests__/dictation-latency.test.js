import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * THE CLEANUP PROMPT WAS PAYING FOR ITS OWN CACHE, EVERY TIME.
 *
 * Three things conspired to make dictation cleanup slower than it had to be,
 * and this file pins all three:
 *
 *  1. The fast path — the branch that returns without an LLM at all — was capped
 *     at a hardcoded 15 words, well under what Deepgram's smart_format actually
 *     gets right. Everything past it paid a round-trip it did not need.
 *
 *  2. The prompt was one flat string, so a single line about the focused app
 *     changed the prefix and nothing could be cached. Splitting it stable-first
 *     is only half the job: the split has to put the ~3.5k fixed tokens BEFORE
 *     the breakpoint and everything per-request after it, or the entry is
 *     written and never read. And the stable half has to be big enough on its
 *     own — Anthropic will not cache a prefix under 2048 tokens on Haiku, which
 *     is why the few-shot had to move inside it rather than sit behind it.
 *
 *  3. Even correctly split, the FIRST request in each cache window pays a cache
 *     WRITE — slower and dearer than an uncached call. On an account that
 *     dictates every few minutes that is every request, so the cache was pure
 *     cost. Priming at recording start moves the write off the user's clock.
 *
 * These assert against the real wire payload (fetch is stubbed, the rest of the
 * stack is genuine), because what actually has to be right is the bytes and the
 * cache_control markers OpenRouter receives.
 */

// A conservative floor. Anthropic's minimum cacheable prefix is 512 tokens on
// Haiku 5.5, the cleanup model since 2026-11-03, and 4,096 on Haiku 4.5, its
// overload fallback; the prefix is ~17k characters (~4.2-4.8k tokens on 4.5).
const CACHE_FLOOR_TOKENS = 2048;
const CHARS_PER_TOKEN    = 4;      // the usual rough ratio; only used for a floor check

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'test-key-not-a-real-one';

/** Every request body the code under test would have put on the wire. */
const sent = [];
let nextStatus = 200;
globalThis.fetch = async (_url, init) => {
  sent.push(JSON.parse(init.body));
  if (nextStatus !== 200) return { ok: false, status: nextStatus, text: async () => 'nope' };
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: 'C: ok' } }] }),
  };
};

const { primeDictationCache, PRIME_WINDOW_MS } = await import('../aiServices.js');
const { PROMPTS, AI } = await import('../config.js');

// The throttle is module state with no reset hatch — deliberately, since a reset
// hatch is also a way to prime twice in production. Tests that need a fresh
// window walk the clock, which is the only thing the throttle reads.
const realNow = Date.now;
let clockSkew = 0;
Date.now = () => realNow() + clockSkew;
const nextWindow = () => { clockSkew += PRIME_WINDOW_MS + 1; };

/** Send one prime and return the request body it produced. */
async function prime() {
  sent.length = 0;
  nextWindow();
  const ok = await primeDictationCache();
  return { ok, body: sent[0] };
}

describe('the fast path is not capped below what Deepgram gets right', () => {
  it('reads the cap from config instead of a literal', () => {
    expect(AI.dictationFastMaxWords).toBeTypeOf('number');
    // The old literal. At or below it means the widening was reverted.
    expect(AI.dictationFastMaxWords).toBeGreaterThan(15);
  });

  it('still leaves the cap somewhere sane', () => {
    // Wide enough to skip the LLM on ordinary sentences, narrow enough that a
    // long multi-clause dictation — where structure genuinely needs inferring —
    // still routes to the model.
    expect(AI.dictationFastMaxWords).toBeLessThanOrEqual(60);
  });

  it('is the gate cleanDictation actually reads', () => {
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    expect(SRC).toMatch(/wordCount <= AI\.dictationFastMaxWords/);
  });
});

describe('the payload carries exactly one cache breakpoint, in the right place', () => {
  let body;
  beforeEach(async () => { ({ body } = await prime()); });

  it('marks the stable system block and nothing else in the system message', () => {
    const system = body.messages[0];
    expect(system.role).toBe('system');
    expect(Array.isArray(system.content)).toBe(true);
    expect(system.content[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(system.content[0].text).toBe(PROMPTS.dictationCleanup);
    // A prime has no per-request half at all, so the system message is the one
    // stable block — proof the split is real and not a string concatenation.
    expect(system.content).toHaveLength(1);
  });

  it('puts the second marker on the last few-shot, not on the trailing message', () => {
    const marked = body.messages
      .map((m, i) => [i, m])
      .filter(([, m]) => Array.isArray(m.content) && m.content.some(p => p.cache_control));
    // Two markers total: the stable system block, and the end of the few-shot.
    expect(marked).toHaveLength(2);
    const [lastIdx, last] = marked[1];
    expect(last.role).toBe('assistant');
    // The trailing user message is the one thing never the same twice. A
    // breakpoint on it writes an entry that can never be read back.
    expect(lastIdx).toBe(body.messages.length - 2);
    expect(body.messages.at(-1).role).toBe('user');
  });

  it('clears the Haiku floor with room to spare', () => {
    const toText = (m) => (typeof m.content === 'string'
      ? m.content
      : m.content.map(p => p.text || '').join(''));
    const prefix = body.messages.slice(0, -1).map(toText).join('');
    // The few-shot rides inside the cached prefix. It was put there because the
    // base prompt alone (~1.8k tokens then) sat under the floor; the base has
    // since grown past it (the 2026-09-10 repeated-slot rule), which changes
    // nothing about the design — the prefix must clear the floor, and does.
    expect(prefix.length / CHARS_PER_TOKEN).toBeGreaterThan(CACHE_FLOOR_TOKENS * 1.5);
  });

  it('sends a real few-shot, not an empty stand-in', () => {
    expect(body.messages.length).toBeGreaterThan(20);
    const text = JSON.stringify(body.messages);
    // The C:/F: tone protocol is what the examples teach. If these vanish, the
    // primed prefix is no longer the prefix cleanup sends and nothing hits.
    expect(text).toContain('C: ');
    expect(text).toContain('F: ');
  });

  it('discards the output, so it does not pay for tokens nobody reads', () => {
    expect(body.max_tokens).toBeLessThanOrEqual(8);
  });
});

describe('cleanDictation and the prime send the same prefix', () => {
  const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');

  it('share one module-level few-shot rather than two copies that can drift', () => {
    expect(SRC).toMatch(/^const DICTATION_FEW_SHOT = \[/m);
    expect(SRC.match(/\.\.\.DICTATION_FEW_SHOT,/g)).toHaveLength(2);
  });

  it('name the same breakpoint on both paths', () => {
    expect(SRC.match(/cacheBreakpoint: DICTATION_FEW_SHOT\.length - 1,/g)).toHaveLength(2);
  });

  it('keeps the per-request half OUT of the system message on the cleanup path', () => {
    // The whole point: field context, app, style preset, rules and dictionary
    // move into the final user message. Appending them to the system prompt is
    // what made the prefix unique per request in the first place.
    expect(SRC).toMatch(/backgroundCompletionWithMessages\(\[stablePrompt\]/);
    expect(SRC).toMatch(/content: _perRequest \+ preProcessed/);
  });
});

describe('priming is throttled, and throttled process-wide', () => {
  it('sends at most once per window', async () => {
    const { ok } = await prime();
    expect(ok).toBe(true);
    // A second recording start inside the same window: the prefix is warm.
    expect(await primeDictationCache()).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('primes again once the window has lapsed', async () => {
    await prime();
    nextWindow();
    expect(await primeDictationCache()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('collapses a burst of simultaneous recording starts into one prime', async () => {
    // The timestamp is stamped BEFORE the await. Without that, ten users hitting
    // /dictation-warm in the same tick all read an unmoved timestamp and all
    // fire — the exact opposite of a throttle.
    sent.length = 0;
    nextWindow();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => primeDictationCache()));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('is throttled once for the whole process, not once per user', () => {
    // The prefix is user-independent by construction: everything personal rides
    // in the message AFTER the breakpoint. If a userId ever reaches the throttle
    // key, that assumption has broken and the cost goes linear in users.
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    const fn = SRC.slice(SRC.indexOf('async function primeDictationCache'), SRC.indexOf('\u2500 Dictation cleanup \u2500'));
    expect(fn).not.toMatch(/userId/);
  });
});

// 2026-11-03: "I just need a model that does dictation cleanups, in a fast and
// token efficient standpoint." Claude Haiku 5.5, Anthropic's fastest, at a
// tenth of Haiku 4.5's price; it thinks before answering unless told not to.
describe('the prime warms the cleanup model, with its thinking off', () => {
  it('asks for Claude Haiku 5.5, the model cleanDictation runs on (a cache is per model)', async () => {
    const { OPENROUTER } = await import('../config.js');
    const { body } = await prime();
    expect(body.model).toBe(OPENROUTER.models.dictation);
    expect(body.model).toBe('anthropic/claude-haiku-5.5');
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    expect(SRC.match(/tier: 'dictation',/g)).toHaveLength(2);   // the prime and the cleanup
  });

  it('turns thinking off: with no reasoning setting, Anthropic\'s default thinks first', async () => {
    const { body } = await prime();
    expect(body.reasoning).toEqual({ enabled: false });
  });
});

describe('/api/ai/dictation-warm is a hint, not a request', () => {
  const ROUTE  = readFileSync(new URL('../routes/ai.js', import.meta.url), 'utf8');
  const CLIENT = readFileSync(new URL('../apiClient.js', import.meta.url), 'utf8');
  const handler = ROUTE.slice(ROUTE.indexOf("router.post('/dictation-warm'"), ROUTE.indexOf('GET /api/ai/usage'));

  it('answers before the prime, so the client never waits on it', () => {
    expect(handler.indexOf('res.status(202)')).toBeLessThan(handler.indexOf('primeDictationCache()'));
    expect(handler).not.toMatch(/await primeDictationCache/);
  });

  it('cannot take the process down when a prime rejects', () => {
    expect(handler).toMatch(/primeDictationCache\(\)\.catch\(\(\) => \{\}\)/);
  });

  it('is authenticated like the rest of the AI router', () => {
    // Cheap, but it still spends an LLM call. Unauthenticated it is a free way
    // to make us pay for a prime every four minutes, forever.
    expect(ROUTE).toMatch(/router\.use\(authenticate\);/);
  });

  it('is fire-and-forget on the client too', () => {
    const fn = CLIENT.slice(CLIENT.indexOf('function warmDictation()'), CLIENT.indexOf('function warmDictation()') + 260);
    expect(fn).toMatch(/request\('POST', '\/api\/ai\/dictation-warm', \{\}\)\.catch\(\(\) => \{\}\)/);
    // Not async: an awaitable hint is a hint somebody will eventually await.
    expect(CLIENT).toMatch(/^function warmDictation\(\) \{/m);
  });

  it('is never replayed from the offline queue', () => {
    // A recording that started while offline is long over by the time the queue
    // drains — replaying it would warm the cache for nobody.
    // (`!noQueue` is the notes editors opting out of the queue for their own
    // reasons — see note-saver.js; the /api/ai/ exclusion is what this pins.)
    expect(CLIENT).toMatch(/const isQueueable = isWriteMethod && !noQueue && !pathname\.startsWith\('\/api\/ai\/'\);/);
  });
});

describe('a prime can fail without costing anything', () => {
  it('resolves false instead of rejecting into a route handler', async () => {
    nextWindow();
    nextStatus = 500;
    try {
      await expect(primeDictationCache()).resolves.toBe(false);
    } finally {
      nextStatus = 200;
    }
  });

  it('does not retry the failed prime on the next recording start', async () => {
    // The window is stamped before the call, so a persistently failing prime
    // costs one attempt per window — not one per recording.
    sent.length = 0;
    expect(await primeDictationCache()).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
