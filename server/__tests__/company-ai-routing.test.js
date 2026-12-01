import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// A company's own keys, one per provider, and the model its admins chose per
// task (ADR 0037, addendum 2026-11-06, phase 2). These run the real llmAuth,
// gateway, adapters (Anthropic through its SDK), OpenRouter client, tool loop
// and aiServices against a stand-in network that records every request, and
// pin what the admins' page promises:
//   - "one key per provider": a Claude model runs on the Anthropic key, a GPT
//     model on the OpenAI key, anything else on OpenRouter, each with its OWN
//     key, never QuickMind's;
//   - "Requests on it stop at once": a refused key stops the calls that would
//     run on it, and only those, and "never moves your requests to another
//     account or model on its own";
//   - "Choose per task": quick actions, long documents and meetings, web
//     answers and everything else each run on the admins' choice, which no
//     plan rule swaps for a cheaper model.

const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const CO_OR = 'sk-or-v1-company-' + 'c'.repeat(30);
const CO_ANT = 'sk-ant-api03-company-' + 'a'.repeat(30);
const CO_OAI = 'sk-proj-company-' + 'o'.repeat(30);
const KEYS = { openrouter: CO_OR, anthropic: CO_ANT, openai: CO_OAI };
const ORDER = ['openrouter', 'anthropic', 'openai'];
const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';

const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const coKeyPath = require.resolve('../companyAiKey');
const RELOAD = [
  '../config', '../llmAuth', '../llmModels', '../llmQueue', '../llmClient', '../openrouterClient', '../llmGateway',
  '../llmProviders/anthropic', '../llmProviders/openai', '../usageMeter', '../integrations/toolLoop', '../aiServices',
  '../companyModels',
];
const ENV = { OPENROUTER_API_KEY: PLATFORM_KEY, AI_RETRY_MAX: '1', AI_RETRY_BASE_DELAY: '1' };
const saved = {};
const prevEnv = {};
let prevFetch;

let calls = [];
let forced = [];            // replies to send instead of the host's usual one, in order
let active = {};            // what llmKeys.activeKeyForSubject answers, by subject
const companyWrites = [];
const personWrites = [];
let A, G, AI, TL, M, QUICKDOT;

// ── The stand-in network ──────────────────────────────────────────────────────
const sse = (events) => events.map((e) => (e === '[DONE]' ? 'data: [DONE]\n\n' : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)).join('');
const stream = (text) => new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const antText = (t) => sse([
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]);

function usualReply(url, body) {
  const host = new URL(url).host;
  if (host === 'api.anthropic.com') return stream(antText('ok'));
  if (host === 'api.openai.com') {
    return body && body.stream
      ? stream(sse([{ type: 'chunk', choices: [{ index: 0, delta: { content: 'ok' } }] }, { type: 'chunk', choices: [], usage: { prompt_tokens: 5, completion_tokens: 1 } }, '[DONE]']))
      : json(200, { choices: [{ message: { content: 'ok' } }] });
  }
  return body && body.stream
    ? stream(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\ndata: [DONE]\n\n`)
    : json(200, { choices: [{ message: { content: 'ok' } }] });
}

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { prevEnv[k] = process.env[k]; process.env[k] = v; }
  prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
    calls.push({ url: String(url), host: new URL(String(url)).host, headers, body });
    return forced.length ? forced.shift()() : usualReply(url, body);
  };
  for (const p of [dbPath, keysPath, coKeyPath]) saved[p] = require.cache[p];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
  require.cache[keysPath] = {
    id: keysPath, filename: keysPath, loaded: true,
    exports: {
      activeKeyForSubject: async (sub) => active[sub] || null,
      markStatus: async (...a) => { personWrites.push(a); },
    },
  };
  require.cache[coKeyPath] = { id: coKeyPath, filename: coKeyPath, loaded: true, exports: { markStatus: async (...a) => { companyWrites.push(a); } } };
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  G = require('../llmGateway');
  AI = require('../aiServices');
  TL = require('../integrations/toolLoop');
  ({ OPENROUTER: { models: M }, QUICKDOT } = require('../config'));
});

afterAll(() => {
  globalThis.fetch = prevFetch;
  for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

beforeEach(() => { calls = []; forced = []; active = {}; companyWrites.length = 0; personWrites.length = 0; });

// What llmKeys.activeKeyForSubject answers for a member of a company with keys.
function companyRow({ have = ORDER, status = {}, role = 'member', models = {} } = {}) {
  const keys = ORDER.filter((p) => have.includes(p)).map((p) => ({ provider: p, status: status[p] || 'ok', apiKey: KEYS[p], workspaceId: null }));
  return {
    userId: 'm1', plan: 'enterprise', companyId: CO, role, owner: 'company',
    provider: keys[0].provider, status: keys[0].status, apiKey: keys[0].apiKey, workspaceId: null, keys,
    models: { mode: 'auto', commands: null, quick: null, long: null, web: null, ...models },
  };
}
const onCompany = (opts) => (fn) => A.runWithLlmAuth(A.userAuth(companyRow(opts)), fn);
const onAll = onCompany();

async function drain(gen) { for await (const p of gen) void p; }
async function firstPiece(gen) {
  for await (const p of gen) if (p && typeof p === 'object' && p.__modelId) { await drain(gen); return p; }
  return null;
}

function through(sub, mw = A.withLlmAuth) {
  return new Promise((resolve) => {
    const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    mw({ user: { sub } }, res, (err) => resolve(err ? { err } : { auth: A.currentLlmAuth() }));
  });
}

describe('each call runs on the company key for its model, with that key', () => {
  it('Claude on the Anthropic key, GPT on the OpenAI key, anything else on OpenRouter; never QuickMind\'s key', async () => {
    await onAll(async () => {
      await G.llmCompletion('sys', 'hi', M['claude-sonnet'], 50);
      await G.llmCompletion('sys', 'hi', M.gpt, 50);
      await G.llmCompletion('sys', 'hi', M.gemini, 50);
      await G.llmCompletion('sys', 'hi', M['fast-reply'], 50);   // gpt-oss: not OpenAI's own API
    });
    expect(calls.map((c) => c.host)).toEqual(['api.anthropic.com', 'api.openai.com', 'openrouter.ai', 'openrouter.ai']);
    expect(calls[0].headers.get('x-api-key')).toBe(CO_ANT);
    expect(calls[0].body.model).toBe('claude-sonnet-4-6');
    expect(calls[1].headers.get('authorization')).toBe(`Bearer ${CO_OAI}`);
    expect(calls[2].headers.get('authorization')).toBe(`Bearer ${CO_OR}`);
    expect(calls[2].body.model).toBe(M.gemini);
    expect(calls[3].headers.get('authorization')).toBe(`Bearer ${CO_OR}`);
    for (const c of calls) expect(JSON.stringify([...c.headers])).not.toContain(PLATFORM_KEY);
  });

  it('streams go the same way (the strip\'s answers, QuickDot)', async () => {
    await onAll(async () => {
      await drain(G.llmStream('sys', 'hi', M['claude-opus']));
      await drain(G.llmStreamWithHistory('sys', [{ role: 'user', content: 'hi' }], M.gemini));
    });
    expect(calls.map((c) => [c.host, c.headers.get('x-api-key') || c.headers.get('authorization')])).toEqual([
      ['api.anthropic.com', CO_ANT],
      ['openrouter.ai', `Bearer ${CO_OR}`],
    ]);
  });

  it('with no OpenRouter key, a model of another family runs on the first direct key, mapped to its tier there', async () => {
    await onCompany({ have: ['anthropic', 'openai'] })(() => G.llmCompletion('sys', 'hi', M.gemini, 50));
    await onCompany({ have: ['openai'] })(() => G.llmCompletion('sys', 'hi', M.gemini, 50));
    expect(calls.map((c) => c.host)).toEqual(['api.anthropic.com', 'api.openai.com']);
    expect(calls[0].headers.get('x-api-key')).toBe(CO_ANT);
    expect(calls[0].body.model).toMatch(/^claude-/);
    expect(calls[1].body.model).toMatch(/^gpt-/);
  });

  it('a refused key stops the calls that would run on it, and only those; nothing moves to another key', async () => {
    const on = onCompany({ status: { anthropic: 'invalid' } });
    const err = await on(() => G.llmCompletion('sys', 'hi', M['claude-sonnet'], 50)).catch((e) => e);
    expect(err).toMatchObject({ code: 'byok_invalid_key', byok: true, company: true });
    expect(err.message).toMatch(/^Your organization's AI key was refused\. Let your admin know/);
    expect(calls).toHaveLength(0);                       // not sent anywhere, not to OpenRouter instead
    await on(() => G.llmCompletion('sys', 'hi', M.gemini, 50));
    expect(calls.map((c) => [c.host, c.headers.get('authorization')])).toEqual([['openrouter.ai', `Bearer ${CO_OR}`]]);
  });

  it('the provider refusing a key mid-call: the company\'s sentence, and the verdict on THAT key\'s row', async () => {
    forced = [() => json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })];
    const ant = await onAll(() => G.llmCompletion('sys', 'hi', M['claude-sonnet'], 50)).catch((e) => e);
    expect(ant).toMatchObject({ code: 'byok_invalid_key', company: true });
    forced = [() => json(401, { error: { message: 'No auth credentials found', code: 401 } })];
    const or = await onAll(() => G.llmCompletion('sys', 'hi', M.gemini, 50)).catch((e) => e);
    expect(or).toMatchObject({ code: 'byok_invalid_key', company: true });
    expect(companyWrites).toEqual([[CO, 'anthropic', 'invalid'], [CO, 'openrouter', 'invalid']]);
    expect(personWrites).toEqual([]);
  });

  it('the Google tool loop\'s rounds take the same route (OpenRouter round on the OpenRouter key)', async () => {
    forced = [() => json(200, { choices: [{ message: { role: 'assistant', content: 'done' } }] })];
    await onAll(() => TL._internal._toolCompletion(M.gemini, [{ role: 'user', content: 'calendar?' }], 3000));
    expect(calls.map((c) => [c.host, c.headers.get('authorization')])).toEqual([['openrouter.ai', `Bearer ${CO_OR}`]]);
  });

  it('the keys stay out of sight: not on the context\'s own fields, not in JSON, not in a spread, nor on each key\'s context', () => {
    const auth = A.userAuth(companyRow());
    expect(Object.keys(auth)).not.toContain('_keys');
    expect(Object.keys(auth)).not.toContain('apiKey');
    expect({ ...auth }._keys).toBeUndefined();
    const all = [auth, ...ORDER.map((p) => A.routeFor(auth, { openrouter: M.gemini, anthropic: M['claude-opus'], openai: M.gpt }[p]).auth)];
    for (const a of all) for (const k of Object.values(KEYS)) expect(JSON.stringify(a)).not.toContain(k);
    expect(Object.isFrozen(auth)).toBe(true);
    expect(Object.isFrozen(auth.models)).toBe(true);
    // Each key's context is the company's, for the verdict and the sentence.
    expect(A.routeFor(auth, M.gpt).auth).toMatchObject({ owner: 'company', companyId: CO, provider: 'openai' });
  });

  it('QuickMind\'s key and a person\'s own key are untouched by the routing', () => {
    expect(A.routeFor(A.PLATFORM, M['claude-opus'])).toEqual({ auth: A.PLATFORM, direct: null });
    const own = A.userAuth({ userId: 'u1', provider: 'anthropic', status: 'ok', apiKey: 'sk-ant-api03-own-' + 'x'.repeat(30) });
    const r = A.routeFor(own, M.gemini);
    expect(r.auth).toBe(own);
    expect(r.direct).toBe('anthropic');
  });
});

describe('whose keys a member\'s request opens with (withLlmAuth)', () => {
  it('one key of several refused: the request goes on; every key refused: it stops before anything is sent', async () => {
    active.one = companyRow({ status: { anthropic: 'invalid' } });
    const ok = await through('one');
    expect(ok.auth).toMatchObject({ owner: 'company', companyId: CO });
    active.all = companyRow({ status: { openrouter: 'invalid', anthropic: 'invalid', openai: 'invalid' } });
    const stopped = await through('all');
    expect(stopped.code).toBe(409);
    expect(stopped.body.code).toBe('byok_invalid_key');
    expect(stopped.body.error).toMatch(/^Your organization's AI key was refused/);
    expect(JSON.stringify(stopped.body)).not.toMatch(/OpenRouter|Anthropic|OpenAI/);
  });

  it('a company with no key runs on the AI included with its license: no admins\' choice applies there', async () => {
    active.none = { userId: 'm1', plan: 'enterprise', companyId: CO, provider: null };
    const r = await through('none');
    expect(r.auth).toBe(A.PLATFORM);
    const piece = await A.runWithLlmAuth(r.auth, () => firstPiece(AI.fastChatCompletionStream('sys', 'fix this', { preferredModel: QUICKDOT.model, task: 'quick', command: 'fix this', historyLength: 0, allowPremium: false })));
    expect(piece.__modelId).toBe(M[QUICKDOT.model] || M.quickdot);
    expect(calls[0].headers.get('authorization')).toBe(`Bearer ${PLATFORM_KEY}`);
  });
});

describe('the model each task runs on, as the admins chose (aiServices)', () => {
  const PER_TASK = { mode: 'per_task', commands: 'gpt', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' };
  const run = (models, opts, sys = 'sys', cmd = 'hi') => onCompany({ models })(() => firstPiece(AI.fastChatCompletionStream(sys, cmd, opts)));

  it('quick actions, web answers, long documents and everything else, each on its model', async () => {
    const quick = await run(PER_TASK, { preferredModel: QUICKDOT.model, task: 'quick', command: 'fix this', historyLength: 0, allowPremium: false });
    const web = await run(PER_TASK, { preferredModel: 'auto', web: true, command: 'gold price now', historyLength: 0 });
    const long = await run(PER_TASK, { preferredModel: 'auto', command: 'summarize this', contextText: 'x'.repeat(25000), historyLength: 0 });
    const cmd = await run(PER_TASK, { preferredModel: 'auto', command: 'write a thank-you note', historyLength: 0 });
    expect([quick, web, long, cmd].map((p) => p.__modelId)).toEqual([M.quickdot, M.gemini, M['claude-opus'], M.gpt]);
    expect(calls.map((c) => [c.host, c.body.model])).toEqual([
      ['api.anthropic.com', 'claude-haiku-5-5'],
      ['openrouter.ai', M.gemini],
      ['api.anthropic.com', 'claude-opus-5-5'],
      ['api.openai.com', 'gpt-6.1-terra'],
    ]);
    expect(calls[1].body.plugins).toEqual([{ id: 'web', max_results: 5 }]);   // the web answer still searches
  });

  it('a meeting\'s notes are the long task, and so is anything the caller names long', async () => {
    const p = await run(PER_TASK, { preferredModel: 'gemini-flash', task: 'long' });
    expect(p.__modelId).toBe(M['claude-opus']);
    expect(read('routes/meetings.js')).toMatch(/fastChatCompletionStream\([\s\S]{0,400}task: 'long' \}/);
    // QuickDot asks for the quick task, whole or in pieces (transformPieces.js):
    // both calls spread the one routing that names it.
    const ai = read('routes/ai.js');
    expect(ai).toMatch(/const _qRouting = \{[\s\S]{0,300}task: 'quick',/);
    expect(ai).toContain('fastChatCompletionStream(QUICKDOT.system, command, { ..._qRouting, command })');
    expect(ai).toContain('fastChatCompletionStream(QUICKDOT.system, pieceCommand, { ..._qRouting, command: pieceCommand })');
  });

  it('an admin\'s premium choice is never swapped for a cheaper model (QuickDot asks for none; the plan clamp guards QuickMind\'s spend)', async () => {
    const p = await run({ ...PER_TASK, quick: 'claude-opus' }, { preferredModel: QUICKDOT.model, task: 'quick', command: 'fix this', historyLength: 0, allowPremium: false });
    expect(p.__modelId).toBe(M['claude-opus']);
    expect(p.__clamped).toBe(false);
    expect(calls.map((c) => [c.host, c.body.model])).toEqual([['api.anthropic.com', 'claude-opus-5-5']]);
  });

  it('Automatic: the routing as before (QuickDot on its own model)', async () => {
    const p = await run({ mode: 'auto' }, { preferredModel: QUICKDOT.model, task: 'quick', command: 'fix this', historyLength: 0, allowPremium: false });
    expect(p.__modelId).toBe(M.quickdot);
  });
});
