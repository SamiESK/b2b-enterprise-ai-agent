import { describe, it, expect } from 'vitest';

// Regression: Gmail body extraction only handled text/plain, so HTML-only emails
// (marketing/newsletters/most transactional mail) decoded to an EMPTY body — the
// user saw just the headers ("didn't get all the text I had to scroll for").
const { extractBodyText } = await import('../integrations/dataFetchers.js');

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');

describe('extractBodyText — Gmail message body decoding', () => {
  it('decodes a plain-text body', () => {
    const p = { mimeType: 'text/plain', body: { data: b64('Hello world') } };
    expect(extractBodyText(p, 8000)).toBe('Hello world');
  });

  it('decodes an HTML-ONLY body by stripping tags (the marketing-email bug)', () => {
    const html = '<html><head><style>.x{color:red}</style></head><body>' +
      '<h1>ACTION REQUIRED</h1><p>Back up your data by August 23, 2026.</p>' +
      '<p>Manus will soon return to operating as an independent company.</p></body></html>';
    const t = extractBodyText({ mimeType: 'text/html', body: { data: b64(html) } }, 8000);
    expect(t).toContain('ACTION REQUIRED');
    expect(t).toContain('Back up your data by August 23, 2026.');
    expect(t).toContain('independent company');
    expect(t).not.toMatch(/<[^>]+>/);       // no HTML tags survive
    expect(t).not.toContain('color:red');   // <style> block dropped
  });

  it('prefers text/plain, else text/html, in multipart/alternative', () => {
    const alt = { parts: [
      { mimeType: 'text/html',  body: { data: b64('<p>HTML body</p>') } },
      { mimeType: 'text/plain', body: { data: b64('Plain body') } },
    ]};
    expect(extractBodyText(alt, 8000)).toBe('Plain body');

    const htmlOnly = { parts: [{ mimeType: 'text/html', body: { data: b64('<p>Only HTML here</p>') } }] };
    expect(extractBodyText(htmlOnly, 8000)).toContain('Only HTML here');
  });

  it('decodes common HTML entities', () => {
    const t = extractBodyText({ mimeType: 'text/html', body: { data: b64('<p>Ben &amp; Jerry&#39;s &lt;3</p>') } }, 8000);
    expect(t).toContain('Ben & Jerry');
    expect(t).toContain('<3');
  });

  it('returns empty for a bodyless/attachment-only part rather than throwing', () => {
    expect(extractBodyText({ mimeType: 'image/png', body: {} }, 8000)).toBe('');
    expect(extractBodyText(null, 8000)).toBe('');
  });
});
