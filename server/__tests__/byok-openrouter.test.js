import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);


const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const USER_KEY = 'sk-or-v1-user-' + 'u'.repeat(30);

const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const RELOAD = [
  '../config', '../llmAuth', '../llmQueue', '../llmClient', '../openrouterClient',
  '../usageMeter', '../integrations/toolLoop',
];
const ENV = { OPENROUTER_API_KEY: PLATFORM_KEY, AI_RETRY_MAX: '1', AI_RETRY_BASE_DELAY: '1' };
const saved = {};
const prevEnv = {};
let prevFetch;

const statusWrites = [];
let calls = [];
let replies = [];
let A, OR, LLM, TL;

function sse(...chunks) {
  return chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('');
}
const STREAM_OK = () => new Response(sse({ choices: [{ delta: { content: 'hello' } }] }, '[DONE]'), { status: 200 });
const JSON_OK = (content = 'done') => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const FAIL = (status, body = '{"error":{"message":"x"}}') => () => new Response(body, { status });

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { prevEnv[k] = process.env[k]; process.env[k] = v; }
  prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), auth: new Headers(init.headers || {}).get('authorization'), body: init.body ? JSON.parse(init.body) : null, signal: init.signal });
    const next = replies.length > 1 ? replies.shift() : replies[0];
    return next();
  };
  for (const p of [dbPath, keysPath]) saved[p] = require.cache[p];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
  require.cache[keysPath] = {
    id: keysPath, filename: keysPath, loaded: true,
    exports: {
      markStatus: async (...a) => { statusWrites.push(a); },
      activeKeyForSubject: async (sub) => (sub === 'refused' ? { userId: 'u9', plan: 'pro', provider: 'openrouter', status: 'invalid', apiKey: USER_KEY } : null),
    },
  };
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  OR = require('../openrouterClient');
  LLM = require('../llmClient');
  TL = require('../integrations/toolLoop');
});

afterAll(() => {
  globalThis.fetch = prevFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => { calls = []; replies = []; statusWrites.length = 0; });

const onUserKey = (fn, status = 'ok') =>
  A.runWithLlmAuth(A.userAuth({ userId: 'u1', provider: 'openrouter', status, apiKey: USER_KEY }), fn);

async function drain(gen) {
  let text = '';
  for await (const part of gen) if (typeof part === 'string') text += part;
  return text;
}

describe('the key on the wire', () => {
  it('QuickMind\'s key outside a user context, the user\'s inside it', async () => {
    replies = [() => JSON_OK()];
    await OR.openrouterCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50);
    await onUserKey(() => OR.openrouterCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50));
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${PLATFORM_KEY}`, `Bearer ${USER_KEY}`]);
  });

  it('streams and the history variants use the context key too', async () => {
    replies = [STREAM_OK];
    expect(await onUserKey(() => drain(OR.openrouterStream('sys', 'hi', 'google/gemini-2.5-flash')))).toBe('hello');
    await onUserKey(() => drain(OR.openrouterStreamWithHistory('sys', [{ role: 'user', content: 'hi' }], 'google/gemini-2.5-flash')));
    replies = [() => JSON_OK()];
    await onUserKey(() => OR.openrouterCompletionWithMessages('sys', [{ role: 'user', content: 'hi' }], 'google/gemini-2.5-flash', 50));
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.auth).toBe(`Bearer ${USER_KEY}`);
  });

  it('the no-training terms ride a request on the user\'s key as on ours', async () => {
    replies = [STREAM_OK];
    await onUserKey(() => drain(OR.openrouterStream('sys', 'hi', 'anthropic/claude-haiku-4-5')));
    replies = [() => JSON_OK()];
    await onUserKey(() => OR.openrouterCompletion('sys', 'hi', 'google/gemini-2.5-flash', 50));
    for (const c of calls) expect(c.body.provider.data_collection).toBe('deny');
  });

  it('the Google tool loop uses the context key, and keeps its privacy terms', async () => {
    replies = [() => JSON_OK()];
    await onUserKey(() => TL._internal._toolCompletion('google/gemini-2.5-flash', [{ role: 'user', content: 'hi' }], 2000));
    expect(calls[0].auth).toBe(`Bearer ${USER_KEY}`);
    expect(calls[0].body.provider.data_collection).toBe('deny');
  });
});

describe('a provider refusing the user\'s key stops the request with a code', () => {
  it('a background call can be stopped: the signal reaches the request, and a stopped call is not sent or retried (#213)', async () => {
    replies = [() => JSON_OK('fixed')];
    const ctrl = new AbortController();
    expect(await LLM.backgroundCompletion('sys', 'msg', { signal: ctrl.signal })).toBe('fixed');
    expect(calls[0].signal).toBe(ctrl.signal);
    calls = [];
    const gone = new AbortController();
    gone.abort();
    await expect(LLM.backgroundCompletion('sys', 'msg', { signal: gone.signal })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    const mid = new AbortController();
    replies = [() => { mid.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError', status: 503 }); }];
    await expect(LLM.backgroundCompletion('sys', 'msg', { signal: mid.signal })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('401: rejected, recorded on the key, not retried', async () => {
    replies = [FAIL(401)];
    await expect(onUserKey(() => OR.openrouterCompletion('sys', 'hi', 'm/x', 50)))
      .rejects.toMatchObject({ code: 'byok_invalid_key', byok: true, provider: 'openrouter' });
    expect(calls).toHaveLength(1);
    expect(statusWrites).toEqual([['u1', 'openrouter', 'invalid']]);
  });

  it('402: out of credit, recorded on the key', async () => {
    replies = [FAIL(402)];
    await expect(onUserKey(() => OR.openrouterCompletionWithMessages('sys', [{ role: 'user', content: 'hi' }], 'm/x', 50)))
      .rejects.toMatchObject({ code: 'byok_no_credit' });
    expect(statusWrites).toEqual([['u1', 'openrouter', 'no_credit']]);
  });

  it('a stream refused mid-request does the same', async () => {
    replies = [FAIL(401)];
    await expect(onUserKey(() => drain(OR.openrouterStream('sys', 'hi', 'm/x'))))
      .rejects.toMatchObject({ code: 'byok_invalid_key' });
    expect(calls).toHaveLength(1);
  });

  it('429: retried like any overload, then a rate-limit code (the key itself is fine, so nothing recorded)', async () => {
    replies = [FAIL(429)];
    await expect(onUserKey(() => OR.openrouterCompletion('sys', 'hi', 'm/x', 50)))
      .rejects.toMatchObject({ code: 'byok_rate_limited' });
    expect(calls).toHaveLength(2);
    expect(statusWrites).toEqual([]);
  });

  it('the tool loop maps a refusal the same way', async () => {
    replies = [FAIL(402)];
    await expect(onUserKey(() => TL._internal._toolCompletion('m/x', [{ role: 'user', content: 'hi' }], 2000)))
      .rejects.toMatchObject({ code: 'byok_no_credit' });
  });

  it('the same refusals on QuickMind\'s key are ordinary errors: not the user\'s problem to fix', async () => {
    replies = [FAIL(401)];
    const err = await OR.openrouterCompletion('sys', 'hi', 'm/x', 50).catch((e) => e);
    expect(err.byok).toBeUndefined();
    expect(err.status).toBe(401);
    expect(statusWrites).toEqual([]);
  });

  it('a key flagged out of credit that answers again is cleared', async () => {
    replies = [() => JSON_OK()];
    await onUserKey(() => OR.openrouterCompletion('sys', 'hi', 'm/x', 50), 'no_credit');
    expect(statusWrites).toEqual([['u1', 'openrouter', 'ok']]);
  });

  it('a provider error body is scrubbed before it reaches an error message', async () => {
    replies = [FAIL(400, `{"error":{"message":"bad request for key ${PLATFORM_KEY}"}}`)];
    const err = await OR.openrouterCompletion('sys', 'hi', 'm/x', 50).catch((e) => e);
    expect(err.message).toMatch(/OpenRouter error 400/);
    expect(err.message).not.toContain(PLATFORM_KEY);
  });
});

describe('an answer nobody is reading any more (phase 3)', () => {
  const MANY = () => new Response(sse(
    { choices: [{ delta: { content: 'one ' } }] },
    { choices: [{ delta: { content: 'two ' } }] },
    { choices: [{ delta: { content: 'three' } }] },
    '[DONE]',
  ), { status: 200 });

  it('is stopped at OpenRouter when the reader leaves, on either key', async () => {
    replies = [MANY];
    await onUserKey(async () => { for await (const p of OR.openrouterStream('s', 'hi', 'm/x')) { if (typeof p === 'string') break; } });
    for await (const p of OR.openrouterStream('s', 'hi', 'm/x')) { if (typeof p === 'string') break; }
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c.signal.aborted).toBe(true);
  });

  it('an answer read to the end is left alone', async () => {
    replies = [MANY];
    expect(await drain(OR.openrouterStream('s', 'hi', 'm/x'))).toBe('one two three');
    expect(calls[0].signal.aborted).toBe(false);
  });
});

describe('saving a meeting on a key that cannot be used', () => {
  it('the request goes on, and each of its AI calls (notes stream, polish chore) fails with the code before anything is sent', async () => {
    replies = [STREAM_OK];
    const inRequest = (fn) => new Promise((resolve) => {
      A.withLlmAuthOrRefusal({ user: { sub: 'refused' } }, {}, () => Promise.resolve().then(fn).then(resolve, resolve));
    });
    const notes = await inRequest(() => drain(OR.openrouterStream('sys', 'transcript', 'm/x')));
    const polish = await inRequest(() => LLM.backgroundCompletionWithMessages('sys', [{ role: 'user', content: 'lines' }]));
    for (const e of [notes, polish]) expect(e).toMatchObject({ code: 'byok_invalid_key', byok: true });
    expect(calls).toHaveLength(0);
    expect(statusWrites).toEqual([]);
  });
});

describe('no model switch the user did not choose', () => {
  it('a model missing on their account is a code, not a quiet fallback to another model', async () => {
    replies = [FAIL(404)];
    await expect(onUserKey(() => drain(OR.openrouterStream('sys', 'hi', 'm/gone'))))
      .rejects.toMatchObject({ code: 'byok_model_unavailable' });
    expect(calls).toHaveLength(1);
  });

  it('on QuickMind\'s key a missing model still falls back, as before', async () => {
    replies = [FAIL(404), STREAM_OK];
    expect(await drain(OR.openrouterStream('sys', 'hi', 'm/gone'))).toBe('hello');
    expect(calls).toHaveLength(2);
    expect(calls[1].body.model).not.toBe('m/gone');
  });

  it('a background chore overloaded on their key fails instead of moving to the other tier\'s model', async () => {
    replies = [FAIL(503)];
    await expect(onUserKey(() => LLM.backgroundCompletion('sys', 'hi'))).rejects.toMatchObject({ status: 503 });
    expect(new Set(calls.map((c) => c.body.model)).size).toBe(1);
    for (const c of calls) expect(c.auth).toBe(`Bearer ${USER_KEY}`);
  });

  it('on QuickMind\'s key the overloaded chore still moves to the fallback model', async () => {
    replies = [FAIL(503), FAIL(503), () => JSON_OK('from fallback')];
    expect(await LLM.backgroundCompletion('sys', 'hi')).toBe('from fallback');
    expect(new Set(calls.map((c) => c.body.model)).size).toBe(2);
  });
});
