import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const { scrubSecrets, scrub, PLACEHOLDER, _luhnOk } = require_('../secretScrub.js');
const S = PLACEHOLDER;

describe('scrubSecrets: what it removes', () => {
  it('vendor keys and tokens, wherever they sit', () => {
    const cases = [
      'sk-proj-abcDEF1234567890abcdef1234',
      'sk-ant-api03-AbCdEf1234567890_xyzXYZ',
      'AKIAIOSFODNN7EXAMPLE',
      'ghp_' + 'a'.repeat(36),
      'github_pat_' + 'A1b2'.repeat(6),
      'xoxb-1234567890-abcdefghij',
      'sk_live_' + 'Z9'.repeat(10),
      'whsec_' + 'q'.repeat(20),
      'AIza' + 'B'.repeat(35),
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl',
    ];
    for (const key of cases) {
      const { text, removed } = scrubSecrets(`use ${key} for the deploy`);
      expect(text, key).toBe(`use ${S} for the deploy`);
      expect(removed).toBe(1);
    }
  });
  it('a private key block, whole', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----';
    expect(scrub(`key:\n${pem}\ndone`)).toBe(`key:\n${S}\ndone`);
  });
  it('card numbers that pass the checksum, grouped or not', () => {
    expect(scrub('card 4111 1111 1111 1111 exp 04/29')).toBe(`card ${S} exp 04/29`);
    expect(scrub('card 4111-1111-1111-1111')).toBe(`card ${S}`);
    expect(scrub('amex 378282246310005')).toBe(`amex ${S}`);
  });
  it('labelled values keep the label', () => {
    expect(scrub('wifi password: Tr0ub4dor&3')).toBe(`wifi password: ${S}`);
    expect(scrub('the password is hunter2!')).toBe(`the password is ${S}`);
    expect(scrub('API_KEY=abc123def456')).toBe(`API_KEY=${S}`);
    expect(scrub('client secret: "s3cr3t-v4lue"')).toBe(`client secret: ${S}`);
    expect(scrub('my PIN is 4821')).toBe(`my PIN is ${S}`);
  });
});

describe('scrubSecrets: what it leaves alone', () => {
  it('prose about passwords, keys and pins', () => {
    for (const t of [
      'my password is too weak',
      'the api key is ready, ping me',
      'Password reset link below',
      'Password:\nReset it from settings',
      'pin the message to the channel',
      'pk_live_publishable keys are fine to share',
    ]) expect(scrub(t), t).toBe(t);
  });
  it('ordinary numbers: phones, amounts, ids that fail the checksum, dates', () => {
    for (const t of [
      'call me at +1 555 123 4567',
      'invoice total 1234567.89',
      'order 4111111111111112',
      'your code is 482913',
      'on 2026-10-07 at 14:30',
      '4444 4444 4444 4444',
    ]) expect(scrub(t), t).toBe(t);
  });
  it('non-strings and empty input pass through', () => {
    expect(scrubSecrets('')).toEqual({ text: '', removed: 0 });
    expect(scrubSecrets(null)).toEqual({ text: null, removed: 0 });
  });
  it('is idempotent', () => {
    const once = scrub('password: abc123 and sk-' + 'x'.repeat(24));
    expect(scrub(once)).toBe(once);
  });
});

describe('Luhn', () => {
  it('accepts valid and rejects invalid numbers', () => {
    expect(_luhnOk('4111111111111111')).toBe(true);
    expect(_luhnOk('4111111111111112')).toBe(false);
  });
});
