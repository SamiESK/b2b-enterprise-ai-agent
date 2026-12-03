import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const T = require_(path.resolve(SERVER, 'modelTable.js'));
const { OPENROUTER, ASSISTANT, PRICING } = require_(path.resolve(SERVER, 'config.js'));
const { nativeId, TIER_OF_KEY } = require_(path.resolve(SERVER, 'llmModels.js'));
const { modelDisplayName } = require_(path.resolve(SERVER, 'aiServices.js'));
const R = require_(path.resolve(SERVER, 'answerRoom.js'));
const OR_CLIENT = readFileSync(path.resolve(SERVER, 'openrouterClient.js'), 'utf8');
const SNAPSHOT = JSON.parse(readFileSync(path.resolve(HERE, 'fixtures/openrouter-models-2026-12-03.json'), 'utf8'));
const LISTED = new Set(SNAPSHOT.ids);

const CLAUDE_API_IDS = new Set([
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8',
  'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
  'claude-haiku-5-5', 'claude-haiku-4-5',
]);

describe('the model table', () => {
  it('is checked against a dated snapshot of OpenRouter\'s list', () => {
    expect(SNAPSHOT.read).toBe('2026-12-03');
    expect(SNAPSHOT.ids.length).toBeGreaterThan(100);
  });

  it('every model in it is one OpenRouter lists', () => {
    for (const m of T.MODELS) expect(LISTED.has(m.id), m.id).toBe(true);
  });

  it('every Claude model has a current Claude API ID, and no other model has one', () => {
    for (const m of T.MODELS.filter((x) => x.id.startsWith('anthropic/'))) {
      expect(CLAUDE_API_IDS.has(m.anthropic), `${m.id} -> ${m.anthropic}`).toBe(true);
    }
    for (const m of T.MODELS.filter((x) => !x.id.startsWith('anthropic/'))) expect(m.anthropic, m.id).toBeUndefined();
  });

  it('every routing key, the web model and the named defaults point at a model in the table', () => {
    for (const k of T.KEYS) expect(T.find(k.model), `${k.key}: ${k.model}`).not.toBeNull();
    expect(T.find(T.WEB.model)).not.toBeNull();
    for (const [name, id] of Object.entries(T.DEFAULTS)) expect(T.find(id), `${name}: ${id}`).not.toBeNull();
  });

  it('every price row names a routing key, and every routing key has a price', () => {
    const keys = new Set(T.KEYS.map((k) => k.key));
    for (const p of T.PRICES) if (p.key !== '@web') expect(keys.has(p.key), p.key).toBe(true);
    for (const k of keys) expect(T.PRICES.some((p) => p.key === k), k).toBe(true);
  });

  it('every row has a label, an output room and a window', () => {
    for (const m of T.MODELS) {
      expect(m.label, m.id).toMatch(/\S/);
      expect(m.room, m.id).toBeGreaterThan(8192);
      expect(m.window, m.id).toBeGreaterThanOrEqual(m.room);
    }
  });
});

describe('every model lookup reads it', () => {
  it('the routed models, the web model, the vision model and the OpenRouter fallback', () => {
    for (const k of T.KEYS) expect(OPENROUTER.models[k.key], k.key).toBe(process.env[k.env] || k.model);
    expect(OPENROUTER.webModel).toBe(process.env[T.WEB.env] || T.WEB.model);
    expect(ASSISTANT.visionModel).toBe(process.env.ASSISTANT_VISION_MODEL || T.DEFAULTS.assistantVision);
    expect(OR_CLIENT).toMatch(/const FALLBACK_MODEL = require\('\.\/modelTable'\)\.DEFAULTS\.openrouterFallback;/);
  });

  it('the tiers', () => {
    for (const k of T.KEYS) expect(TIER_OF_KEY[k.key], k.key).toBe(k.tier);
  });

  it('the ID sent straight to Anthropic', () => {
    for (const m of T.MODELS.filter((x) => x.anthropic)) {
      expect(nativeId('anthropic', m.id), m.id).toBe(m.anthropic);
      expect(nativeId('anthropic', m.anthropic), m.anthropic).toBe(m.anthropic);
    }
  });

  it('the display names', () => {
    for (const m of T.MODELS) expect(modelDisplayName(m.id), m.id).toBe(m.label);
    expect(modelDisplayName('mistralai/some-model')).toBe('some-model');
  });

  it('the output room and the window', () => {
    const brake = process.env.ANSWER_MAX_TOKENS;
    delete process.env.ANSWER_MAX_TOKENS;
    try {
      for (const m of T.MODELS) {
        expect(R.roomFor(m.id), m.id).toBe(m.room);
        expect(R.windowFor(m.id), m.id).toBe(m.window);
        if (m.anthropic) expect(R.roomFor(m.anthropic), m.anthropic).toBe(m.room);
      }
    } finally {
      if (brake !== undefined) process.env.ANSWER_MAX_TOKENS = brake;
    }
  });

  it('the prices', () => {
    for (const p of T.PRICES) {
      const id = p.key === '@web' ? OPENROUTER.webModel : OPENROUTER.models[p.key];
      expect(PRICING.tokensPerMillionUsd[id], p.key).toBeDefined();
    }
  });
});

describe('the models a company runs on its own key', () => {
  const CM = require_(path.resolve(SERVER, 'companyModels.js'));
  const { directModel } = require_(path.resolve(SERVER, 'llmModels.js'));

  it('the admin chooses among Opus 5.5, Sonnet 5.5 and Haiku 5.5 for Claude, and not Fable', () => {
    const claude = CM.CHOICES.filter((c) => c.family === 'anthropic');
    expect(claude.map((c) => [c.id, c.model])).toEqual([
      ['claude-opus', 'anthropic/claude-opus-5.5'],
      ['claude-sonnet', 'anthropic/claude-sonnet-5.5'],
      ['claude-haiku', 'anthropic/claude-haiku-5.5'],
    ]);
    expect(CM.CHOICES.some((c) => /fable|mythos/.test(c.model))).toBe(false);
  });

  it('a choice saved before this change is stored by its name, so it now runs on the current model', () => {
    const saved = { mode: 'per_task', commands: 'claude-sonnet', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' };
    expect(CM.modelForTask(saved, 'commands')).toBe('anthropic/claude-sonnet-5.5');
    expect(CM.modelForTask(saved, 'quick')).toBe('anthropic/claude-haiku-5.5');
    expect(CM.modelForTask(saved, 'long')).toBe('anthropic/claude-opus-5.5');
    expect(CM.cleanModels(saved, new Set(['anthropic']))).toEqual(saved);
  });

  it('on an Anthropic key, background work and the older Claude models run on their successors', () => {
    expect(directModel('anthropic', OPENROUTER.models['claude-haiku']).native).toBe('claude-haiku-5-5');
    expect(directModel('anthropic', OPENROUTER.models['claude-sonnet']).native).toBe('claude-sonnet-5-5');
    expect(directModel('anthropic', OPENROUTER.models.dictation).native).toBe('claude-haiku-5-5');
    expect(directModel('anthropic', OPENROUTER.models['gemini-flash']).native).toBe('claude-haiku-5-5');
    expect(directModel('anthropic', OPENROUTER.models['gemini-pro']).native).toBe('claude-sonnet-5-5');
    expect(directModel('anthropic', OPENROUTER.models['claude-opus']).native).toBe('claude-opus-5-5');
  });

  it('every successor is a row of its own, with no successor of its own', () => {
    for (const m of T.MODELS.filter((x) => x.successor)) {
      const next = T.find(m.successor);
      expect(next, m.id).not.toBeNull();
      expect(next.successor, m.successor).toBeUndefined();
    }
  });

  it('each company model is priced at its own rate, not the default', () => {
    for (const id of [T.DEFAULTS.companyFast, T.DEFAULTS.companySmart, T.DEFAULTS.companyTop]) {
      expect(PRICING.tokensPerMillionUsd[id], id).toBeDefined();
    }
    expect(PRICING.tokensPerMillionUsd['anthropic/claude-sonnet-5.5']).toEqual({ input: 2, output: 10 });
  });
});
