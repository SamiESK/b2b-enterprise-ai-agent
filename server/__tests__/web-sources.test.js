import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const W = require('../webSources');
const { createCollector } = require('../citations');

const BASE = Object.freeze({ type: 'web_search_20260209', name: 'web_search', max_uses: 3 });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

describe('web search settings: validation', () => {
  it('takes plain site names, lowercases them and drops repeats', () => {
    const s = W.cleanSettings({ blocked: [' Example.COM ', 'example.com', 'news.example.org'], preferred: ['xn--mgbh0fb.xn--kgbechtv'] }, null);
    expect(s).toEqual({ blocked: ['example.com', 'news.example.org'], preferred: ['xn--mgbh0fb.xn--kgbechtv'], location: null });
  });

  it('refuses anything that is not a plain site name', () => {
    for (const bad of ['https://example.com', 'example.com/news', 'example.com:443', '*.example.com', 'localhost', '10.0.0.1', 'exa mple.com', '-example.com', '', 42, null]) {
      expect(code(() => W.cleanSettings({ blocked: [bad] }, null)), String(bad)).toBe('bad_domain');
    }
    expect(code(() => W.cleanSettings({ blocked: 'example.com' }, null))).toBe('bad_list');
  });

  it('caps the list sizes', () => {
    const many = (n) => Array.from({ length: n }, (_, i) => `site${i}.com`);
    expect(W.cleanSettings({ blocked: many(W.LIMITS.blocked) }, null).blocked).toHaveLength(100);
    expect(code(() => W.cleanSettings({ blocked: many(W.LIMITS.blocked + 1) }, null))).toBe('too_many');
    expect(W.cleanSettings({ preferred: many(W.LIMITS.preferred) }, null).preferred).toHaveLength(20);
    expect(code(() => W.cleanSettings({ preferred: many(W.LIMITS.preferred + 1) }, null))).toBe('too_many');
  });

  it('refuses a site in both lists, unknown fields and an empty change', () => {
    expect(code(() => W.cleanSettings({ blocked: ['a-site.com'], preferred: ['A-site.com'] }, null))).toBe('in_both');
    expect(code(() => W.cleanSettings({ preferred: ['a-site.com'] }, { blocked: ['a-site.com'] }))).toBe('in_both');
    expect(code(() => W.cleanSettings({ allowed: ['a-site.com'] }, null))).toBe('bad_field');
    expect(code(() => W.cleanSettings({}, null))).toBe('nothing_to_change');
    expect(code(() => W.cleanSettings(null, null))).toBe('nothing_to_change');
  });

  it('keeps the fields it was not sent', () => {
    const now = { blocked: ['a-site.com'], preferred: ['b-site.com'], location: { country: 'FR', city: null } };
    expect(W.cleanSettings({ preferred: [] }, now)).toEqual({ blocked: ['a-site.com'], preferred: [], location: { country: 'FR', city: null } });
  });

  it('takes a real two-letter country and an optional city, and clears with null', () => {
    expect(W.cleanSettings({ location: { country: 'sa', city: '  Al   Khobar ' } }, null).location).toEqual({ country: 'SA', city: 'Al Khobar' });
    expect(W.cleanSettings({ location: { country: 'FR' } }, null).location).toEqual({ country: 'FR', city: null });
    expect(W.cleanSettings({ location: { country: 'FR', city: 'Saint-Étienne' } }, null).location.city).toBe('Saint-Étienne');
    expect(W.cleanSettings({ location: null }, { location: { country: 'FR' } }).location).toBeNull();
    expect(code(() => W.cleanSettings({ location: { country: 'ZZ' } }, null))).toBe('bad_country');
    expect(code(() => W.cleanSettings({ location: { country: 'FRA' } }, null))).toBe('bad_country');
    expect(code(() => W.cleanSettings({ location: 'FR' }, null))).toBe('bad_location');
    expect(code(() => W.cleanSettings({ location: { country: 'FR', city: 'Paris<script>' } }, null))).toBe('bad_city');
    expect(code(() => W.cleanSettings({ location: { country: 'FR', city: 'x'.repeat(81) } }, null))).toBe('bad_city');
  });
});

describe('the search tool sent to the provider', () => {
  it('is the same object as today with no settings', () => {
    for (const s of [null, undefined, {}, W.empty(), { blocked: [], preferred: [], location: null }]) {
      expect(W.searchTool(BASE, s)).toBe(BASE);
    }
  });

  it('preferred sites alone change nothing in the tool', () => {
    expect(W.searchTool(BASE, { preferred: ['a-site.com'] })).toBe(BASE);
  });

  it('carries the blocked list and the location, and never an allow list', () => {
    const t = W.searchTool(BASE, { blocked: ['a-site.com', 'b-site.org'], preferred: ['c-site.com'], location: { country: 'SA', city: 'Riyadh' } });
    expect(t).toEqual({ ...BASE, blocked_domains: ['a-site.com', 'b-site.org'], user_location: { type: 'approximate', country: 'SA', city: 'Riyadh' } });
    expect(t).not.toHaveProperty('allowed_domains');
    expect(W.searchTool(BASE, { location: { country: 'FR', city: null } })).toEqual({ ...BASE, user_location: { type: 'approximate', country: 'FR' } });
    expect(BASE).not.toHaveProperty('blocked_domains');
  });
});

describe('the per-question note', () => {
  it('is empty with no settings', () => {
    expect(W.searchNote(null)).toBe('');
    expect(W.searchNote(W.empty())).toBe('');
  });

  it('names the preferred and blocked sites and the place', () => {
    const n = W.searchNote({ blocked: ['b-site.org'], preferred: ['a-site.com'], location: { country: 'SA', city: 'Riyadh' } });
    expect(n).toMatch(/Preferred sites: a-site\.com\. Search these first/);
    expect(n).toMatch(/still use other good sources/);
    expect(n).toMatch(/Blocked sites: b-site\.org\. Do not use or cite them/);
    expect(n).toMatch(/Riyadh, SA/);
  });

  it('the source rule is a short, fixed part of the web search instructions', () => {
    const AE = require('../actionEngine');
    expect(AE.WEB_SEARCH_INSTRUCTION.endsWith(W.SOURCE_RULE)).toBe(true);
    expect(W.SOURCE_RULE).toMatch(/original publisher/);
    expect(W.SOURCE_RULE).toMatch(/more than one outlet/);
    expect(W.SOURCE_RULE.length).toBeLessThan(400);
    expect(AE.webInstruction({ web: true })).toBe(AE.webInstruction({ web: true }));
  });
});

describe('ordering and de-duplicating the sources shown', () => {
  const src = (n, url, title) => ({ n, url, title });

  it('keeps the order and adds only the publisher when nothing needs moving', () => {
    const list = [src(1, 'https://www.alpha-news.com/a', 'Alpha story about rates'), src(2, 'https://beta.org/b', 'Beta story about rates')];
    const r = W.orderSources(list, null);
    expect(r.sources.map((s) => s.n)).toEqual([1, 2]);
    expect(r.sources.map((s) => s.publisher)).toEqual(['alpha-news.com', 'beta.org']);
    expect(r).toMatchObject({ blocked: 0, merged: 0 });
  });

  it('shows the same story from the same publisher once, the first one kept', () => {
    const list = [
      src(1, 'https://www.alpha-news.com/2026/12/rates-rise', 'Central bank raises rates again - Alpha News'),
      src(2, 'https://amp.alpha-news.com/2026/12/rates-rise.amp', 'Central bank raises rates again | Alpha News'),
      src(3, 'https://beta.org/rates', 'Central bank raises rates again'),
    ];
    const r = W.orderSources(list, null);
    expect(r.sources.map((s) => s.n)).toEqual([1, 3]);
    expect(r.merged).toBe(1);
  });

  it('does not merge short or missing titles', () => {
    const list = [src(1, 'https://alpha.com/a', 'Live'), src(2, 'https://alpha.com/b', 'Live'), src(3, 'https://alpha.com/c', 'https://alpha.com/c')];
    expect(W.orderSources(list, null).sources).toHaveLength(3);
  });

  it('puts preferred sites first and aggregators last, and one link per site before repeats', () => {
    const list = [
      src(1, 'https://news.google.com/articles/x', 'Story one on an aggregator'),
      src(2, 'https://alpha.com/one', 'Alpha first story here'),
      src(3, 'https://alpha.com/two', 'Alpha second story here'),
      src(4, 'https://beta.org/one', 'Beta first story here'),
      src(5, 'https://www.msn.com/en-us/news/x', 'A re-post on msn'),
      src(6, 'https://docs.gamma.net/one', 'Gamma first story here'),
    ];
    const r = W.orderSources(list, { preferred: ['gamma.net'] });
    expect(r.sources.map((s) => s.n)).toEqual([6, 2, 4, 3, 1, 5]);
    expect(r.sources[0].preferred).toBe(true);
    expect(r.sources.filter((s) => s.aggregator).map((s) => s.n)).toEqual([1, 5]);
    expect(r.sources.every((s) => typeof s.n === 'number' && s.title && s.url)).toBe(true);
  });

  it('leaves out links from blocked sites and their subdomains, and counts them', () => {
    const list = [src(1, 'https://a-site.com/x', 'A site story about rates'), src(2, 'https://news.a-site.com/y', 'Another a-site story'), src(3, 'https://beta.org/z', 'Beta story about rates')];
    const r = W.orderSources(list, { blocked: ['a-site.com'] });
    expect(r.sources.map((s) => s.n)).toEqual([3]);
    expect(r.blocked).toBe(2);
  });

  it('the aggregator list is short and holds plain site names', () => {
    expect(W.AGGREGATOR_DOMAINS.length).toBeLessThanOrEqual(12);
    for (const d of W.AGGREGATOR_DOMAINS) expect(W.cleanDomain(d)).toBe(d);
  });

  it('ignores junk entries', () => {
    expect(W.orderSources([null, 'x', { title: 'no url' }], null).sources).toEqual([]);
    expect(W.orderSources(undefined, null).sources).toEqual([]);
  });
});

describe('the citation collector merges the same story from the same publisher', () => {
  it('a citation of the repeat gets the number of the first', () => {
    const c = createCollector();
    expect(c.cite([{ url: 'https://www.alpha-news.com/rates', title: 'Central bank raises rates again - Alpha News' }])).toEqual([1]);
    expect(c.cite([{ url: 'https://amp.alpha-news.com/rates.amp', title: 'Central bank raises rates again | Alpha News' }])).toEqual([1]);
    expect(c.cite([{ url: 'https://beta.org/rates', title: 'Central bank raises rates again' }])).toEqual([2]);
    expect(c.resolve().map((s) => s.url)).toEqual(['https://www.alpha-news.com/rates', 'https://beta.org/rates']);
  });

  it('different stories from one publisher stay apart', () => {
    const c = createCollector();
    c.addUrls([{ url: 'https://alpha.com/a', title: 'Rates rise in December' }, { url: 'https://alpha.com/b', title: 'Oil prices fall in December' }]);
    expect(c.resolve()).toHaveLength(2);
  });
});

describe('the per-question note in the request', () => {
  const AE = require('../actionEngine');
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  const drain = async (gen) => { for await (const x of gen) void x; };
  const SETTINGS = { blocked: ['b-site.org'], preferred: ['a-site.com'], location: { country: 'SA', city: null } };

  function capture() {
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const sse = [{ choices: [{ delta: { content: 'INTENT:general PASTE:false SEARCH:none IMAGES:none\nok' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
        .map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n';
      return { ok: true, status: 200, body: new Response(sse).body };
    };
    return bodies;
  }
  const lastUser = (b) => { const m = b.messages.filter((x) => x.role === 'user').at(-1).content; return typeof m === 'string' ? m : m.map((p) => p.text || '').join(''); };
  const systemOf = (b) => JSON.stringify(b.messages.find((m) => m.role === 'system'));

  async function both(opts) {
    const bodies = capture();
    await drain(AE.processCommandStream('', 'news today?', 'professional', 'CTX\n', { preferredModel: 'claude-sonnet', ...opts }));
    await drain(AE.processConversationStream('', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello.' }], 'news today?', 'CTX\n', { preferredModel: 'claude-sonnet', ...opts }));
    return bodies;
  }

  it('goes after the context in the question, not in the cached system prompt, and only on web turns', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key-not-real';
    try {
      const plain = await both({ web: true });
      const empty = await both({ web: true, webSearch: { blocked: [], preferred: [], location: null } });
      const set = await both({ web: true, webSearch: SETTINGS });
      const offWeb = await both({ web: false, webSearch: SETTINGS });
      const noWeb = await both({ web: false });
      for (let i = 0; i < 2; i++) {
        expect(empty[i]).toEqual(plain[i]);
        expect(offWeb[i]).toEqual(noWeb[i]);
        expect(systemOf(set[i])).toBe(systemOf(plain[i]));
        expect(lastUser(set[i])).toContain(`CTX\n${W.searchNote(SETTINGS)}`);
        expect(lastUser(plain[i])).not.toContain('WEB SEARCH SETTINGS');
      }
    } finally {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey;
    }
  });
});
