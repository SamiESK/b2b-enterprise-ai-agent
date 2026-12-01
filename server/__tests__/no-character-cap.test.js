import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// "Remove the character cap to stop receiving the api errors and ai stream
// errors … for both enterprise and the client consumer app" (2026-11-08).
// /api/ai/command and /api/ai/quickdot refused anything over 20,000
// characters (a long paste in the strip, the main window or the phone; a long
// selection in QuickDot), and read-aloud refused an answer over 20,000. The
// caps are gone on the server both apps share. What a long request meets
// instead is handled: a transform's answer would be cut at the reply's token
// limit, so a long one is done in pieces (transformPieces.js); a request over
// a model's window goes once more on the long-context model on QuickMind's key,
// and gets a sentence on a person's or a company's own key (promptTooLong.js).
const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const AI = read('routes/ai.js');
const routeOf = (name) => AI.slice(AI.indexOf(`router.post('/${name}'`), AI.indexOf('router.', AI.indexOf(`router.post('/${name}'`) + 10));

describe('no character cap', () => {
  it('a command of any length is taken; only one that is not text is refused', () => {
    const r = routeOf('command');
    expect(r).not.toMatch(/commandMaxChars|must be a string under|characters` \}\)/);
    expect(r).toContain("if (typeof command !== 'string') {\n    return res.status(400).json({ error: 'command must be text' });");
    expect(read('config.js')).not.toMatch(/commandMaxChars|COMMAND_MAX_CHARS/);
  });

  it('a QuickDot transform of any length is taken', () => {
    expect(routeOf('quickdot')).not.toMatch(/maxChars|must be under/);
    expect(read('config.js')).not.toMatch(/QUICKDOT_MAX_CHARS/);
    expect(require('../config').QUICKDOT.maxChars).toBeUndefined();
  });

  it('read-aloud of a long answer reads its start instead of failing', () => {
    expect(routeOf('tts')).not.toMatch(/text\.length > \d|error: 'text too long'/);
    // The bound that was always there: the first 6,000 characters are spoken.
    expect(read('aiServices.js')).toContain('const bounded = clean.slice(0, 6000);');
  });

  it('the request body\'s own limit is all that is left, and it is 25 MB', () => {
    expect(read('config.js')).toContain("bodyLimitJson:      process.env.BODY_LIMIT_JSON             || '25mb',");
  });
});

// ── A long transform, in pieces ───────────────────────────────────────────────

const P = require('../transformPieces');
const { buildTransformCommand } = require('../../desktop/lib/transformCommand');
const para = (i, words) => `Paragraph ${i}. ${'word '.repeat(words).trim()}`;

describe('a transform is read back into its parts', () => {
  it('the app\'s own command, plain or formatted: rebuilt as one piece it is the command', () => {
    for (const rich of [false, true]) {
      const text = 'Dear Ana,\n\nText:\nthe form field is labeled Text: on purpose.\n\nThanks';
      const cmd = buildTransformCommand({ instruction: 'Fix the grammar', text, rich });
      const parts = P.parseTransform(cmd);
      expect(parts.instruction).toBe('Fix the grammar');
      expect(parts.text).toBe(text);   // its own "Text:" line stays in the text
      expect(parts.rules.startsWith('[Output rules: return ONLY the resulting text')).toBe(true);
      expect(P.pieceCommand(parts, parts.text, 0, 1)).toBe(cmd);
    }
  });

  it('any other command is not a transform', () => {
    expect(P.parseTransform('summarize this page')).toBe(null);
    expect(P.parseTransform('Polish\n\nText:\nabc')).toBe(null);
  });
});

describe('a long text is split at paragraph breaks, and joins back exactly', () => {
  const doc = `\n\n${Array.from({ length: 40 }, (_, i) => para(i, 300)).join('\n\n')}\n\n\`\`\`js\nconst a = 1;\n\n\nconst b = 2;\n\`\`\`\n\n${'x'.repeat(30000)}\n`;
  const pieces = P.splitText(doc);

  it('no piece over PIECE_CHARS, and joined back the pieces are the text', () => {
    expect(P.PIECE_CHARS).toBe(12000);
    expect(pieces.length).toBeGreaterThan(5);
    for (const p of pieces) expect(p.text.length).toBeLessThanOrEqual(P.PIECE_CHARS);
    expect(pieces.map((p) => p.text + p.sep).join('')).toBe(doc);
  });

  it('pieces end where paragraphs end, and a ``` block is never cut at its blank lines', () => {
    for (const p of pieces.slice(0, -4)) expect(p.sep === '' || /\n\s*\n/.test(p.sep), JSON.stringify(p.sep)).toBe(true);
    expect(pieces.some((p) => p.text.includes('const a = 1;\n\n\nconst b = 2;'))).toBe(true);
  });

  it('a paragraph longer than a piece goes by lines, then sentences, then a plain cut', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${'y'.repeat(400)}`).join('\n');
    const sentences = Array.from({ length: 60 }, (_, i) => `Sentence ${i} ${'z'.repeat(400)}.`).join(' ');
    for (const t of [lines, sentences, 'q'.repeat(30000)]) {
      const s = P.splitText(t);
      expect(s.length).toBeGreaterThan(1);
      for (const p of s) expect(p.text.length).toBeLessThanOrEqual(P.PIECE_CHARS);
      expect(s.map((p) => p.text + p.sep).join('')).toBe(t);
    }
  });

  it('every piece\'s request stays under the 20,000 a server from before this change refused', () => {
    const parts = P.parseTransform(buildTransformCommand({ instruction: 'Rewrite this in a warmer, more professional tone without changing its meaning', text: doc, rich: true }));
    pieces.forEach((p, i) => expect(P.pieceCommand(parts, p.text, i, pieces.length).length).toBeLessThan(20000));
  });

  it('a text that fits one piece is one piece, as it always was', () => {
    expect(P.splitText('short text')).toEqual([{ text: 'short text', sep: '' }]);
  });
});

describe('the pieces are run as one transform', () => {
  const parts = { instruction: 'Polish', text: Array.from({ length: 30 }, (_, i) => para(i, 1500)).join('\n\n'), rules: '[Output rules: x]' };
  const textOf = (cmd) => cmd.slice(cmd.indexOf('\n\nText:\n') + 8, cmd.lastIndexOf('\n\n[Output rules:'));
  const partOf = (cmd) => Number((cmd.match(/part (\d+) of/) || [])[1]);

  it('three at a time, joined in order, each told it is a part, its blank lines tidied', async () => {
    let live = 0;
    let peak = 0;
    const r = await P.runInPieces(parts, async (cmd) => {
      live++; peak = Math.max(peak, live);
      await new Promise((ok) => setTimeout(ok, 30 - partOf(cmd)));   // later parts answer first
      live--;
      return { text: `\n\n${textOf(cmd).toUpperCase()}\n\n`, usage: { prompt_tokens: 1 }, modelId: 'anthropic/claude-haiku-5.5', modelUsed: 'Claude Haiku' };
    });
    const pieces = P.splitText(parts.text);
    expect(peak).toBe(P.CONCURRENCY);
    expect(r.text).toBe(pieces.map((p) => p.text.toUpperCase() + p.sep).join(''));
    expect(r.pieces).toHaveLength(pieces.length);
    expect(r.pieces[1].command).toContain(`(This is part 2 of ${pieces.length} of a longer text.`);
    expect([r.declined, r.modelId]).toEqual([false, 'anthropic/claude-haiku-5.5']);
  });

  it('a piece the model declines stays as it was; every piece declined is the decline', async () => {
    const pieces = P.splitText(parts.text);
    const one = await P.runInPieces(parts, async (cmd) => ({ text: partOf(cmd) === 2 ? 'CANNOT_FULFILL: a list of names' : textOf(cmd).toUpperCase() }));
    expect(one.text).toBe(pieces.map((p, i) => (i === 1 ? p.text : p.text.toUpperCase()) + p.sep).join(''));
    const all = await P.runInPieces(parts, async () => ({ text: 'CANNOT_FULFILL: this is not text' }));
    expect(all).toMatchObject({ declined: true, text: 'CANNOT_FULFILL: this is not text' });
  });

  it('a piece that fails fails the whole, and no more pieces are started', async () => {
    let started = 0;
    await expect(P.runInPieces(parts, async (cmd) => {
      started++;
      if (partOf(cmd) === 1) throw Object.assign(new Error('refused'), { code: 'byok_no_credit' });
      await new Promise((ok) => setTimeout(ok, 20));
      return { text: 'x' };
    })).rejects.toMatchObject({ code: 'byok_no_credit' });
    expect(started).toBeLessThanOrEqual(P.CONCURRENCY);
  });

  it('the person leaving starts no more pieces', async () => {
    let started = 0;
    await P.runInPieces(parts, async () => { started++; return { text: 'x' }; }, { shouldStop: () => started >= 2 });
    expect(started).toBe(2);
  });
});

describe('the QuickDot route runs a long transform in pieces, as one request', () => {
  const r = routeOf('quickdot');

  it('only a transform longer than one piece goes in pieces', () => {
    expect(r).toContain("const _qParts = require('../transformPieces').parseTransform(command);");
    expect(r).toContain("const _qPieces = !!_qParts && _qParts.text.length > require('../transformPieces').PIECE_CHARS;");
    expect(r).toContain('const stream = _qPieces ? [] : fastChatCompletionStream(QUICKDOT.system, command, { ..._qRouting, command });');
  });

  it('every piece on the same model, key and plan, in this request; the person leaving stops it', () => {
    expect(r).toContain('for await (const chunk of fastChatCompletionStream(QUICKDOT.system, pieceCommand, { ..._qRouting, command: pieceCommand })) {');
    expect(r).toContain("runInPieces(_qParts, runOne, { shouldStop: () => clientGone });");
  });

  it('metered piece by piece in one transaction, and counted once', () => {
    expect(r).toContain("const _qtxn = startTxn({ label: 'quickdot', userId: uid, kind: 'quickdot' });");
    expect(r).toContain('countRequest: i === 0,');
    expect((r.match(/startTxn\(/g) || []).length).toBe(1);
  });

  it('the whole answer is still checked and sent once', () => {
    expect(r).toContain('const _fixed = undoAddedEscapes(answer, command);');
    expect(r).toContain('const fullResponse = sanitizeOutput(_fixed.text);');
  });
});

// ── Longer than the model reads ──────────────────────────────────────────────

const PT = require('../promptTooLong');
const BODIES = {
  openrouter: '{"error":{"message":"This endpoint\'s maximum context length is 128000 tokens. However, you requested about 412044 tokens (404044 of text input, 8000 in the output). Please reduce the length of either one.","code":400}}',
  anthropic: '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 215144 tokens > 200000 maximum"}}',
  openai: '{"error":{"message":"This model\'s maximum context length is 128000 tokens. However, your messages resulted in 300000 tokens. Please reduce the length of the messages.","type":"invalid_request_error","code":"context_length_exceeded"}}',
  gemini: '{"error":{"message":"The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).","code":400}}',
};

describe('a request longer than the model reads is known by its wording', () => {
  it('each provider\'s words, and a 413', () => {
    for (const [k, b] of Object.entries(BODIES)) expect(PT.isPromptTooLong(400, b), k).toBe(true);
    expect(PT.isPromptTooLong(413, '')).toBe(true);
  });

  it('any other refusal is not', () => {
    expect(PT.isPromptTooLong(400, '{"error":{"message":"invalid model id"}}')).toBe(false);
    expect(PT.isPromptTooLong(401, BODIES.anthropic)).toBe(false);
    expect(PT.isPromptTooLong(500, BODIES.openai)).toBe(false);
  });

  it('on a person\'s or a company\'s own key it is byok_too_long, in words; OpenAI\'s verification still its own', () => {
    const R = require('../llmKeyRules');
    for (const [k, b] of Object.entries(BODIES)) expect(R.classifyProviderStatus(k === 'gemini' ? 'openrouter' : k, 400, b), k).toBe('byok_too_long');
    expect(R.classifyProviderStatus('openai', 400, '{"error":{"message":"Your organization must be verified to stream this model."}}')).toBe('byok_model_unavailable');
    expect(R.byokError('byok_too_long', 'anthropic').message)
      .toBe("The model on your Anthropic key can't read that much text at once. Try a shorter text, or pick a model that reads more in Settings → AI Model.");
    expect(R.byokError('byok_too_long', 'openai', { company: true }).message)
      .toBe("Your organization's AI can't read that much text at once. Try a shorter text, or ask about part of it.");
    expect(R.byokError('byok_too_long', 'openai', { company: true, admin: true }).message)
      .toBe("Your organization's AI can't read that much text at once. Try a shorter text, or choose a model that reads more in Admin › AI models & keys.");
  });
});

// The real openrouterClient against a stand-in network (byok-openrouter.test.js's harness).
const PLATFORM_KEY = 'sk-or-v1-platform-' + 'p'.repeat(30);
const USER_KEY = 'sk-or-v1-user-' + 'u'.repeat(30);
const dbPath = require.resolve('../db');
const keysPath = require.resolve('../llmKeys');
const RELOAD = ['../config', '../llmAuth', '../llmQueue', '../llmClient', '../openrouterClient', '../usageMeter'];
const ENV = { OPENROUTER_API_KEY: PLATFORM_KEY, AI_RETRY_MAX: '1', AI_RETRY_BASE_DELAY: '1' };
const saved = {};
const prevEnv = {};
let prevFetch;
const statusWrites = [];
let calls = [];
let replies = [];
let A, OR, LONG;

const sse = (...chunks) => chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('');
const STREAM_OK = (t) => () => new Response(sse({ choices: [{ delta: { content: t } }] }, '[DONE]'), { status: 200 });
const JSON_OK = (t) => () => new Response(JSON.stringify({ choices: [{ message: { content: t } }] }), { status: 200 });
const TOO_LONG = (body = BODIES.openrouter) => () => new Response(body, { status: 400 });

describe('on QuickMind\'s key it goes once more on the long-context model; on a person\'s, never', () => {
  beforeAll(() => {
    for (const [k, v] of Object.entries(ENV)) { prevEnv[k] = process.env[k]; process.env[k] = v; }
    prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ auth: new Headers(init.headers || {}).get('authorization'), body: init.body ? JSON.parse(init.body) : null });
      const next = replies.length > 1 ? replies.shift() : replies[0];
      return next();
    };
    for (const p of [dbPath, keysPath]) saved[p] = require.cache[p];
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query: async () => ({ rows: [] }) } } };
    require.cache[keysPath] = { id: keysPath, filename: keysPath, loaded: true, exports: { markStatus: async (...a) => { statusWrites.push(a); }, activeKeyForSubject: async () => null } };
    for (const m of RELOAD) delete require.cache[require.resolve(m)];
    A = require('../llmAuth');
    OR = require('../openrouterClient');
    LONG = require('../config').OPENROUTER.models[PT.LONG_CONTEXT_MODEL_KEY];
  });
  afterAll(() => {
    globalThis.fetch = prevFetch;
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
    for (const m of RELOAD) delete require.cache[require.resolve(m)];
  });
  beforeEach(() => { calls = []; replies = []; statusWrites.length = 0; });

  const drain = async (gen) => { let t = ''; for await (const x of gen) if (typeof x === 'string') t += x; return t; };
  const onUserKey = (fn) => A.runWithLlmAuth(A.userAuth({ userId: 'u1', provider: 'openrouter', status: 'ok', apiKey: USER_KEY }), fn);

  it('the long-context model is Gemini 2.5 Pro', () => {
    expect(LONG).toBe('google/gemini-2.5-pro');
  });

  it('a streamed answer: refused for its length, then answered by the long-context model', async () => {
    replies = [TOO_LONG(), STREAM_OK('read it all')];
    expect(await drain(OR.openrouterStream('sys', 'a very long command', 'openai/gpt-4o'))).toBe('read it all');
    expect(calls.map((c) => c.body.model)).toEqual(['openai/gpt-4o', LONG]);
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${PLATFORM_KEY}`, `Bearer ${PLATFORM_KEY}`]);
  });

  it('one-shot answers too, with or without history', async () => {
    replies = [TOO_LONG(BODIES.anthropic), JSON_OK('summary')];
    expect(await OR.openrouterCompletion('sys', 'long', 'anthropic/claude-haiku-4.5', 100)).toBe('summary');
    expect(calls.map((c) => c.body.model)).toEqual(['anthropic/claude-haiku-4.5', LONG]);
    calls = [];
    replies = [TOO_LONG(BODIES.openai), JSON_OK('ok')];
    expect(await OR.openrouterCompletionWithMessages('sys', [{ role: 'user', content: 'long' }], 'openai/gpt-4o', 100)).toBe('ok');
    expect(calls.map((c) => c.body.model)).toEqual(['openai/gpt-4o', LONG]);
  });

  it('too long for the long-context model itself: the refusal, not a loop', async () => {
    replies = [TOO_LONG(BODIES.gemini)];
    await expect(drain(OR.openrouterStream('sys', 'x', LONG))).rejects.toThrow(/OpenRouter error 400/);
    expect(calls).toHaveLength(1);
  });

  it('on a person\'s own key: no other model, one request, the sentence, nothing marked on the key', async () => {
    replies = [TOO_LONG()];
    await expect(onUserKey(() => drain(OR.openrouterStream('sys', 'x', 'openai/gpt-4o')))).rejects.toMatchObject({ code: 'byok_too_long', byok: true, status: 409 });
    replies = [TOO_LONG()];
    await expect(onUserKey(() => OR.openrouterCompletion('sys', 'x', 'openai/gpt-4o', 50))).rejects.toMatchObject({ code: 'byok_too_long' });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.body.model === 'openai/gpt-4o')).toBe(true);
    expect(statusWrites).toEqual([]);
  });

  it('any other 400 is still a refusal on our key, as before', async () => {
    replies = [() => new Response('{"error":{"message":"invalid model id"}}', { status: 400 })];
    await expect(drain(OR.openrouterStream('sys', 'x', 'openai/gpt-4o'))).rejects.toThrow(/OpenRouter error 400/);
    expect(calls).toHaveLength(1);
  });
});

// ── The QuickDot route itself, run ───────────────────────────────────────────
// The real handler (routes/ai.js), its model, metering, plan and user stubbed:
// what the app receives, and what is counted, for a short and a long transform.
describe('the QuickDot route, run: a long transform in pieces, one answer, counted once', () => {
  const stubbed = ['../aiServices', '../usageMeter', '../planGate', '../conversationSync', '../redis', '../analytics'];
  const before = {};
  let handler;
  let modelCalls = [];
  let metered = [];
  let txns = [];

  beforeAll(() => {
    for (const m of [...stubbed, '../routes/ai']) { const p = require.resolve(m); before[p] = require.cache[p]; delete require.cache[p]; }
    const put = (m, exports) => { const p = require.resolve(m); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
    const noop = () => {};
    put('../aiServices', new Proxy({
      fastChatCompletionStream: async function* (system, command, opts) {
        modelCalls.push({ command, opts });
        yield { __modelUsed: 'Claude Haiku', __modelId: 'anthropic/claude-haiku-5.5' };
        const at = command.indexOf('\n\nText:\n');
        const text = command.slice(at + 8, command.lastIndexOf('\n\n[Output rules:'));
        yield `\n${text.toUpperCase()}\n`;
        yield { __usage: { prompt_tokens: Math.ceil(command.length / 4), completion_tokens: Math.ceil(text.length / 4) } };
      },
    }, { get: (t, k) => (k in t ? t[k] : noop) }));
    put('../usageMeter', new Proxy({
      meterLLM: (uid, m) => metered.push(m),
      checkQuota: async () => ({ ok: true }),
      startTxn: (o) => { txns.push(o); return o; },
      flushTxn: async () => {},
    }, { get: (t, k) => (k in t ? t[k] : noop) }));
    put('../planGate', new Proxy({
      checkPlanLimit: async () => ({ ok: true }), getUserPlan: async () => 'pro', allowPremium: async () => false,
    }, { get: (t, k) => (k in t ? t[k] : async () => ({ ok: true })) }));
    put('../conversationSync', new Proxy({ upsertUser: async () => 'u1' }, { get: (t, k) => (k in t ? t[k] : async () => null) }));
    put('../redis', { client: null });
    put('../analytics', { track: noop });
    const router = require('../routes/ai');
    const layer = router.stack.find((l) => l.route && l.route.path === '/quickdot');
    handler = layer.route.stack[layer.route.stack.length - 1].handle;
  });
  afterAll(() => {
    for (const [p, mod] of Object.entries(before)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
  });
  beforeEach(() => { modelCalls = []; metered = []; txns = []; });

  async function quickdot(command) {
    const events = [];
    const res = {
      headersSent: true, setHeader() {}, status() { return this; }, json() {}, on() {}, once() {}, flushHeaders() {},
      write(s) { for (const line of String(s).split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6))); },
      end() {},
    };
    await handler({ body: { command }, user: { sub: 'sub-1' }, on() {} }, res);
    await new Promise((ok) => setTimeout(ok, 20));   // metering runs once the user id resolves
    return events;
  }

  it('a short transform: one call to the model, as always', async () => {
    const events = await quickdot(buildTransformCommand({ instruction: 'Polish', text: 'hello there' }));
    expect(modelCalls).toHaveLength(1);
    // As it always went: the model's answer, which the app trims (readTransformResult).
    expect(events.filter((e) => e.type === 'chunk').map((e) => e.content)).toEqual(['\nHELLO THERE\n']);
    expect(metered.map((m) => m.countRequest)).toEqual([true]);
  });

  it('a 60,000-character selection: in pieces, every one asked for the quick task, the answer whole and in order', async () => {
    const text = Array.from({ length: 24 }, (_, i) => `Paragraph ${i}. ${'word '.repeat(480).trim()}`).join('\n\n');
    expect(text.length).toBeGreaterThan(55000);
    const events = await quickdot(buildTransformCommand({ instruction: 'Polish', text }));
    expect(modelCalls.length).toBe(P.splitText(text).length);
    expect(modelCalls.length).toBeGreaterThan(1);
    for (const c of modelCalls) {
      expect(c.command.length).toBeLessThan(20000);
      expect(c.opts).toMatchObject({ task: 'quick', preferredModel: 'quickdot', command: c.command });
    }
    expect(events.map((e) => e.type)).toEqual(['model_used', 'chunk', 'done']);
    expect(events[1].content).toBe(text.toUpperCase());
    // One transaction, every piece metered in it, the request counted once.
    expect(txns).toHaveLength(1);
    expect(metered).toHaveLength(modelCalls.length);
    expect(metered.map((m) => m.countRequest)).toEqual(modelCalls.map((_, i) => i === 0));
    expect(metered.every((m) => m.usage && m.usage.prompt_tokens > 0)).toBe(true);
  });

  it('a long command that is not a transform goes whole, in one call', async () => {
    const long = `summarize this:\n${'x '.repeat(30000)}`;
    await quickdot(long);
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0].command).toBe(long);
  });
});
