import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OPENROUTER } = require('../config');


const M = OPENROUTER.models;
const fresh = () => { delete require.cache[require.resolve('../llmModels')]; return require('../llmModels'); };
const saved = {};
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; delete saved[k]; }
  delete require.cache[require.resolve('../llmModels')];
});
const setEnv = (k, v) => { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; };

describe('tiers', () => {
  const { tierOf } = fresh();

  it('every routable model has a tier', () => {
    for (const key of ['gemini-flash-lite', 'gemini-flash', 'fast-reply', 'claude-haiku', 'gpt-mini', 'gemini']) expect(tierOf(M[key]), key).toBe('fast');
    for (const key of ['claude-sonnet', 'gemini-pro', 'gpt-4o', 'gpt']) expect(tierOf(M[key]), key).toBe('smart');
    const { TIER_OF_KEY } = fresh();
    for (const key of Object.keys(M)) expect(TIER_OF_KEY[key], key).toMatch(/^(fast|smart|top)$/);
    expect(tierOf(M['claude-opus'])).toBe('top');
    expect(tierOf(OPENROUTER.webModel)).toBe('fast');
  });

  it('an id the config does not know is placed by its name', () => {
    expect(tierOf('anthropic/claude-opus-9')).toBe('top');
    expect(tierOf('openai/gpt-5.5')).toBe('smart');
    expect(tierOf('openai/gpt-5.4-mini')).toBe('fast');
    expect(tierOf('openai/gpt-6.1-sol')).toBe('smart');
    expect(tierOf('openai/gpt-6-luna')).toBe('fast');
    expect(tierOf('google/gemini-3-pro')).toBe('smart');
    expect(tierOf('somebody/tiny-model')).toBe('fast');
  });
});

describe('directModel', () => {
  it('maps each tier to the company models: Haiku 5.5, Sonnet 5.5, Opus 5.5 on Anthropic', () => {
    const { directModel } = fresh();
    expect(directModel('anthropic', M['gemini-flash']).id).toBe('anthropic/claude-haiku-5.5');
    expect(directModel('anthropic', M['gemini-pro']).id).toBe('anthropic/claude-sonnet-5.5');
    expect(directModel('openai', M['gemini-flash']).id).toBe(M['gpt-mini']);
    expect(directModel('openai', M['claude-sonnet']).id).toBe(M['gpt']);
    expect(directModel('openai', M['claude-opus']).id).toBe(M['gpt']);
  });

  it('the three choices in Settings, on a person\'s own key', () => {
    const { directModel } = fresh();
    expect(directModel('anthropic', M['claude-opus'])).toEqual({ id: 'anthropic/claude-opus-5.5', native: 'claude-opus-5-5' });
    expect(directModel('openai', M['gpt'])).toEqual({ id: 'openai/gpt-6.1-terra', native: 'gpt-6.1-terra' });
    expect(directModel('openai', M['gemini']).id).toBe(M['gpt-mini']);
    expect(directModel('anthropic', M['gemini']).id).toBe('anthropic/claude-haiku-5.5');
  });

  it('a model that is already the provider\'s own runs as itself, or as its successor when the table names one', () => {
    const { directModel } = fresh();
    expect(directModel('anthropic', 'anthropic/claude-opus-5.5').id).toBe('anthropic/claude-opus-5.5');
    expect(directModel('anthropic', 'anthropic/claude-sonnet-5.5').id).toBe('anthropic/claude-sonnet-5.5');
    expect(directModel('anthropic', M['claude-sonnet'])).toEqual({ id: 'anthropic/claude-sonnet-5.5', native: 'claude-sonnet-5-5' });
    expect(directModel('anthropic', M['claude-haiku'])).toEqual({ id: 'anthropic/claude-haiku-5.5', native: 'claude-haiku-5-5' });
    expect(directModel('openai', M['gpt-4o']).id).toBe(M['gpt-4o']);
  });

  it('gpt-oss is not OpenAI\'s to serve: it maps like any other quick model', () => {
    const { directModel } = fresh();
    expect(directModel('openai', 'openai/gpt-oss-120b').id).toBe(M['gpt-mini']);
  });

  it('returns the provider\'s own id alongside: no prefix, and dashes for Anthropic\'s dots', () => {
    const { directModel, nativeId } = fresh();
    expect(nativeId('anthropic', 'anthropic/claude-opus-5.5')).toBe('claude-opus-5-5');
    expect(nativeId('openai', 'openai/gpt-4.1')).toBe('gpt-4.1');
    const d = directModel('anthropic', M['gemini-flash']);
    expect(d.native).toBe('claude-haiku-5-5');
  });

  it('each tier can be pointed elsewhere on its own, in either id form', () => {
    setEnv('ANTHROPIC_TOP_MODEL', 'claude-opus-next');
    setEnv('OPENAI_FAST_MODEL', 'openai/gpt-fast-next');
    const { directModel } = fresh();
    expect(directModel('anthropic', 'meta/opus-like')).toEqual({ id: 'anthropic/claude-opus-next', native: 'claude-opus-next' });
    expect(directModel('openai', M['gemini-flash'])).toEqual({ id: 'openai/gpt-fast-next', native: 'gpt-fast-next' });
  });

  it('refuses a provider it has no models for', () => {
    const { directModel } = fresh();
    expect(() => directModel('openrouter', M['gemini-flash'])).toThrow();
  });
});
