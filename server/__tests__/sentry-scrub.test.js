import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { scrubSentryEvent } = require('../sentryScrub');


describe('scrubSentryEvent', () => {
  it('drops the body and cookies, blanks credential headers, keeps the rest', () => {
    const event = {
      message: 'boom',
      exception: { values: [{ type: 'Error', value: 'boom' }] },
      request: {
        method: 'PUT',
        url: 'https://api.tryquickmind.com/api/ai-keys/openrouter',
        data: { apiKey: 'sk-or-v1-' + 'x'.repeat(40) },
        cookies: { session: 'abc' },
        headers: {
          Authorization: 'Bearer eyJhbGciOi',
          cookie: 'session=abc',
          'x-api-key': 'k',
          'X-Admin-Token': 't',
          'Proxy-Authorization': 'Basic q',
          'content-type': 'application/json',
          'user-agent': 'QuickMind/1.0',
        },
      },
    };
    const out = scrubSentryEvent(event);
    expect(out).toBe(event);
    expect(out.request.data).toBeUndefined();
    expect(out.request.cookies).toBeUndefined();
    expect(out.request.headers).toEqual({
      Authorization: '[removed]',
      cookie: '[removed]',
      'x-api-key': '[removed]',
      'X-Admin-Token': '[removed]',
      'Proxy-Authorization': '[removed]',
      'content-type': 'application/json',
      'user-agent': 'QuickMind/1.0',
    });
    expect(out.request.method).toBe('PUT');
    expect(out.request.url).toContain('/api/ai-keys/openrouter');
    expect(JSON.stringify(out)).not.toMatch(/sk-or-|Bearer|session=abc/);
  });

  it('leaves events without a request alone', () => {
    const event = { message: 'no request' };
    expect(scrubSentryEvent(event)).toEqual({ message: 'no request' });
    expect(scrubSentryEvent(null)).toBeNull();
  });
});
