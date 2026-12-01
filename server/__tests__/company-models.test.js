import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const CM = require('../companyModels');
const { OPENROUTER } = require('../config');
const M = OPENROUTER.models;

// Which model answers each kind of request in a company's app, and which of
// its keys runs it (ADR 0037, addendum 2026-11-06, phase 2). The design: "one
// key per provider", "Automatic, or a model per task", "Models your keys
// can't reach are never used", and "never moves your requests to another
// account or model on its own".

const set = (...p) => new Set(p);

describe('the models an admin can choose', () => {
  it('six, named for people, never by a version in their id', () => {
    expect(CM.CHOICES.map((c) => c.id)).toEqual(['claude-opus', 'claude-sonnet', 'claude-haiku', 'gpt', 'gpt-mini', 'gemini']);
    for (const c of CM.CHOICES) expect(c.id).not.toMatch(/\d/);
  });

  it('labels read as the providers name them', () => {
    expect(CM.labelFor('anthropic/claude-opus-5.5')).toBe('Claude Opus 5.5');
    expect(CM.labelFor('anthropic/claude-sonnet-4-6')).toBe('Claude Sonnet 4.6');
    expect(CM.labelFor('anthropic/claude-haiku-5.5')).toBe('Claude Haiku 5.5');
    expect(CM.labelFor('openai/gpt-6.1-terra')).toBe('GPT-6.1 Terra');
    expect(CM.labelFor('openai/gpt-6-luna')).toBe('GPT-6 Luna');
    expect(CM.labelFor('google/gemini-3.8-flash')).toBe('Gemini 3.8 Flash');
  });

  it('every choice is a model the configuration knows', () => {
    const known = new Set(Object.values(M));
    for (const c of CM.CHOICES) expect(known.has(c.model), c.id).toBe(true);
  });
});

describe('which key runs a model (pickProvider, the one rule)', () => {
  it('a Claude model on an Anthropic key, a GPT model on an OpenAI key, as themselves', () => {
    expect(CM.pickProvider(M['claude-opus'], set('anthropic', 'openrouter'))).toBe('anthropic');
    expect(CM.pickProvider(M.gpt, set('openai', 'openrouter'))).toBe('openai');
  });

  it('anything else goes through OpenRouter when there is an OpenRouter key', () => {
    expect(CM.pickProvider(M.gemini, set('anthropic', 'openrouter'))).toBe('openrouter');
    expect(CM.pickProvider(M['claude-opus'], set('openai', 'openrouter'))).toBe('openrouter');
    expect(CM.pickProvider(M['fast-reply'], set('openai', 'openrouter'))).toBe('openrouter');   // gpt-oss is not OpenAI's API
  });

  it('with no OpenRouter key, the first direct key (the routing maps the model to its tier there)', () => {
    expect(CM.pickProvider(M.gemini, set('anthropic'))).toBe('anthropic');
    expect(CM.pickProvider(M.gemini, set('openai'))).toBe('openai');
    expect(CM.pickProvider(M.gemini, set('openai', 'anthropic'))).toBe('anthropic');
  });

  it('no key at all: none (the AI included with the license)', () => {
    expect(CM.pickProvider(M.gemini, set())).toBe(null);
  });
});

describe('what an admin may choose per task', () => {
  it('a choice is offered only where it runs as itself', () => {
    const only = (present) => CM.choicesFor(present).filter((c) => c.reachable).map((c) => c.id);
    expect(only(set('anthropic'))).toEqual(['claude-opus', 'claude-sonnet', 'claude-haiku']);
    expect(only(set('openai'))).toEqual(['gpt', 'gpt-mini']);
    expect(only(set('openrouter'))).toEqual(['claude-opus', 'claude-sonnet', 'claude-haiku', 'gpt', 'gpt-mini', 'gemini']);
    const gem = CM.choicesFor(set('anthropic')).find((c) => c.id === 'gemini');
    expect(gem).toMatchObject({ reachable: false, needs: 'an OpenRouter key', runsOn: null });
    expect(CM.choicesFor(set('anthropic', 'openrouter')).find((c) => c.id === 'claude-opus').runsOn).toBe('anthropic');
  });

  it('Automatic needs nothing; per task needs a key and a reachable model for every task', () => {
    expect(CM.cleanModels({ mode: 'auto', commands: 'gemini' }, set())).toEqual({ mode: 'auto', commands: null, quick: null, long: null, web: null });
    expect(() => CM.cleanModels({ mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' }, set()))
      .toThrow(expect.objectContaining({ status: 400, code: 'needs_key' }));
    const ok = CM.cleanModels({ mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' }, set('anthropic'));
    expect(ok).toEqual({ mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' });
    expect(() => CM.cleanModels({ mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' }, set('anthropic')))
      .toThrow(expect.objectContaining({ status: 400, code: 'unreachable', message: 'Gemini 3.8 Flash needs an OpenRouter key.' }));
    expect(() => CM.cleanModels({ mode: 'per_task', commands: 'llama', quick: 'x', long: 'x', web: 'x' }, set('openrouter')))
      .toThrow(expect.objectContaining({ code: 'bad_model' }));
    expect(() => CM.cleanModels({ mode: 'sometimes' }, set())).toThrow(expect.objectContaining({ code: 'bad_mode' }));
  });

  it('the request path reads a task\'s model only in per-task mode', () => {
    const models = { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' };
    expect(CM.modelForTask(models, 'quick')).toBe(M.quickdot);
    expect(CM.modelForTask(models, 'web')).toBe(M.gemini);
    expect(CM.modelForTask({ ...models, mode: 'auto' }, 'quick')).toBe(null);
    expect(CM.modelForTask(models, 'dictation')).toBe(null);           // not a task an admin sets
    expect(CM.modelForTask({ ...models, quick: 'retired-model' }, 'quick')).toBe(null);
  });

  it('a key a choice runs only on cannot be removed; one a choice can do without can', () => {
    const models = { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' };
    expect(CM.tasksOnProvider(models, 'openrouter', set('anthropic', 'openrouter'))).toEqual(['web']);
    expect(CM.tasksOnProvider(models, 'anthropic', set('anthropic', 'openrouter'))).toEqual([]);   // OpenRouter reaches Claude too
    // The last key: every task runs on it, so removing it waits for Automatic.
    const claude = { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' };
    expect(CM.tasksOnProvider(claude, 'anthropic', set('anthropic'))).toEqual(['commands', 'quick', 'long', 'web']);
    expect(CM.tasksOnProvider(claude, 'openai', set('anthropic', 'openai'))).toEqual([]);
    expect(CM.tasksOnProvider({ mode: 'auto' }, 'anthropic', set('anthropic'))).toEqual([]);
  });

  it('nothing an admin is told names the product', () => {
    for (const m of Object.values(CM.MESSAGES)) {
      const text = typeof m === 'function' ? m('Claude Opus 5.5', 'an Anthropic key') : m;
      expect(text).not.toMatch(/quick\s?mind/i);
    }
  });
});
