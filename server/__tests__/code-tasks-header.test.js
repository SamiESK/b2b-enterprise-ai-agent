import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const paths = { svc: require_.resolve('../aiServices'), ae: require_.resolve('../actionEngine') };
const saved = {};
let reply = '';
let AE;

beforeAll(() => {
  saved.svc = require_.cache[paths.svc];
  saved.ae = require_.cache[paths.ae];
  async function* stream() {
    yield { __modelUsed: 'Model', __modelId: 'm' };
    for (let i = 0; i < reply.length; i += 7) yield reply.slice(i, i + 7);
  }
  require_.cache[paths.svc] = { id: paths.svc, filename: paths.svc, loaded: true, exports: { fastChatCompletionStream: stream, fastChatCompletionStreamWithHistory: stream } };
  delete require_.cache[paths.ae];
  AE = require_('../actionEngine');
});

afterAll(() => {
  for (const k of Object.keys(paths)) { if (saved[k]) require_.cache[paths[k]] = saved[k]; else delete require_.cache[paths[k]]; }
});

const H = () => AE.__header;
const P = () => AE.__prompt;

async function events(text, opts, conversation = null) {
  reply = text;
  const out = [];
  const gen = conversation
    ? AE.processConversationStream('', conversation, 'make it', '', opts)
    : AE.processCommandStream('', 'make it', 'professional', '', opts);
  for await (const e of gen) out.push(e);
  return out;
}

describe('the MAKE header field', () => {
  it('is read in any position and stops at the next field', () => {
    const h = H();
    expect(h._parseMakeField('INTENT:general PASTE:false MAKE:a QR code PNG for the link ANALYZE:none LOOKUP:none SEARCH:none IMAGES:none')).toBe('a QR code PNG for the link');
    expect(h._parseMakeField('INTENT:general PASTE:false SEARCH:none IMAGES:none MAKE:a drawing of three circles')).toBe('a drawing of three circles');
    expect(h._parseMakeField('INTENT:general PASTE:false MAKE:none SEARCH:none IMAGES:none')).toBeNull();
    expect(h._parseMakeField('INTENT:general PASTE:false MAKE: SEARCH:none IMAGES:none')).toBeNull();
    expect(h._parseMakeField('INTENT:general PASTE:false SEARCH:none IMAGES:none')).toBeNull();
  });

  it('is read only as the field the prompt writes, never from the word in a query', () => {
    const h = H();
    expect(h._parseMakeField('INTENT:general PASTE:false SEARCH:how to make: pasta at home IMAGES:none')).toBeNull();
    expect(h._parseSearchField('INTENT:general PASTE:false SEARCH:how to make: pasta at home IMAGES:none')).toBe('how to make: pasta at home');
    expect(h._parseMakeField('INTENT:general PASTE:false REMAKE:x SEARCH:none')).toBeNull();
  });

  it('the other fields stop at it when the turn offers it, so it never leaks into a search, a lookup, a calculation or an image query', () => {
    const h = H();
    expect(h._parseSearchField('INTENT:general PASTE:false SEARCH:eur usd rate MAKE:a chart IMAGES:none', true)).toBe('eur usd rate');
    expect(h._parseSearchField('INTENT:general PASTE:false SEARCH:none MAKE:a chart', true)).toBeNull();
    expect(h._parseLookupField('INTENT:general PASTE:false LOOKUP:the price list MAKE:a QR code SEARCH:none', true)).toBe('the price list');
    expect(h._parseAnalyzeField('INTENT:general PASTE:false ANALYZE:sum by region MAKE:none SEARCH:none', true)).toBe('sum by region');
    expect(h._parseAnalyzeField('INTENT:general PASTE:false ANALYZE:none MAKE:a QR code', true)).toBeNull();
    expect(h._parseImagesField('INTENT:general PASTE:false IMAGES:none MAKE:a QR code', true)).toBe('none');
    expect(h._headerRequests('INTENT:general PASTE:false SEARCH:eur usd rate MAKE:a chart', { make: true })).toEqual([{ type: 'search', query: 'eur usd rate' }]);
    expect(h._parseHeaderOnly('INTENT:general PASTE:false SEARCH:eur usd rate MAKE:a chart', ['general'], { make: true }).searchQuery).toBe('eur usd rate');
  });

  it('with code tasks off, a query that holds MAKE: is read whole, as before the field existed', () => {
    const h = H();
    const line = 'INTENT:general PASTE:false SEARCH:what does MAKE: mean in a makefile IMAGES:none';
    expect(h._parseSearchField(line)).toBe('what does MAKE: mean in a makefile');
    expect(h._parseLookupField('INTENT:general PASTE:false LOOKUP:the MAKE: column of the order sheet SEARCH:none')).toBe('the MAKE: column of the order sheet');
    expect(h._parseAnalyzeField('INTENT:general PASTE:false ANALYZE:count rows by MAKE: brand SEARCH:none')).toBe('count rows by MAKE: brand');
    expect(h._parseImagesField('INTENT:general PASTE:false IMAGES:car MAKE: toyota')).toBe('car MAKE: toyota');
    expect(h._headerRequests(line, { lookups: true, analysis: true }).filter((e) => e.type === 'search')).toEqual([{ type: 'search', query: 'what does MAKE: mean in a makefile' }]);
    expect(h._parseHeaderOnly(line, ['general']).searchQuery).toBe('what does MAKE: mean in a makefile');
  });

  it('headers without it are read exactly as before', () => {
    const h = H();
    const line = 'INTENT:general PASTE:false ANALYZE:total by region LOOKUP:the price list SEARCH:eur usd rate IMAGES:paris|gallery';
    expect(h._parseAnalyzeField(line)).toBe('total by region');
    expect(h._parseLookupField(line)).toBe('the price list');
    expect(h._parseSearchField(line)).toBe('eur usd rate');
    expect(h._parseImagesField(line)).toBe('paris|gallery');
    expect(h._headerRequests(line, { lookups: true, analysis: true }).map((e) => e.type)).toEqual(['lookup', 'analyze', 'search', 'images_query']);
  });

  it('asks for a program only when the turn offers one', () => {
    const line = 'INTENT:general PASTE:false MAKE:a QR code ANALYZE:none LOOKUP:none SEARCH:none IMAGES:none';
    expect(H()._makeRequest(line, { codeTasks: true })).toEqual([{ type: 'make', query: 'a QR code' }]);
    expect(H()._makeRequest(line, {})).toEqual([]);
    expect(H()._makeRequest(line, { codeTasks: false })).toEqual([]);
    expect(H()._makeRequest(line, null)).toEqual([]);
    expect(H()._headerRequests(line, { lookups: true, analysis: true }).some((e) => e.type === 'make')).toBe(false);
  });

  it('the header-only path reads it too', () => {
    expect(H()._parseHeaderOnly('INTENT:general PASTE:false MAKE:a QR code SEARCH:none IMAGES:none', ['general']).makeQuery).toBe('a QR code');
    expect(H()._parseHeaderOnly('INTENT:general PASTE:false SEARCH:none IMAGES:none', ['general']).makeQuery).toBeNull();
  });
});

describe('both answer paths', () => {
  it('yield a make event, and only when asked to offer it', async () => {
    const head = 'INTENT:general PASTE:false MAKE:a QR code for the link ANALYZE:none LOOKUP:none SEARCH:none IMAGES:none\n';
    for (const conv of [null, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]]) {
      const on = await events(head, { codeTasks: true }, conv);
      expect(on.filter((e) => e.type === 'make')).toEqual([{ type: 'make', query: 'a QR code for the link' }]);
      const off = await events(head, {}, conv);
      expect(off.some((e) => e.type === 'make')).toBe(false);
      const onlyAnalysis = await events(head, { analysis: true }, conv);
      expect(onlyAnalysis.some((e) => e.type === 'make')).toBe(false);
      const short = await events('INTENT:general PASTE:false MAKE:a drawing SEARCH:none IMAGES:none', { codeTasks: true }, conv);
      expect(short.filter((e) => e.type === 'make')).toEqual([{ type: 'make', query: 'a drawing' }]);
    }
  });

  it('with the switch off, a search that holds MAKE: is sent whole on both paths', async () => {
    for (const conv of [null, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]]) {
      const head = 'INTENT:general PASTE:false SEARCH:what does MAKE: mean in a makefile IMAGES:none\n';
      const off = await events(head, {}, conv);
      expect(off.filter((e) => e.type === 'search')).toEqual([{ type: 'search', query: 'what does MAKE: mean in a makefile' }]);
      const short = await events('INTENT:general PASTE:false SEARCH:what does MAKE: mean', {}, conv);
      expect(short.filter((e) => e.type === 'search')).toEqual([{ type: 'search', query: 'what does MAKE: mean' }]);
      const on = await events(head, { codeTasks: true }, conv);
      expect(on.filter((e) => e.type === 'search')).toEqual([{ type: 'search', query: 'what does' }]);
    }
  });

  it('a calculation asked in the same header is still yielded, before the program', async () => {
    const head = 'INTENT:general PASTE:false MAKE:a poster ANALYZE:total by region LOOKUP:none SEARCH:none IMAGES:none\n';
    const ev = await events(head, { codeTasks: true, analysis: true });
    const types = ev.map((e) => e.type).filter((t) => t === 'make' || t === 'analyze');
    expect(types).toEqual(['analyze', 'make']);
  });
});

describe('the prompt', () => {
  it('offers the field only when the turn says so', () => {
    const p = P();
    const off = p.livePrompt({});
    const on = p.livePrompt({ codeTasks: true });
    expect(off).not.toContain('MAKE');
    expect(on).toContain('1. First line: an INTENT label, a PASTE flag, a MAKE field, ');
    expect(on).toContain(p.MAKE_RULES);
    expect(on).toContain('PASTE:false MAKE:none ');
    expect(on).not.toContain('ANALYZE');
    expect(p.livePrompt({ codeTasks: false })).toBe(off);
  });

  it('sits beside ANALYZE and LOOKUP without changing them', () => {
    const p = P();
    const both = p.livePrompt({ codeTasks: true, analysis: true, lookups: true });
    expect(both).toContain('a PASTE flag, a MAKE field, an ANALYZE field, a LOOKUP field, a SEARCH field');
    expect(both).toContain(p.MAKE_RULES);
    expect(both).toContain(p.ANALYZE_RULES);
    expect(both).toContain(p.LOOKUP_RULES);
    expect(both).toContain('PASTE:false MAKE:none ANALYZE:none LOOKUP:none SEARCH:');
    expect(p.livePrompt({ analysis: true })).toBe(p.COMBINED_SYSTEM_PROMPT_ANALYSIS);
    expect(p.livePrompt({ analysis: true, lookups: true })).toBe(p.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS);
    expect(p.livePrompt({ lookups: true })).toBe(p.COMBINED_SYSTEM_PROMPT_LOOKUPS);
    expect(p.livePrompt({})).toBe(p.COMBINED_SYSTEM_PROMPT);
  });

  it('says what it is for, what it is not for, and what the sandbox does not have', () => {
    const r = P().MAKE_RULES;
    expect(r).toMatch(/a QR code/);
    expect(r).toMatch(/is still a \[FILE\] block, not a MAKE/);
    expect(r).toMatch(/no internet and nothing can be installed/);
    expect(r).toMatch(/a map of countries or regions/);
    expect(r).toMatch(/no streets, no cities, no satellite pictures/);
    expect(r).toMatch(/runs no JavaScript and opens no web address/);
    expect(r).toMatch(/output NOTHING after the header line/);
    expect(r).toMatch(/Set MAKE:none when nothing has to be made by a program/);
  });

  it('a company prompt gets the field too, and a prompt without the anchors is left as it is', () => {
    const p = P();
    expect(p.withMake(p.COMBINED_SYSTEM_PROMPT)).toBe(p.livePrompt({ codeTasks: true }));
    expect(() => p.withMake('no anchors here')).toThrow(/MAKE prompt's anchor is missing/);
    expect(p.livePrompt({ codeTasks: true, plainPrompt: 'a custom prompt with no anchors' })).toBe('a custom prompt with no anchors');
  });
});
