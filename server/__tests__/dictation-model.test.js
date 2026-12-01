import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const C = require('../config');
const M = C.OPENROUTER.models;

// Dictation cleanup's own model (2026-11-03): "I just need a model that does
// dictation cleanups, in a fast and token efficient standpoint." Claude Haiku
// 5.5 is Anthropic's fastest and costs a tenth of Haiku 4.5; it thinks before
// answering unless told not to, which for cleanup is only delay.

describe('the cleanup model', () => {
  it('is Claude Haiku 5.5, a setting of its own; the other Haiku work stays on Haiku 4.5', () => {
    expect(M.dictation).toBe('anthropic/claude-haiku-5.5');
    expect(M['claude-haiku']).toBe('anthropic/claude-haiku-4-5');
  });

  it('never draws premium credits, and is priced as itself', () => {
    expect(C.isPremiumModel(M.dictation)).toBe(false);
    expect(C.PRICING.tokensPerMillionUsd[M.dictation]).toEqual({ input: 0.1, output: 0.5 });
  });

  it('has room for a long dictation in its tokenizer (512 cut ~380 words short even on Haiku 4.5)', () => {
    expect(C.TOKENS.dictationCleanup).toBeGreaterThanOrEqual(2048);
  });

  it('falls back to Haiku 4.5 when Anthropic is overloaded, not to a model that rewords', () => {
    const L = require('../llmClient');
    expect(L._modelsFor('dictation')).toEqual({ primary: M.dictation, fallback: M['claude-haiku'] });
    // The rest of the quality tier is untouched.
    expect(L._modelsFor('quality')).toEqual({ primary: M['claude-haiku'], fallback: M['gemini-flash'] });
  });
});

describe('thinking off, for Haiku 5 only', () => {
  const { _reasoningFor } = require('../openrouterClient')._internal;

  it('Haiku 5.x is sent reasoning.enabled=false (Anthropic\'s thinking disabled)', () => {
    expect(_reasoningFor('anthropic/claude-haiku-5.5')).toEqual({ reasoning: { enabled: false } });
  });

  it('never to a model that refuses it with a 400 (Opus 5.5, Sonnet 5.5) or that thinks only when asked', () => {
    for (const m of ['anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-4-5', 'anthropic/claude-sonnet-4-6', 'openai/gpt-6.1-terra', 'google/gemini-3.8-flash']) {
      expect(_reasoningFor(m), m).toEqual({});
    }
  });

  it('leaves Gemini 2.5\'s thinking cap as it was', () => {
    expect(_reasoningFor('google/gemini-2.5-flash').reasoning.max_tokens).toBeGreaterThan(0);
  });
});

describe('cleanDictation runs on it', () => {
  // The real cleanDictation, its model and database stood in for.
  async function cleanWith(reply, raw) {
    const paths = ['../llmClient', '../db', '../aiServices'].map((p) => require.resolve(p));
    const saved = paths.map((p) => require.cache[p]);
    const asked = [];
    const rows = [];
    const stub = (p, exports) => { require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
    stub(paths[0], new Proxy({}, { get: (_, k) => (k === 'backgroundCompletionWithMessages'
      ? async (_sys, _msgs, opts) => { asked.push(opts); return reply; }
      : async () => '') }));
    stub(paths[1], { pool: { query: async (sql, params) => { if (/dictation_pairs/.test(sql)) rows.push(params); return { rows: [] }; } } });
    delete require.cache[paths[2]];
    try {
      const AI = require('../aiServices');
      const out = await AI.cleanDictation(raw, 'Slack', [], { fieldContext: '', confidence: 0.99 });
      await new Promise((r) => setTimeout(r, 0));
      return { out, asked, rows };
    } finally {
      paths.forEach((p, i) => { if (saved[i]) require.cache[p] = saved[i]; else delete require.cache[p]; });
    }
  }

  it('asks for the dictation tier with the larger cap, and records the model that ran it', async () => {
    // A spoken self-correction always reaches the model.
    const { out, asked, rows } = await cleanWith('C: Let\'s meet at four.', 'lets meet at three, no wait, four');
    expect(out).toMatch(/four/);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ tier: 'dictation', label: 'dictation-cleanup', maxTokens: C.TOKENS.dictationCleanup, priority: 'interactive' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toContain(M.dictation);
  });

  it('the route meters a cleanup at the cleanup model\'s price', () => {
    const src = read('routes/ai.js');
    const at = src.indexOf("endpoint: 'dictation-cleanup',");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 120)).toContain("model: OPENROUTER.models['dictation'],");
  });
});
