import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { OPENROUTER, ASSISTANT } = require_(path.resolve(SERVER, 'config.js'));
const OR_CLIENT = readFileSync(path.resolve(SERVER, 'openrouterClient.js'), 'utf8');

const LISTED_2026_12_03 = new Set([
  'anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-4.6', 'anthropic/claude-haiku-5.5', 'anthropic/claude-opus-5.5',
  'openai/gpt-6.1-terra', 'openai/gpt-6-luna', 'openai/gpt-4o', 'openai/gpt-oss-120b',
  'google/gemini-3.8-flash', 'google/gemini-2.5-flash-lite', 'google/gemini-3.1-pro-preview', 'perplexity/sonar',
]);

describe('the OpenRouter names the server sends by default are ones OpenRouter lists', () => {
  it('every model key and the web model', () => {
    for (const [key, id] of Object.entries(OPENROUTER.models)) expect(LISTED_2026_12_03.has(id), `${key}: ${id}`).toBe(true);
    expect(LISTED_2026_12_03.has(OPENROUTER.webModel), OPENROUTER.webModel).toBe(true);
  });

  it('the assistant vision model and the OpenRouter fallback', () => {
    expect(LISTED_2026_12_03.has(ASSISTANT.visionModel), ASSISTANT.visionModel).toBe(true);
    const fallback = OR_CLIENT.match(/const FALLBACK_MODEL = '([^']+)'/);
    expect(fallback).not.toBeNull();
    expect(LISTED_2026_12_03.has(fallback[1]), fallback[1]).toBe(true);
  });

  it('the daily brief headline model is a listed one', () => {
    expect(LISTED_2026_12_03.has(OPENROUTER.models['gemini-flash'])).toBe(true);
  });
});
