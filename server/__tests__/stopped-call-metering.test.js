import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const gatewayPath = require.resolve('../llmGateway');
const meterPath = require.resolve('../usageMeter');
const clientPath = require.resolve('../llmClient');
const saved = {};
const metered = [];
let reply;
let LLM;

beforeAll(() => {
  for (const p of [gatewayPath, meterPath, clientPath]) saved[p] = require.cache[p];
  require.cache[gatewayPath] = {
    id: gatewayPath, filename: gatewayPath, loaded: true,
    exports: {
      llmCompletion: (sys, msg, model, maxTokens, opts) => reply(opts),
      llmCompletionWithMessages: async () => '',
      effectiveModelId: (m) => m,
    },
  };
  require.cache[meterPath] = { id: meterPath, filename: meterPath, loaded: true, exports: { meterLLM: (userId, m) => { metered.push({ userId, ...m }); } } };
  delete require.cache[clientPath];
  LLM = require('../llmClient');
});

afterAll(() => {
  for (const [p, mod] of Object.entries(saved)) { if (mod) require.cache[p] = mod; else delete require.cache[p]; }
});

beforeEach(() => { metered.length = 0; });

const stoppedBy = (ctrl) => (opts) => new Promise((ok, fail) => {
  opts.signal.addEventListener('abort', () => fail(Object.assign(new Error('The model call was stopped'), { name: 'AbortError' })));
  setTimeout(() => ctrl.abort(), 5);
});

describe('a background call that is stopped part way (#213)', () => {
  it('is counted with the prompt that was sent, marked as stopped', async () => {
    const ctrl = new AbortController();
    reply = stoppedBy(ctrl);
    await expect(LLM.backgroundCompletion('Fix this file.', 'the spec and its problems', { label: 'file-check-fix', tier: 'quality', userId: 'u1', signal: ctrl.signal })).rejects.toThrow('stopped');
    expect(metered).toHaveLength(1);
    expect(metered[0]).toMatchObject({
      userId: 'u1', endpoint: 'file-check-fix', model: LLM.BACKGROUND_MODEL, status: 'stopped',
      inputText: 'Fix this file. the spec and its problems', outputText: '', countRequest: false,
    });
    expect(metered[0].usage).toBeUndefined();
    expect(metered[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('a call stopped before it was sent is not counted', async () => {
    const gone = new AbortController();
    gone.abort();
    reply = () => { throw new Error('should not be called'); };
    await expect(LLM.backgroundCompletion('sys', 'msg', { label: 'file-check-fix', userId: 'u1', signal: gone.signal })).rejects.toThrow('Stopped before it started');
    expect(metered).toHaveLength(0);
  });

  it('a call that fails for another reason is not counted as stopped, and one with no user is not counted', async () => {
    const live = new AbortController();
    reply = async () => { throw Object.assign(new Error('bad request'), { status: 400 }); };
    await expect(LLM.backgroundCompletion('sys', 'msg', { label: 'file-check-fix', userId: 'u1', signal: live.signal })).rejects.toThrow('bad request');
    expect(metered).toHaveLength(0);
    const ctrl = new AbortController();
    reply = stoppedBy(ctrl);
    await expect(LLM.backgroundCompletion('sys', 'msg', { label: 'file-check-fix', signal: ctrl.signal })).rejects.toThrow('stopped');
    expect(metered).toHaveLength(0);
  });

  it('a call that finishes is counted as before, with what the provider reported', async () => {
    const ctrl = new AbortController();
    reply = async (opts) => { opts.onUsage({ prompt_tokens: 120, completion_tokens: 40 }); return 'fixed'; };
    expect(await LLM.backgroundCompletion('sys', 'msg', { label: 'file-check-fix', tier: 'quality', userId: 'u1', signal: ctrl.signal })).toBe('fixed');
    expect(metered).toHaveLength(1);
    expect(metered[0]).toMatchObject({ endpoint: 'file-check-fix', usage: { prompt_tokens: 120, completion_tokens: 40 }, outputText: 'fixed' });
    expect('status' in metered[0]).toBe(false);
  });
});

describe('a background call tells its caller when it starts and how it ended (#171)', () => {
  it('says when it leaves the queue, before the model is asked, and passes on the finish reason', async () => {
    const order = [];
    let finish = null;
    reply = async (opts) => { order.push('model'); opts.onFinish('length'); return 'cut text'; };
    const text = await LLM.backgroundCompletion('sys', 'msg', { label: 'file-check-fix', userId: 'u1', onStart: () => order.push('start'), onFinish: (r) => { finish = r; } });
    expect(text).toBe('cut text');
    expect(order).toEqual(['start', 'model']);
    expect(finish).toBe('length');
  });

  it('a call stopped while it waited never says it started', async () => {
    const gone = new AbortController();
    gone.abort();
    let started = false;
    reply = () => { throw new Error('should not be called'); };
    await expect(LLM.backgroundCompletion('sys', 'msg', { signal: gone.signal, onStart: () => { started = true; } })).rejects.toThrow('Stopped before it started');
    expect(started).toBe(false);
  });
});
