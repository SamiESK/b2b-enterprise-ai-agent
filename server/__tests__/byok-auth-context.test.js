import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// ADR 0022 — whose key pays for an AI request rides an AsyncLocalStorage
// context. These run the real modules (llmAuth, llmQueue, llmClient) with the
// database and the key store stood in for, and pin the three properties the
// feature rests on: a request sees only its own key; a request whose key is
// switched on but unusable STOPS (never falls back to QuickMind's key); and
// background work runs in the context of the request that asked for it, even
// when another request's job is what starts it.

const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const KEY_A = 'sk-or-v1-user-a-' + 'a'.repeat(30);
const KEY_B = 'sk-or-v1-user-b-' + 'b'.repeat(30);

const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const saved = {};
const RELOAD = ['../llmAuth', '../llmQueue', '../llmClient', '../openrouterClient', '../usageMeter'];

let active = {};          // subject → row returned by activeKeyForSubject
let lookupError = null;   // make the key lookup itself fail
const statusWrites = [];
let A, Q, prevKey;

beforeAll(() => {
  prevKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = PLATFORM_KEY;
  for (const p of [dbPath, keysPath]) saved[p] = require.cache[p];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
  require.cache[keysPath] = {
    id: keysPath, filename: keysPath, loaded: true,
    exports: {
      activeKeyForSubject: async (sub) => { if (lookupError) throw lookupError; return active[sub] || null; },
      markStatus: async (...a) => { statusWrites.push(a); },
    },
  };
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  Q = require('../llmQueue');
});

afterAll(() => {
  if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prevKey;
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => { active = {}; lookupError = null; statusWrites.length = 0; });

const userA = () => ({ userId: 'ua', plan: 'pro', provider: 'openrouter', status: 'ok', apiKey: KEY_A });

// Drive the middleware like Express would; resolve with what next() saw, or the response.
function through(sub, inside = async () => {}) {
  return new Promise((resolve) => {
    const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    A.withLlmAuth({ user: sub ? { sub } : undefined }, res, (err) => {
      if (err) return resolve({ err });
      Promise.resolve(inside()).then((v) => resolve({ auth: A.currentLlmAuth(), v }));
    });
  });
}

describe('the context', () => {
  it('with no context, every call is QuickMind\'s and uses the platform key', () => {
    expect(A.currentLlmAuth()).toBe(A.PLATFORM);
    expect(A.paidByUser()).toBe(false);
    expect(A.openRouterKey()).toBe(PLATFORM_KEY);
  });

  it('a user context uses the user\'s key, which is not enumerable: no JSON or spread can carry it', () => {
    const auth = A.userAuth(userA());
    expect(A.openRouterKey(auth)).toBe(KEY_A);
    expect(JSON.stringify(auth)).not.toContain(KEY_A);
    expect(JSON.stringify({ ...auth })).not.toContain(KEY_A);
    expect(Object.isFrozen(auth)).toBe(true);
  });

  it('a user context whose key is not an OpenRouter key never falls back to the platform key', () => {
    const auth = A.userAuth({ ...userA(), provider: 'anthropic' });
    expect(() => A.openRouterKey(auth)).toThrow(expect.objectContaining({ code: 'byok_unavailable', byok: true }));
  });
});

describe('withLlmAuth', () => {
  it('runs the request in the user\'s context when they switched their key on, the platform\'s otherwise', async () => {
    active.subA = userA();
    const a = await through('subA');
    expect(a.auth.source).toBe('user');
    expect(A.openRouterKey(a.auth)).toBe(KEY_A);
    const b = await through('subB');
    expect(b.auth).toBe(A.PLATFORM);
    const anon = await through(null);
    expect(anon.auth).toBe(A.PLATFORM);
  });

  it('two requests in flight at once each see only their own key', async () => {
    active.subA = userA();
    active.subB = { userId: 'ub', plan: 'pro', provider: 'openrouter', status: 'ok', apiKey: KEY_B };
    const seen = [];
    const slow = (tag) => async () => {
      await new Promise((r) => setTimeout(r, 15));
      seen.push([tag, A.openRouterKey()]);
      await new Promise((r) => setImmediate(r));
      seen.push([tag, A.openRouterKey()]);
    };
    await Promise.all([through('subA', slow('a')), through('subB', slow('b')), through('subC', slow('c'))]);
    for (const [tag, key] of seen) expect(key).toBe({ a: KEY_A, b: KEY_B, c: PLATFORM_KEY }[tag]);
  });

  it('leaves nothing behind: after a user\'s request, unrelated work is QuickMind\'s again', async () => {
    active.subA = userA();
    await through('subA');
    await new Promise((r) => setTimeout(r, 5));
    expect(A.currentLlmAuth()).toBe(A.PLATFORM);
  });

  it('a key that cannot be used stops the request with 409 and a code, never 401 (the apps read 401 as signed out)', async () => {
    lookupError = Object.assign(new Error('x'), { code: 'byok_unavailable', byok: true });
    const r = await through('subA');
    expect(r.code).toBe(409);
    expect(r.body.code).toBe('byok_unavailable');
  });

  it('a key the provider already rejected stops the request without another round trip', async () => {
    active.subA = { ...userA(), status: 'invalid' };
    const r = await through('subA');
    expect(r).toMatchObject({ code: 409, body: { code: 'byok_invalid_key' } });
  });

  it('a provider QuickMind has no connection for stops the request', async () => {
    active.subA = { ...userA(), provider: 'mistral' };
    const r = await through('subA');
    expect(r).toMatchObject({ code: 409, body: { code: 'byok_provider_unsupported' } });
  });

  it('Anthropic and OpenAI keys run the request in a context of their own provider', async () => {
    for (const provider of ['anthropic', 'openai']) {
      active.subA = { ...userA(), provider };
      const r = await through('subA');
      expect(A.directProvider(r.auth)).toBe(provider);
    }
  });

  it('a failed lookup goes to the error handler: an unknown answer to "whose key?" is not "ours"', async () => {
    lookupError = new Error('connection terminated');
    const r = await through('subA');
    expect(r.err).toBe(lookupError);
  });
});

describe('withLlmAuthOrRefusal: a request whose point is not AI work (saving a meeting)', () => {
  function throughLenient(sub, inside = async () => {}) {
    return new Promise((resolve) => {
      const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
      A.withLlmAuthOrRefusal({ user: { sub } }, res, (err) => {
        if (err) return resolve({ err });
        Promise.resolve().then(inside).then((v) => resolve({ auth: A.currentLlmAuth(), v }), (e) => resolve({ thrown: e }));
      });
    });
  }

  it('goes on when the key cannot be used; every AI call in it fails with the key\'s code, never on QuickMind\'s key', async () => {
    active.subA = { ...userA(), status: 'invalid' };
    const r = await throughLenient('subA', () => A.openRouterKey());
    expect(r.code).toBeUndefined();   // no 409: the handler ran
    expect(r.thrown).toMatchObject({ code: 'byok_invalid_key', byok: true, provider: 'openrouter' });
    expect(r.thrown.message).not.toContain(PLATFORM_KEY);
  });

  it('the refused context is still the user\'s: no model fallback, and nothing to write back to the key', async () => {
    active.subA = { ...userA(), provider: 'anthropic', status: 'invalid' };
    const r = await throughLenient('subA', () => [A.paidByUser(), A.userKeyFailure(A.currentLlmAuth(), 401, '')]);
    expect(r.v[0]).toBe(true);
    expect(statusWrites).toEqual([]);
    // No door is open in it: not OpenRouter, not the direct provider.
    for (const call of [() => A.openRouterKey(r.auth), () => A.directProvider(r.auth), () => A.providerKey(r.auth, 'anthropic')]) {
      expect(call).toThrow(expect.objectContaining({ code: 'byok_invalid_key', provider: 'anthropic' }));
    }
  });

  it('a usable key and no key behave exactly as withLlmAuth; a failed lookup still goes to the error handler', async () => {
    active.subA = userA();
    expect(A.openRouterKey((await throughLenient('subA')).auth)).toBe(KEY_A);
    expect((await throughLenient('subB')).auth).toBe(A.PLATFORM);
    lookupError = new Error('connection terminated');
    expect((await throughLenient('subA')).err).toBe(lookupError);
  });
});

describe('llmAuthFor: AI work that is a side effect of a request', () => {
  it('runs on the user\'s key when they use one, on QuickMind\'s when they do not', async () => {
    active.subA = userA();
    expect(A.openRouterKey(await A.llmAuthFor('subA'))).toBe(KEY_A);
    expect(await A.llmAuthFor('subB')).toBe(A.PLATFORM);
  });

  it('is skipped (null), never moved to QuickMind\'s key, when the key cannot be used or the lookup fails', async () => {
    active.subA = { ...userA(), status: 'invalid' };
    expect(await A.llmAuthFor('subA')).toBeNull();
    active.subA = { ...userA(), provider: 'mistral' };
    expect(await A.llmAuthFor('subA')).toBeNull();
    lookupError = new Error('connection terminated');
    expect(await A.llmAuthFor('subA')).toBeNull();
  });
});

describe('plans (phase 4): who may use a key, and Bring Your Own needs one', () => {
  it('Bring Your Own with no key switched on: AI requests stop with a code, there is no QuickMind AI to fall back on', async () => {
    active.subA = { userId: 'ua', plan: 'byo', provider: null };
    expect(await through('subA')).toMatchObject({ code: 409, body: { code: 'byok_key_required' } });
  });

  it('Bring Your Own with a working key runs on it', async () => {
    active.subA = { ...userA(), plan: 'byo' };
    expect(A.openRouterKey((await through('subA')).auth)).toBe(KEY_A);
  });

  it('Free ignores a key saved on an earlier paid plan: QuickMind\'s AI, under Free\'s limits', async () => {
    active.subA = { ...userA(), plan: 'free' };
    expect((await through('subA')).auth).toBe(A.PLATFORM);
  });

  it('Pro and Max without a key: QuickMind\'s AI, as before', async () => {
    for (const plan of ['pro', 'max']) {
      active.subA = { userId: 'ua', plan, provider: null };
      expect((await through('subA')).auth).toBe(A.PLATFORM);
    }
  });

  it('side work (old-title backfill) on Bring Your Own without a key is skipped, not moved to QuickMind\'s key', async () => {
    active.subA = { userId: 'ua', plan: 'byo', provider: null };
    expect(await A.llmAuthFor('subA')).toBeNull();
  });
});

describe('direct providers (phase 2)', () => {
  it('directProvider names an Anthropic or OpenAI key; QuickMind\'s key and an OpenRouter key go through OpenRouter', () => {
    expect(A.directProvider(A.PLATFORM)).toBeNull();
    expect(A.directProvider(A.userAuth(userA()))).toBeNull();
    expect(A.directProvider(A.userAuth({ ...userA(), provider: 'anthropic' }))).toBe('anthropic');
    expect(A.directProvider(A.userAuth({ ...userA(), provider: 'openai' }))).toBe('openai');
  });

  it('providerKey hands out only the user\'s own key for that provider: QuickMind has none to fall back to', () => {
    const ant = A.userAuth({ ...userA(), provider: 'anthropic', apiKey: 'sk-ant-user' });
    expect(A.providerKey(ant, 'anthropic')).toBe('sk-ant-user');
    expect(() => A.providerKey(ant, 'openai')).toThrow(expect.objectContaining({ code: 'byok_unavailable' }));
    expect(() => A.providerKey(A.PLATFORM, 'anthropic')).toThrow(expect.objectContaining({ code: 'byok_unavailable' }));
    expect(() => A.providerKey(A.userAuth({ ...userA(), provider: 'anthropic', apiKey: '' }), 'anthropic')).toThrow(expect.objectContaining({ byok: true }));
  });

  it('an Anthropic or OpenAI key never reaches OpenRouter', () => {
    expect(() => A.openRouterKey(A.userAuth({ ...userA(), provider: 'openai' }))).toThrow(expect.objectContaining({ code: 'byok_unavailable' }));
  });
});

describe('the key\'s stored status follows what the provider says', () => {
  it('a rejected key and an empty account are recorded; a rate limit is not (it passes)', () => {
    const auth = A.userAuth(userA());
    expect(A.userKeyFailure(auth, 401, '')).toMatchObject({ code: 'byok_invalid_key' });
    expect(A.userKeyFailure(auth, 402, '')).toMatchObject({ code: 'byok_no_credit' });
    expect(A.userKeyFailure(auth, 429, '')).toMatchObject({ code: 'byok_rate_limited' });
    expect(statusWrites).toEqual([['ua', 'openrouter', 'invalid'], ['ua', 'openrouter', 'no_credit']]);
  });

  it('a failure on QuickMind\'s own key is not a BYOK failure', () => {
    expect(A.userKeyFailure(A.PLATFORM, 401, '')).toBeNull();
  });

  it('a key flagged out of credit that works again is cleared once', () => {
    const auth = A.userAuth({ ...userA(), status: 'no_credit' });
    A.noteUserKeyOk(auth);
    A.noteUserKeyOk(auth);
    A.noteUserKeyOk(A.userAuth(userA()));   // already ok: no write
    expect(statusWrites).toEqual([['ua', 'openrouter', 'ok']]);
  });
});

describe('background work runs in the context of the request that asked for it', () => {
  it('a queued job started by ANOTHER request\'s finishing job still runs in its own requester\'s context', async () => {
    const { concurrency } = Q.stats();
    const releases = [];
    const blockers = [];
    // Fill every slot with jobs from user A's request.
    await A.runWithLlmAuth(A.userAuth(userA()), async () => {
      for (let i = 0; i < concurrency; i++) {
        blockers.push(Q.runQueued(() => new Promise((r) => releases.push(r))));
      }
    });
    // User B's request queues a job; it waits for a slot.
    let seenKey = null;
    const userB = A.userAuth({ userId: 'ub', provider: 'openrouter', status: 'ok', apiKey: KEY_B });
    const queued = A.runWithLlmAuth(userB, () => Q.runQueued(async () => { seenKey = A.openRouterKey(); }));
    // One of A's jobs finishes: ITS completion is what starts B's job.
    await new Promise((r) => setTimeout(r, 0));
    releases.shift()();
    await queued;
    expect(seenKey).toBe(KEY_B);
    releases.forEach((r) => r());
    await Promise.all(blockers);
  });

  it('llmClient decides whose key pays where the work is asked for', () => {
    const src = require('node:fs').readFileSync(require.resolve('../llmClient'), 'utf8');
    for (const fn of ['backgroundCompletion', 'backgroundCompletionWithMessages']) {
      const body = src.slice(src.indexOf(`function ${fn}(`));
      expect(body.slice(0, 600)).toMatch(/const auth = currentLlmAuth\(\);[\s\S]*?runQueued\(\(\) => runWithLlmAuth\(auth,/);
    }
  });
});
