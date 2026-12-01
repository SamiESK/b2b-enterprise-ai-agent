import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../llmKeyRules');

// ADR 0022 — a user's own AI provider key. The pure rules: what a key may look
// like, what the API may show of it, and how a provider's answer maps to a code
// the clients can act on.

const OR = 'sk-or-v1-' + 'a'.repeat(40) + 'WXYZ';
const ANT = 'sk-ant-api03-' + 'b'.repeat(40);
const OAI = 'sk-proj-' + 'c'.repeat(40);

describe('key shape', () => {
  it('trims the pasted key and refuses empty ones', () => {
    expect(R.cleanKey('  ' + OR + '\n')).toBe(OR);
    expect(R.cleanKey('   ')).toBeNull();
    expect(R.cleanKey(undefined)).toBeNull();
    expect(R.keyProblem('openrouter', null)).toBe('key_missing');
  });

  it('accepts each provider\'s own key', () => {
    expect(R.keyProblem('openrouter', OR)).toBeNull();
    expect(R.keyProblem('anthropic', ANT)).toBeNull();
    expect(R.keyProblem('openai', OAI)).toBeNull();
  });

  it('catches a key pasted into the wrong provider by its well-known prefix', () => {
    expect(R.keyProblem('openai', OR)).toBe('key_wrong_provider');
    expect(R.keyProblem('anthropic', OR)).toBe('key_wrong_provider');
    expect(R.keyProblem('openrouter', ANT)).toBe('key_wrong_provider');
    expect(R.keyProblem('openai', ANT)).toBe('key_wrong_provider');
  });

  it('never refuses a key for having no known prefix (a provider may change its format)', () => {
    expect(R.keyProblem('openrouter', 'k'.repeat(48))).toBeNull();
    expect(R.keyProblem('anthropic', 'k'.repeat(48))).toBeNull();
  });

  it('refuses spaces, control characters, and implausible lengths', () => {
    expect(R.keyProblem('openai', 'sk-abc def' + 'x'.repeat(30))).toBe('key_malformed');
    expect(R.keyProblem('openai', 'sk-' + 'x'.repeat(30) + '\u0000')).toBe('key_malformed');
    expect(R.keyProblem('openai', 'sk-short')).toBe('key_malformed');
    expect(R.keyProblem('openai', 'sk-' + 'x'.repeat(600))).toBe('key_malformed');
  });
});

describe('what the API shows of a stored key', () => {
  it('only the last four characters', () => {
    expect(R.keyHint(OR)).toBe('…WXYZ');
  });

  it('publicKey carries no key and no ciphertext, whatever the row holds', () => {
    const row = {
      provider: 'openrouter', key_enc: 'iv:tag:secret', api_key: OR, key_hint: '…WXYZ',
      status: 'ok', active: true, training_ack_at: null, checked_at: 't1', updated_at: 't2',
    };
    const pub = R.publicKey(row);
    expect(pub).toEqual({
      provider: 'openrouter', label: 'OpenRouter', hint: '…WXYZ', status: 'ok', active: true,
      trainingAcknowledged: false, workspaceId: null, checkedAt: 't1', updatedAt: 't2',
    });
    expect(JSON.stringify(pub)).not.toMatch(/secret|sk-or-/);
  });
});

describe('providers', () => {
  it('OpenRouter, Anthropic and OpenAI, all usable since phase 2', () => {
    expect(R.PROVIDERS).toEqual(['openrouter', 'anthropic', 'openai']);
    expect([...R.USABLE]).toEqual(['openrouter', 'anthropic', 'openai']);
  });

  it('Anthropic and OpenAI need the training confirmation; OpenRouter sends a no-training flag per request instead', () => {
    expect(R.NEEDS_TRAINING_ACK.has('anthropic')).toBe(true);
    expect(R.NEEDS_TRAINING_ACK.has('openai')).toBe(true);
    expect(R.NEEDS_TRAINING_ACK.has('openrouter')).toBe(false);
  });
});

describe('a provider refusing a request made on the user\'s key', () => {
  it('maps to a code the clients can act on', () => {
    expect(R.classifyProviderStatus('openrouter', 401)).toBe('byok_invalid_key');
    expect(R.classifyProviderStatus('openrouter', 402)).toBe('byok_no_credit');
    expect(R.classifyProviderStatus('anthropic', 402)).toBe('byok_no_credit');
    expect(R.classifyProviderStatus('openrouter', 404)).toBe('byok_model_unavailable');
    expect(R.classifyProviderStatus('openrouter', 429)).toBe('byok_rate_limited');
  });

  it('OpenRouter 403 is its moderation flagging the input, not the key', () => {
    expect(R.classifyProviderStatus('openrouter', 403)).toBeNull();
    expect(R.classifyProviderStatus('anthropic', 403)).toBe('byok_invalid_key');
    expect(R.classifyProviderStatus('openai', 403)).toBe('byok_invalid_key');
  });

  it('OpenAI 429 is "no credit" when the body says quota, a rate limit otherwise', () => {
    expect(R.classifyProviderStatus('openai', 429, '{"error":{"code":"insufficient_quota"}}')).toBe('byok_no_credit');
    expect(R.classifyProviderStatus('openai', 429, '{"error":{"code":"rate_limit_exceeded"}}')).toBe('byok_rate_limited');
  });

  it('OpenAI asking to verify the organisation is a model the account cannot use yet; other 400s are not about the key', () => {
    expect(R.classifyProviderStatus('openai', 400, '{"error":{"message":"Your organization must be verified to stream this model."}}')).toBe('byok_model_unavailable');
    expect(R.classifyProviderStatus('openai', 400, '{"error":{"message":"Invalid value for messages[0].role"}}')).toBeNull();
    expect(R.classifyProviderStatus('anthropic', 400, 'organization verification')).toBeNull();
  });

  it('leaves failures that are not about the key to their usual handling', () => {
    for (const s of [400, 500, 502, 503, 529]) expect(R.classifyProviderStatus('openrouter', s)).toBeNull();
  });

  it('byokError names the provider in a sentence the clients can show as is', () => {
    const e = R.byokError('byok_no_credit', 'openrouter');
    expect(e).toMatchObject({ code: 'byok_no_credit', provider: 'openrouter', byok: true, status: 409 });
    expect(e.message).toMatch(/OpenRouter account is out of credit/);
    expect(R.byokError('byok_invalid_key', 'anthropic').message).toMatch(/Anthropic key was rejected/);
  });
});

describe('a key check\'s answer, for saving', () => {
  it('ok saves; a real key whose account cannot pay saves flagged; a rejected key does not', () => {
    expect(R.checkOutcome('openrouter', 200)).toBe('ok');
    expect(R.checkOutcome('anthropic', 402)).toBe('no_credit');
    expect(R.checkOutcome('openai', 429, 'insufficient_quota')).toBe('no_credit');
    expect(R.checkOutcome('openrouter', 401)).toBe('invalid');
    expect(R.checkOutcome('anthropic', 403)).toBe('invalid');
  });

  it('anything it cannot tell is "retry", which saves nothing', () => {
    for (const s of [429, 500, 503, 529, 408]) expect(R.checkOutcome('openrouter', s)).toBe('retry');
  });
});
