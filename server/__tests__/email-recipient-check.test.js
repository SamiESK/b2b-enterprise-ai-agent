import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * "Send an email to support@tryquickmind" — the dictated address had no ".com",
 * the confirm card showed it, the user pressed Send, and Gmail answered
 * "Invalid To header". Now the address is checked before Gmail is called, the
 * error names the bad address, and the model is told to complete it from
 * context or ask, instead of proposing a send that cannot work.
 */
const require_ = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { executeAction, invalidRecipients, ACTION_CAPABILITIES } = require_(path.resolve(SERVER, 'integrations/actions.js'));

describe('invalidRecipients', () => {
  it('accepts complete addresses, named addresses and lists', () => {
    expect(invalidRecipients('support@tryquickmind.com')).toEqual([]);
    expect(invalidRecipients('Dana Ruiz <dana@acme.co.uk>')).toEqual([]);
    expect(invalidRecipients('a@b.com, Sam <sam@c.io>; d@e.org')).toEqual([]);
    expect(invalidRecipients('')).toEqual([]);
    expect(invalidRecipients(undefined)).toEqual([]);
  });

  it('flags an address with no ending, a spoken "at", and a bare name', () => {
    expect(invalidRecipients('support@tryquickmind')).toEqual(['support@tryquickmind']);
    expect(invalidRecipients('dana at acme dot com')).toEqual(['dana at acme dot com']);
    expect(invalidRecipients('a@b.com, Dana')).toEqual(['Dana']);
  });
});

describe('send_email refuses an incomplete address before calling Gmail', () => {
  it('names the address and says what is missing', async () => {
    const r = await executeAction('google', 'send_email', 'tok', { to: 'support@tryquickmind', subject: 'Hi', body: 'Hello' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/"support@tryquickmind" isn't a complete email address/);
    expect(r.error).toMatch(/\.com/);
  });

  it('checks Cc too', async () => {
    const r = await executeAction('google', 'send_email', 'tok', { to: 'a@b.com', cc: 'sam@', subject: 'Hi', body: 'Hello' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/"sam@" isn't a valid email address/);
  });
});

describe('the model is told to complete or ask, not propose a broken send', () => {
  it('send_email requires a complete address and says what to do when it is not', () => {
    const d = ACTION_CAPABILITIES.google.find((c) => c.type === 'send_email').description;
    expect(d).toMatch(/COMPLETE address/);
    expect(d).toMatch(/otherwise do not output ACTION_JSON, and ask for the full address/);
  });
});
