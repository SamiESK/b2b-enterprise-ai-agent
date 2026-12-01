import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A long dictation's cleanup, 2026-11-09: "give the cleanup more room, and
// paste the uncleaned transcript when it still runs out". The answer was
// capped at 2,048 tokens (about 1,100-1,200 words on Haiku 5.5), and the word
// check, which counts a word as kept if it appears anywhere in the answer, let
// a cut answer through: the paste was missing its end, with no word about it.
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(SERVER, f), 'utf8');

const C = require('../config');
const R = require('../dictationRoom');
const M = C.OPENROUTER.models;

// Ordinary prose, 1,500 words of it: the docs' own sentences.
const PROSE = (read('../docs/adr/0035-the-mic-is-ready-before-the-key.md') + '\n' + read('../docs/adr/0044-big-files.md'))
  .replace(/[`#*|>[\]()_]/g, ' ').split(/\s+/).filter(Boolean);
const words = (n) => PROSE.slice(0, n).join(' ');

describe('the room grows with the dictation', () => {
  it('a short dictation keeps the floor it had; a long one gets room for every word; never past the cap', () => {
    expect(R.cleanupMaxTokens('see you at four')).toBe(C.TOKENS.dictationCleanup);
    expect(C.TOKENS.dictationCleanup).toBe(2048);
    // 1,200 words need ~2,100 tokens at Haiku 5.5's ~1.75 a word: past the old cap.
    expect(R.cleanupMaxTokens(words(1200))).toBeGreaterThan(1200 * 1.75 + 400);
    expect(R.cleanupMaxTokens(words(1200))).toBe(1200 * 2.5 + 512);
    expect(R.cleanupMaxTokens(words(5000 > PROSE.length ? PROSE.length : 5000))).toBeLessThanOrEqual(C.TOKENS.dictationCleanupMax);
    expect(R.cleanupMaxTokens('w '.repeat(10000))).toBe(C.TOKENS.dictationCleanupMax);
    expect(C.TOKENS.dictationCleanupMax).toBe(8192);
  });
});

describe('the cleanup answers before the client stops waiting', () => {
  it('an installed app (no wait named) hears back inside its 30 s; a named wait is honored, up to 3 minutes', () => {
    expect(R.cleanupDeadlineMs({ startedAt: 1000, now: 1000 })).toBe(25_000);
    expect(R.cleanupDeadlineMs({ startedAt: 0, now: 4000 })).toBe(21_000);
    expect(R.cleanupDeadlineMs({ waitMs: 100_000, startedAt: 0, now: 0 })).toBe(95_000);
    expect(R.cleanupDeadlineMs({ waitMs: 10 ** 7, startedAt: 0, now: 0 })).toBe(175_000);
    expect(R.cleanupDeadlineMs({ waitMs: 'soon', startedAt: 0, now: 0 })).toBe(25_000);
    expect(R.cleanupDeadlineMs({ waitMs: 1000, startedAt: 0, now: 0 })).toBe(25_000);   // too short to be a wait
    expect(R.cleanupDeadlineMs({ startedAt: 0, now: 60_000 })).toBe(3_000);
  });
});

describe('why the limit, not the word check, has to keep a cut answer out', () => {
  it('an answer cut after 40% of a 1,500-word dictation passes the word check', () => {
    const { checkCleanup } = require('../dictationSafety');
    const r = checkCleanup(words(1500), words(600), { retentionMin: C.AI.dictationRetentionMin, injectionMax: C.AI.dictationInjectionMax });
    expect(r.ok).toBe(true);
    expect(r.retention).toBeGreaterThan(0.75);
  });
});

describe('the real cleanDictation, its model and database stood in for', () => {
  // As dictation-model.test.js: the model answers `reply`, says how it
  // finished, and can be late.
  async function cleanWith({ reply, finish = 'stop', delayMs = 0, raw, deadlineMs }) {
    const paths = ['../llmClient', '../db', '../aiServices'].map((p) => require.resolve(p));
    const saved = paths.map((p) => require.cache[p]);
    const asked = [];
    const rows = [];
    const stub = (p, exports) => { require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
    stub(paths[0], new Proxy({}, { get: (_, k) => (k === 'backgroundCompletionWithMessages'
      ? async (_sys, _msgs, opts) => {
        asked.push(opts);
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (typeof opts.onFinish === 'function') opts.onFinish(finish);
        return reply;
      }
      : async () => '') }));
    stub(paths[1], { pool: { query: async (sql, params) => { if (/dictation_pairs/.test(sql)) rows.push(params); return { rows: [] }; } } });
    delete require.cache[paths[2]];
    try {
      const AI = require('../aiServices');
      const out = await AI.cleanDictation(raw, 'Notes', [], { fieldContext: '', confidence: 0.99, ...(deadlineMs ? { deadlineMs } : {}) });
      await new Promise((r) => setTimeout(r, 0));
      return { out, asked, rows };
    } finally {
      paths.forEach((p, i) => { if (saved[i]) require.cache[p] = saved[i]; else delete require.cache[p]; });
    }
  }
  const RAW = words(1500);
  const LAST = PROSE.slice(1490, 1500).join(' ');
  const pathOf = (rows) => rows.map((r) => r[9]);

  it('asks for room in proportion to the words said', async () => {
    const { asked } = await cleanWith({ reply: `F: ${RAW}`, raw: RAW });
    expect(asked[0].maxTokens).toBeGreaterThan(C.TOKENS.dictationCleanup);
    expect(asked[0]).toMatchObject({ tier: 'dictation', label: 'dictation-cleanup', priority: 'interactive' });
    expect(typeof asked[0].onFinish).toBe('function');
  });

  it('an answer that reached its limit is never pasted: the uncleaned transcript goes, every word of it', async () => {
    const { out, rows } = await cleanWith({ reply: `F: ${words(600)}`, finish: 'length', raw: RAW });
    expect(out).toContain(LAST);
    expect(out.length).toBeGreaterThan(words(600).length * 2);
    expect(pathOf(rows)).toEqual(['cut']);
    expect(rows[0][8]).toBe(M.dictation);
  });

  it('an answer later than the client can wait: the uncleaned transcript, on time', async () => {
    const t0 = Date.now();
    const { out, rows } = await cleanWith({ reply: `F: ${RAW}`, delayMs: 400, raw: RAW, deadlineMs: 40 });
    expect(Date.now() - t0).toBeLessThan(380);
    expect(out).toContain(LAST);
    expect(pathOf(rows)).toEqual(['deadline']);
  });

  it('a whole answer in time is pasted as before', async () => {
    const reply = `F: ${RAW.replace('Context', 'Context (cleaned)')}`;
    const { out, rows } = await cleanWith({ reply, finish: 'stop', raw: RAW, deadlineMs: 5000 });
    expect(out).toContain('Context (cleaned)');
    expect(pathOf(rows)).toEqual(['llm_haiku']);
  });
});

describe('"ran out of room" reaches the cleanup through the real client chain', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  afterEach(() => { globalThis.fetch = realFetch; if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey; });

  const answer = (choice) => async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'F: cut here' }, ...choice }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) });

  it('OpenRouter\'s "length", or the provider\'s own word for it, is "length"; anything else is not', () => {
    const { ranOutOfRoom } = require('../openrouterClient');
    expect(ranOutOfRoom({ finish_reason: 'length' })).toBe(true);
    expect(ranOutOfRoom({ finish_reason: 'stop', native_finish_reason: 'max_tokens' })).toBe(true);
    expect(ranOutOfRoom({ native_finish_reason: 'MAX_TOKENS' })).toBe(true);
    expect(ranOutOfRoom({ finish_reason: 'stop', native_finish_reason: 'end_turn' })).toBe(false);
    expect(ranOutOfRoom({ finish_reason: 'tool_calls' })).toBe(false);
    expect(ranOutOfRoom(null)).toBe(false);
  });

  it('backgroundCompletionWithMessages → gateway → OpenRouter: onFinish hears it', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    const { backgroundCompletionWithMessages } = require('../llmClient');
    for (const [choice, want] of [[{ finish_reason: 'length' }, 'length'], [{ finish_reason: 'stop', native_finish_reason: 'max_tokens' }, 'length'], [{ finish_reason: 'stop' }, 'stop']]) {
      globalThis.fetch = answer(choice);
      let heard;
      const text = await backgroundCompletionWithMessages(['sys'], [{ role: 'user', content: 'hi' }], { tier: 'dictation', maxTokens: 10, onFinish: (r) => { heard = r; } });
      expect(text).toBe('F: cut here');
      expect(heard).toBe(want);
    }
  });
});

describe('a long cleanup keeps the connection alive (slowJson)', () => {
  const fakeRes = () => {
    const out = { status: null, headers: {}, body: '', json: null, ended: false };
    return {
      out,
      status(s) { out.status = s; return this; },
      setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
      write(s) { out.body += s; },
      end(s) { out.body += s || ''; out.ended = true; },
      json(o) { out.json = o; out.ended = true; },
    };
  };

  it('ready before the first beat: a plain JSON answer, as before', async () => {
    const res = fakeRes();
    const { slowJson } = require('../slowJson');
    const s = slowJson(res, { firstMs: 50, everyMs: 20 });
    s.send({ text: 'hi' });
    await new Promise((r) => setTimeout(r, 80));
    expect(res.out.json).toEqual({ text: 'hi' });
    expect(res.out.body).toBe('');
    expect(s.started).toBe(false);
  });

  it('later: spaces while it waits, then the answer, which parses as plain JSON', async () => {
    const res = fakeRes();
    const { slowJson } = require('../slowJson');
    const s = slowJson(res, { firstMs: 10, everyMs: 10 });
    await new Promise((r) => setTimeout(r, 60));
    expect(s.started).toBe(true);
    expect(res.out.status).toBe(200);
    expect(res.out.headers['content-type']).toMatch(/application\/json/);
    expect(res.out.body).toMatch(/^ {2,}$/);
    s.send({ text: 'every word', rawText: 'every word' });
    s.send({ text: 'twice' });   // only the first send counts
    expect(JSON.parse(res.out.body)).toEqual({ text: 'every word', rawText: 'every word' });
    const n = res.out.body.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(res.out.body.length).toBe(n);   // no beat after the answer
  });
});

describe('the dictation route', () => {
  const AI = read('routes/ai.js');
  const at = AI.indexOf("router.post('/transcribe'");
  const route = AI.slice(at, AI.indexOf("router.post('/log-dictation'"));

  it('keeps the connection alive for the cleanup, and gives it the client\'s wait less what the request took', () => {
    expect(route).toContain("_slow = require('../slowJson').slowJson(res);");
    expect(route).toContain("deadlineMs: require('../dictationRoom').cleanupDeadlineMs({ waitMs: cleanupWaitMs, startedAt: t0 }),");
    expect(route).toContain('if (_slow) _slow.send({ text, rawText });');
  });

  it('a failure after the answer began sends the words as heard, never an error status it can no longer set', () => {
    expect(route).toContain('if (_slow && _slow.started) { _slow.send({ text: _heard, rawText: _heard }); return; }');
  });
});
