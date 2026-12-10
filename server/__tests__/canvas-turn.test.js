import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const T = require('../canvas/turn');

const DOC = '# Plan\n\n## Goals\n\nGrow sales by a lot, in every region, every quarter.\n\n## Risks\n\nNone known.';
const quiet = { info() {}, warn() {} };
const company = { id: '11111111-1111-4111-8111-111111111111' };

function fakeStore(doc = { version: 3, content: DOC }) {
  const saved = [];
  return {
    saved,
    limits: () => ({ maxChars: 5000, maxVersions: 50 }),
    latest: async () => doc,
    save: async (row) => {
      saved.push(row);
      if (row.baseVersion !== (doc ? doc.version : 0)) throw Object.assign(new Error('changed'), { code: 'canvas_changed' });
      return { version: (doc ? doc.version : 0) + 1, content: row.content, at: '2026-12-07T00:00:00.000Z', dropped: 0, maxVersions: 50 };
    },
  };
}
const on = { isOn: async (_id, f) => f === 'canvas' };
const off = { isOn: async () => false };

function feed(turn, text, size = 7) {
  let out = '';
  for (let i = 0; i < text.length; i += size) out += turn.push(text.slice(i, i + size));
  return out;
}

describe('canvas turn: the hidden change block', () => {
  it('keeps the [CANVAS] block out of the streamed answer, however the chunks fall', () => {
    const answer = 'I made the goals shorter.\n[CANVAS]{"note":"Shorter goals","edits":[]}[/CANVAS]\nAnything else?';
    for (const size of [1, 2, 5, 8, 9, 1000]) {
      const hb = T.holdBack();
      let out = '';
      for (let i = 0; i < answer.length; i += size) out += hb.push(answer.slice(i, i + size));
      out += hb.end();
      expect(out, `chunks of ${size}`).toBe('I made the goals shorter.\n\nAnything else?');
      expect(hb.block()).toBe('{"note":"Shorter goals","edits":[]}');
      expect(hb.closed()).toBe(true);
    }
  });

  it('passes an answer with no block through untouched, even a stray bracket at the end', () => {
    const hb = T.holdBack();
    expect(hb.push('A list [1] and [CAN')).toBe('A list [1] and ');
    expect(hb.end()).toBe('[CAN');
    expect(hb.block()).toBe(null);
  });
});

describe('canvas turn: when it applies', () => {
  it('does nothing when no canvas is open, the switch is off, or there is no company or chat', async () => {
    const store = fakeStore();
    const deps = { features: on, store, logger: quiet };
    expect(await T.forTurn({ company, userId: 'u', conversationId: 'c' }, deps)).toBe(null);
    expect(await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: false } }, deps)).toBe(null);
    expect(await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { ...deps, features: off })).toBe(null);
    expect(await T.forTurn({ company: null, userId: 'u', conversationId: 'c', canvas: { open: true } }, deps)).toBe(null);
    expect(await T.forTurn({ company, userId: 'u', conversationId: null, canvas: { open: true } }, deps)).toBe(null);
    const broken = { isOn: async () => { throw new Error('db down'); } };
    expect(await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { ...deps, features: broken })).toBe(null);
  });

  it('with a canvas open, the request carries the current document and how to change it', async () => {
    const t = await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { features: on, store: fakeStore(), logger: quiet });
    expect(t.version).toBe(3);
    expect(t.context).toContain('--- CANVAS DOCUMENT, version 3 ---\n' + DOC + '\n--- END OF CANVAS DOCUMENT ---');
    expect(t.context).toContain('[CANVAS]{"note"');
    expect(t.context).toContain('do not make a [FILE]');
  });

  it('an open, empty canvas tells the model it can write the document', async () => {
    const t = await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { features: on, store: fakeStore(null), logger: quiet });
    expect(t.version).toBe(0);
    expect(t.context).toContain('The canvas is empty');
  });
});

describe('canvas turn: the model\'s change', () => {
  async function run(answer, store = fakeStore()) {
    const t = await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { features: on, store, logger: quiet });
    const shown = feed(t, answer);
    const sent = [];
    const tail = await t.finish((o) => sent.push(o));
    return { shown: shown + tail, sent, store };
  }

  it('is applied as a new version made by the agent, and the answer says in a line what changed', async () => {
    const change = { note: 'Shorter goals.', edits: [{ heading: 'Goals', text: '## Goals\n\nGrow sales.' }] };
    const { shown, sent, store } = await run(`Done.\n[CANVAS]${JSON.stringify(change)}[/CANVAS]`);
    expect(store.saved).toHaveLength(1);
    expect(store.saved[0]).toMatchObject({ userId: 'u', companyId: company.id, conversationId: 'c', by: 'agent', baseVersion: 3, note: 'Shorter goals.' });
    expect(store.saved[0].content).toBe('# Plan\n\n## Goals\n\nGrow sales.\n\n## Risks\n\nNone known.');
    expect(shown).toBe('Done.\n\n\nCanvas, version 4: Shorter goals.');
    const ev = sent.find((o) => o.type === 'canvas_updated');
    expect(ev.canvas).toMatchObject({ version: 4, by: 'agent', note: 'Shorter goals.', content: store.saved[0].content });
    expect(shown).not.toContain('[CANVAS]');
  });

  it('an invalid change is refused: nothing saved, the document unchanged, and the answer says so', async () => {
    const { shown, sent, store } = await run('Done.\n[CANVAS]{"edits":[{"heading":"Budget","text":"## Budget\\n\\n10"}]}[/CANVAS]');
    expect(store.saved).toHaveLength(0);
    expect(sent.some((o) => o.type === 'canvas_updated')).toBe(false);
    expect(shown).toContain('The canvas was not changed: there is no section called "Budget". It is still at version 3.');
  });

  it('unreadable JSON and a block cut off before its end are refused too', async () => {
    const a = await run('Ok [CANVAS]{not json at all[/CANVAS]');
    expect(a.store.saved).toHaveLength(0);
    expect(a.shown).toContain('The canvas was not changed');
    const b = await run('Ok [CANVAS]{"document":"# Plan\\n\\nhalf');
    expect(b.store.saved).toHaveLength(0);
    expect(b.shown).toBe('Ok \n\nThe canvas was not changed: the answer stopped before the change was complete. It is still at version 3.');
  });

  it('a change too large for the cap is refused with the numbers', async () => {
    const { shown, store } = await run(`[CANVAS]${JSON.stringify({ document: 'y'.repeat(6000) })}[/CANVAS]`);
    expect(store.saved).toHaveLength(0);
    expect(shown).toContain('the changed document would have 6000 characters, over the limit of 5000');
  });

  it('when the document changed while the answer was written, the change is not forced over it', async () => {
    const store = fakeStore();
    const t = await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { features: on, store, logger: quiet });
    t.push('[CANVAS]{"document":"# New"}[/CANVAS]');
    store.save = async () => { throw Object.assign(new Error('changed'), { code: 'canvas_changed' }); };
    const out = await t.finish(() => {});
    expect(out).toContain('the document was changed while the answer was written');
  });

  it('an answer with no block changes nothing and adds nothing', async () => {
    const { shown, sent, store } = await run('The plan has two sections.');
    expect(shown).toBe('The plan has two sections.');
    expect(sent).toEqual([]);
    expect(store.saved).toHaveLength(0);
  });
});

describe('canvas turn: the request to the model', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  afterEach(() => { globalThis.fetch = realFetch; if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey; });

  async function ask(ctx) {
    process.env.OPENROUTER_API_KEY = 'test-key';
    const bodies = [];
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      const body = [{ choices: [{ delta: { content: 'INTENT: general PASTE: false\nOk.' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
        .map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
      return { ok: true, status: 200, body: new Response(body).body };
    };
    const { processCommandStream } = require('../actionEngine');
    for await (const _ of processCommandStream('', 'make the goals shorter', 'professional', ctx, {})) { }
    return bodies[0];
  }

  it('puts the document in the request\'s own message, never in the cached system prompt, and leaves the system prompt the same', async () => {
    const t = await T.forTurn({ company, userId: 'u', conversationId: 'c', canvas: { open: true } }, { features: on, store: fakeStore(), logger: quiet });
    const withCanvas = await ask('memory notes' + t.context);
    const without = await ask('memory notes');
    const sys = (b) => b.messages.filter((m) => m.role === 'system').map((m) => JSON.stringify(m.content)).join('');
    const user = (b) => JSON.stringify(b.messages.filter((m) => m.role === 'user'));
    expect(sys(withCanvas)).toBe(sys(without));
    expect(sys(withCanvas)).not.toContain('CANVAS DOCUMENT');
    expect(user(withCanvas)).toContain('Grow sales by a lot');
    expect(user(without)).not.toContain('CANVAS');
  });

  describe('wiring in the command route', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'ai.js'), 'utf8');
    it('reads the canvas only from the request, and adds it to the per-request context', () => {
      expect(src).toContain("await require('../canvas/turn').forTurn({ company: req.company, userId, conversationId: activeConvId, canvas: req.body?.canvas })");
      expect(src).toContain("processConversationStream(_scrCtx, _history, command, _ctx + _codeCtx + _canvasCtx, _opts)");
      expect(src).toContain("processCommandStream(_scrCtx, command, 'professional', _ctx + _codeCtx + _canvasCtx, _opts)");
    });
    it('hides the block before any other rewriting, and applies the change before the done event goes out', () => {
      expect(src.indexOf("if (event.type === 'chunk' && _canvasTurn)")).toBeLessThan(src.indexOf("if (event.type === 'chunk' && _joiner)"));
      const finishAt = src.indexOf("if (event.type === 'done' && _canvasTurn) fullResponse += await _canvasTurn.finish(");
      expect(finishAt).toBeGreaterThan(0);
      const writeAt = src.indexOf("if (event.type === 'model_used' && _plan.enterprise) continue;");
      expect(finishAt).toBeLessThan(writeAt);
    });
    it('makes no forced file while a canvas is open', () => {
      expect(src).toContain("if (_canvasTurn) logger.info('ai', 'A canvas is open: changes go to the canvas, so no file is forced');\n    else if (!_fileSpec && !_screenEdit && !_continuing) {");
    });
  });
});
