import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';


const CACHE_FLOOR_TOKENS = 2048;
const CHARS_PER_TOKEN    = 4;

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'test-key-not-a-real-one';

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

const realNow = Date.now;
let clockSkew = 0;
Date.now = () => realNow() + clockSkew;
const nextWindow = () => { clockSkew += PRIME_WINDOW_MS + 1; };

async function prime() {
  sent.length = 0;
  nextWindow();
  const ok = await primeDictationCache();
  return { ok, body: sent[0] };
}

describe('the fast path is not capped below what Deepgram gets right', () => {
  it('reads the cap from config instead of a literal', () => {
    expect(AI.dictationFastMaxWords).toBeTypeOf('number');
    expect(AI.dictationFastMaxWords).toBeGreaterThan(15);
  });

  it('still leaves the cap somewhere sane', () => {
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
    expect(system.content).toHaveLength(1);
  });

  it('puts the second marker on the last few-shot, not on the trailing message', () => {
    const marked = body.messages
      .map((m, i) => [i, m])
      .filter(([, m]) => Array.isArray(m.content) && m.content.some(p => p.cache_control));
    expect(marked).toHaveLength(2);
    const [lastIdx, last] = marked[1];
    expect(last.role).toBe('assistant');
    expect(lastIdx).toBe(body.messages.length - 2);
    expect(body.messages.at(-1).role).toBe('user');
  });

  it('clears the Haiku floor with room to spare', () => {
    const toText = (m) => (typeof m.content === 'string'
      ? m.content
      : m.content.map(p => p.text || '').join(''));
    const prefix = body.messages.slice(0, -1).map(toText).join('');
    expect(prefix.length / CHARS_PER_TOKEN).toBeGreaterThan(CACHE_FLOOR_TOKENS * 1.5);
  });

  it('sends a real few-shot, not an empty stand-in', () => {
    expect(body.messages.length).toBeGreaterThan(20);
    const text = JSON.stringify(body.messages);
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
    expect(SRC).toMatch(/backgroundCompletionWithMessages\(\[stablePrompt\]/);
    expect(SRC).toMatch(/content: _perRequest \+ preProcessed/);
  });
});

describe('priming is throttled, and throttled process-wide', () => {
  it('sends at most once per window', async () => {
    const { ok } = await prime();
    expect(ok).toBe(true);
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
    sent.length = 0;
    nextWindow();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => primeDictationCache()));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('is throttled once for the whole process, not once per user', () => {
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    const fn = SRC.slice(SRC.indexOf('async function primeDictationCache'), SRC.indexOf("const { hasSelfCorrectionCue, hasListCue } = require('./dictationCues');"));
    expect(fn).not.toMatch(/userId/);
  });
});

describe('the prime warms the cleanup model, with its thinking off', () => {
  it('asks for Claude Haiku 5.5, the model cleanDictation runs on (a cache is per model)', async () => {
    const { OPENROUTER } = await import('../config.js');
    const { body } = await prime();
    expect(body.model).toBe(OPENROUTER.models.dictation);
    expect(body.model).toBe('anthropic/claude-haiku-5.5');
    const SRC = readFileSync(new URL('../aiServices.js', import.meta.url), 'utf8');
    expect(SRC.match(/tier: 'dictation',/g)).toHaveLength(2);
  });

  it('turns thinking off: with no reasoning setting, Anthropic\'s default thinks first', async () => {
    const { body } = await prime();
    expect(body.reasoning).toEqual({ enabled: false });
  });
});

describe('/api/ai/dictation-warm is a hint, not a request', () => {
  const ROUTE  = readFileSync(new URL('../routes/ai.js', import.meta.url), 'utf8');
  const CLIENT = readFileSync(new URL('../apiClient.js', import.meta.url), 'utf8');
  const handler = ROUTE.slice(ROUTE.indexOf("router.post('/dictation-warm'"), ROUTE.indexOf("router.get('/usage'"));

  it('answers before the prime, so the client never waits on it', () => {
    expect(handler.indexOf('res.status(202)')).toBeLessThan(handler.indexOf('primeDictationCache()'));
    expect(handler).not.toMatch(/await primeDictationCache/);
  });

  it('cannot take the process down when a prime rejects', () => {
    expect(handler).toMatch(/primeDictationCache\(\)\.catch\(\(\) => \{\}\)/);
  });

  it('is authenticated like the rest of the AI router', () => {
    expect(ROUTE).toMatch(/router\.use\(authenticate\);/);
  });

  it('is fire-and-forget on the client too', () => {
    const fn = CLIENT.slice(CLIENT.indexOf('function warmDictation()'), CLIENT.indexOf('function warmDictation()') + 260);
    expect(fn).toMatch(/request\('POST', '\/api\/ai\/dictation-warm', \{\}\)\.catch\(\(\) => \{\}\)/);
    expect(CLIENT).toMatch(/^function warmDictation\(\) \{/m);
  });

  it('is never replayed from the offline queue', () => {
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
    sent.length = 0;
    expect(await primeDictationCache()).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
