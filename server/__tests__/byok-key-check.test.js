import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkKey, checkOpenRouter, checkOpenAI, checkAnthropic } = require('../llmKeyCheck');
const logger = require('../logger');

// ADR 0022 — a key is checked with its provider before it is saved. Each check
// is one read on the provider's own fixed host. The Anthropic check runs the
// real official SDK, driven through its own `fetch` option.

const KEY = 'sk-test-' + 'k'.repeat(40);

function fakeFetch(status, body, seen = []) {
  return async (url, init = {}) => {
    seen.push({ url: String(url), headers: new Headers(init.headers || {}) });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json' },
    });
  };
}

describe('OpenRouter: GET /api/v1/key', () => {
  it('asks OpenRouter itself, with the key as a bearer token', async () => {
    const seen = [];
    expect(await checkOpenRouter(KEY, fakeFetch(200, { data: { limit_remaining: null } }, seen))).toEqual({ outcome: 'ok' });
    expect(seen[0].url).toBe('https://openrouter.ai/api/v1/key');
    expect(seen[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('a key that has used up its own spending cap is real but cannot pay', async () => {
    expect(await checkOpenRouter(KEY, fakeFetch(200, { data: { limit_remaining: 0 } }))).toEqual({ outcome: 'no_credit' });
    expect(await checkOpenRouter(KEY, fakeFetch(200, { data: { limit_remaining: 4.2 } }))).toEqual({ outcome: 'ok' });
  });

  it('rejected, unreachable', async () => {
    expect(await checkOpenRouter(KEY, fakeFetch(401, { error: { message: 'No auth credentials found' } }))).toEqual({ outcome: 'invalid' });
    expect(await checkOpenRouter(KEY, async () => { throw new Error('ECONNRESET'); })).toEqual({ outcome: 'retry' });
    expect(await checkOpenRouter(KEY, fakeFetch(503, 'down'))).toEqual({ outcome: 'retry' });
  });
});

describe('OpenAI: GET /v1/models', () => {
  it('asks OpenAI itself, with the key as a bearer token', async () => {
    const seen = [];
    expect(await checkOpenAI(KEY, fakeFetch(200, { data: [] }, seen))).toEqual({ outcome: 'ok' });
    expect(seen[0].url).toBe('https://api.openai.com/v1/models');
    expect(seen[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('401 rejected; 429 insufficient_quota is a real key with no credit; a plain 429 is retry', async () => {
    expect(await checkOpenAI(KEY, fakeFetch(401, { error: { code: 'invalid_api_key' } }))).toEqual({ outcome: 'invalid' });
    expect(await checkOpenAI(KEY, fakeFetch(429, { error: { code: 'insufficient_quota' } }))).toEqual({ outcome: 'no_credit' });
    expect(await checkOpenAI(KEY, fakeFetch(429, { error: { code: 'rate_limit_exceeded' } }))).toEqual({ outcome: 'retry' });
  });
});

describe('Anthropic: models.list through the official SDK', () => {
  const ok = { data: [{ id: 'claude-x', type: 'model', display_name: 'X', created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: 'claude-x', last_id: 'claude-x' };
  const err = (type) => ({ type: 'error', error: { type, message: type } });

  it('asks Anthropic itself, with the key in x-api-key and never an Authorization header', async () => {
    const seen = [];
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(200, ok, seen) })).toEqual({ outcome: 'ok' });
    expect(seen[0].url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models/);
    expect(seen[0].headers.get('x-api-key')).toBe(KEY);
    expect(seen[0].headers.get('authorization')).toBeNull();
  });

  it('maps the SDK\'s typed errors: rejected, no credit, retry', async () => {
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(401, err('authentication_error')) })).toEqual({ outcome: 'invalid' });
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(403, err('permission_error')) })).toEqual({ outcome: 'invalid' });
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(402, err('billing_error')) })).toEqual({ outcome: 'no_credit' });
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(529, err('overloaded_error')) })).toEqual({ outcome: 'retry' });
    expect(await checkAnthropic(KEY, { fetch: async () => { throw new TypeError('fetch failed'); } })).toEqual({ outcome: 'retry' });
  });
});

describe('checkKey', () => {
  it('routes by provider, and refuses one it does not know', async () => {
    expect(await checkKey('openrouter', KEY, { fetch: fakeFetch(200, { data: {} }) })).toEqual({ outcome: 'ok' });
    expect(await checkKey('nope', KEY)).toEqual({ outcome: 'invalid' });
  });
});

// "Couldn't be reached to check the key" in production, with nothing in the
// log to say why: a retry now logs its reason, and never the key.
describe('a check that gets no answer says why in the log', () => {
  afterEach(() => vi.restoreAllMocks());
  const logged = () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    return () => warn.mock.calls.map((c) => c.join(' ')).join('\n');
  };
  const err = (type) => ({ type: 'error', error: { type, message: type } });

  it('an unexpected status: the status', async () => {
    const log = logged();
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(529, err('overloaded_error')) })).toEqual({ outcome: 'retry' });
    expect(log()).toContain('anthropic key check got no answer: HTTP 529');
    expect(await checkOpenAI(KEY, fakeFetch(503, 'down'))).toEqual({ outcome: 'retry' });
    expect(log()).toContain('openai key check got no answer: HTTP 503');
  });

  it('no connection: the error and what caused it', async () => {
    const log = logged();
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND api.anthropic.com'), { code: 'ENOTFOUND' });
    const fetchFailed = async () => { throw new TypeError('fetch failed', { cause: dns }); };
    expect(await checkAnthropic(KEY, { fetch: fetchFailed })).toEqual({ outcome: 'retry' });
    expect(log()).toMatch(/anthropic key check got no answer: .*ENOTFOUND/);
    expect(await checkOpenRouter(KEY, fetchFailed)).toEqual({ outcome: 'retry' });
    expect(log()).toMatch(/openrouter key check got no answer: TypeError fetch failed <- Error ENOTFOUND/);
  });

  it('never logs the key, even when an error message carries it', async () => {
    const log = logged();
    await checkOpenRouter(KEY, async () => { throw new Error(`bad header Bearer ${KEY}`); });
    await checkOpenAI(KEY, async () => { throw new Error(`refused for ${KEY}`); });
    expect(log()).not.toContain(KEY);
    expect(log()).toMatch(/\[key\]|\[secret removed\]/);   // the scrubber, or the exact-key backstop
  });

  it('a clear answer logs nothing', async () => {
    const log = logged();
    await checkAnthropic(KEY, { fetch: fakeFetch(401, err('authentication_error')) });
    await checkOpenRouter(KEY, fakeFetch(200, { data: { limit_remaining: null } }));
    expect(log()).toBe('');
  });
});

// A real Anthropic key made outside any workspace: Anthropic answers 400 and
// asks for an anthropic-workspace-id header. It said "couldn't be reached",
// which sent the first user hunting for a network problem.
describe('an Anthropic key not scoped to a workspace', () => {
  afterEach(() => vi.restoreAllMocks());
  const workspace400 = {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use. Add the header, or use an API key that is scoped to a workspace.' },
    request_id: null,
  };

  it('gets its own outcome, not "retry"', async () => {
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(400, workspace400) })).toEqual({ outcome: 'needs_workspace' });
  });

  it('any other 400 is still "no answer", and logged', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const other = { type: 'error', error: { type: 'invalid_request_error', message: 'something else' } };
    expect(await checkAnthropic(KEY, { fetch: fakeFetch(400, other) })).toEqual({ outcome: 'retry' });
    expect(logger.warn.mock.calls.map((c) => c.join(' ')).join(' ')).toContain('anthropic key check got no answer: HTTP 400');
  });

  it('both key routes answer it with a sentence that says what to do', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'aiKeys.js'), 'utf8');
    expect(src.match(/if \(outcome === 'needs_workspace'\) return sendError\(res, 400, 'key_needs_workspace', provider\);/g)).toHaveLength(2);
    expect(src).toMatch(/key_needs_workspace: 'This Anthropic key isn\\'t tied to a workspace\. Add the ID of the workspace to use, or paste a key made inside a workspace\.'/);
  });
});
