import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
const C = require_(path.resolve(__dirname, '..', 'citations.js'));

// ── Web citations, one shape ─────────────────────────────────────────────────
//
// Two providers with incompatible contracts (Perplexity numbers its citations
// and writes [N] markers; the OpenRouter web plugin gives character offsets and
// writes no markers), and one client that understood only the first.
//
// The bug that mattered most, though, was arithmetic: sources were filtered and
// the client resolved a marker with `list[n - 1]`. Filtering renumbers a list.

describe('numbers are assigned once and never renumbered', () => {
  it('A FILTERED SOURCE LEAVES A HOLE — it does not shift the ones after it', () => {
    // THE MISATTRIBUTION BUG. Three citations; the middle one is the user's own
    // LinkedIn echoed back out of our context. Filtering it must not turn the
    // model's [3] into the second surviving entry.
    const c = C.createCollector();
    c.addUrls([
      'https://coinmarketcap.com/currencies/bitcoin/',
      'https://www.linkedin.com/in/someone/',
      'https://kraken.com/prices/btc',
    ]);
    const out = c.resolve(null);
    expect(out.map((s) => s.n), 'the middle number is simply absent').toEqual([1, 3]);
    expect(out[1].domain).toBe('kraken.com');
    // The old code returned a 2-long array and the client read `list[3 - 1]` —
    // undefined at best, and the WRONG source whenever a 4th existed.
    expect(out.length).toBe(2);
  });

  it('a prompt-echoed URL is dropped without moving its neighbours', () => {
    const c = C.createCollector();
    c.addUrls(['https://a.com/x', 'https://b.com/y', 'https://c.com/z']);
    const promptUrls = new Set([C.normUrl('https://b.com/y')]);
    expect(c.resolve(promptUrls).map((s) => s.n)).toEqual([1, 3]);
  });

  it('a repeated URL keeps its FIRST number, so the marker still resolves', () => {
    const c = C.createCollector();
    c.addUrls(['https://a.com/x', 'https://b.com/y', 'https://a.com/x']);
    const out = c.resolve(null);
    expect(out.map((s) => s.n)).toEqual([1, 2]);
    expect(out.length, 'deduped by URL').toBe(2);
  });

  it('the cap truncates the tail without renumbering the head', () => {
    const c = C.createCollector();
    c.addUrls(Array.from({ length: 12 }, (_, i) => `https://s${i}.com/a`));
    const out = c.resolve(null);
    expect(out.length).toBe(C.MAX_SOURCES);
    expect(out[0].n).toBe(1);
    expect(out[out.length - 1].n).toBe(C.MAX_SOURCES);
  });
});

describe('both providers land in one shape', () => {
  it('url_citation annotations carry their character span', () => {
    const c = C.createCollector();
    c.addAnnotations([
      { type: 'url_citation', url_citation: { url: 'https://reuters.com/a', title: 'R', start_index: 10, end_index: 42 } },
    ]);
    const [s] = c.resolve(null);
    expect(s.span).toEqual({ start: 10, end: 42 });
    expect(s.n, 'still numbered, in case the model DID write markers').toBe(1);
  });

  it('an annotation with no usable offsets is placed by marker instead', () => {
    // A span is only a span if it is two finite numbers in the right order —
    // otherwise the chip would be dropped at character NaN.
    const c = C.createCollector();
    c.addAnnotations([
      { type: 'url_citation', url_citation: { url: 'https://a.com/1' } },
      { type: 'url_citation', url_citation: { url: 'https://b.com/2', start_index: 9, end_index: 9 } },
      { type: 'url_citation', url_citation: { url: 'https://c.com/3', start_index: 'x', end_index: 4 } },
    ]);
    expect(c.resolve(null).map((s) => s.span)).toEqual([null, null, null]);
  });

  it('a later mention with a span upgrades an earlier one without it', () => {
    const c = C.createCollector();
    c.addUrls(['https://a.com/x']);
    c.addAnnotations([{ url_citation: { url: 'https://a.com/x', start_index: 3, end_index: 8 } }]);
    const [s] = c.resolve(null);
    expect(s.n, 'the number is still the first one seen').toBe(1);
    expect(s.span, '…but it gains the placement it lacked').toEqual({ start: 3, end: 8 });
  });

  it('Perplexity object citations work as well as bare strings', () => {
    const c = C.createCollector();
    c.addUrls([{ url: 'https://a.com/x', title: 'Title A' }, { link: 'https://b.com/y' }]);
    const out = c.resolve(null);
    expect(out[0].title).toBe('Title A');
    expect(out[1].domain).toBe('b.com');
  });
});

describe('the label is what a reader recognises', () => {
  it('drops the TLD — every source is a website, the suffix says nothing', () => {
    expect(C.labelOf('https://coinmarketcap.com/currencies/bitcoin/')).toBe('coinmarketcap');
    expect(C.labelOf('https://www.coindesk.com/')).toBe('coindesk');
  });

  it('drops a public-suffix second level too', () => {
    expect(C.labelOf('https://news.bbc.co.uk/story')).toBe('bbc');
    expect(C.labelOf('https://www.abc.net.au/news')).toBe('abc');
  });

  it('takes the recognisable label out of a subdomain', () => {
    expect(C.labelOf('https://en.wikipedia.org/wiki/Bitcoin')).toBe('wikipedia');
  });

  it('leaves a bare IP and a single label alone rather than mangling them', () => {
    expect(C.labelOf('http://127.0.0.1/x')).toBe('127.0.0.1');
    expect(C.labelOf('http://localhost/x')).toBe('localhost');
  });

  it('the full domain is kept alongside it, for the tooltip', () => {
    const c = C.createCollector();
    c.addUrls(['https://www.coindesk.com/markets']);
    const [s] = c.resolve(null);
    expect(s.domain).toBe('coindesk.com');
    expect(s.label).toBe('coindesk');
  });
});

describe('what is never a source', () => {
  it('personal profile pages are context leaks, not citations', () => {
    expect(C.isProfileUrl('https://www.linkedin.com/in/someone/')).toBe(true);
    expect(C.isProfileUrl('https://x.com/someone')).toBe(true);
    expect(C.isProfileUrl('https://instagram.com/someone')).toBe(true);
  });

  it('…but the same sites’ real content pages are', () => {
    expect(C.isProfileUrl('https://www.linkedin.com/pulse/an-article')).toBe(false);
    expect(C.isProfileUrl('https://x.com/i/status/123')).toBe(false);
    expect(C.isProfileUrl('https://instagram.com/p/abc')).toBe(false);
  });

  it('junk in is nothing out, not a crash', () => {
    const c = C.createCollector();
    c.addUrls([null, '', 42, {}, 'not a url at all']);
    c.addAnnotations([null, {}, { url_citation: {} }]);
    expect(() => c.resolve(null)).not.toThrow();
    expect(c.resolve(null).every((s) => s.url && s.domain)).toBe(true);
  });
});
