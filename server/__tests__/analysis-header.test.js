import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const ENGINE = readFileSync(path.join(SERVER, 'actionEngine.js'), 'utf8');

const paths = { svc: require_.resolve('../aiServices'), ae: require_.resolve('../actionEngine') };
const saved = {};
let reply = '';
let AE;

beforeAll(() => {
  saved.svc = require_.cache[paths.svc];
  saved.ae = require_.cache[paths.ae];
  async function* stream() {
    yield { __modelUsed: 'Model', __modelId: 'anthropic/claude-sonnet-5.5' };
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
    ? AE.processConversationStream('', conversation, 'sum it', '', opts)
    : AE.processCommandStream('', 'sum it', 'professional', '', opts);
  for await (const e of gen) out.push(e);
  return out;
}

describe('the ANALYZE header field', () => {
  it('is read in any position and stops at the next field', () => {
    const h = H();
    expect(h._parseAnalyzeField('INTENT:general PASTE:false ANALYZE:total sales by region LOOKUP:none SEARCH:none IMAGES:none')).toBe('total sales by region');
    expect(h._parseAnalyzeField('INTENT:general PASTE:false LOOKUP:none SEARCH:none IMAGES:none ANALYZE:average price')).toBe('average price');
    expect(h._parseAnalyzeField('INTENT:general PASTE:false ANALYZE:none SEARCH:none IMAGES:none')).toBeNull();
    expect(h._parseAnalyzeField('INTENT:general PASTE:false ANALYZE: SEARCH:none IMAGES:none')).toBeNull();
    expect(h._parseAnalyzeField('INTENT:general PASTE:false SEARCH:none IMAGES:none')).toBeNull();
  });

  it('the other fields stop at it, so it never leaks into a search, a lookup or an image query', () => {
    const h = H();
    const line = 'INTENT:general PASTE:false SEARCH:eur usd rate ANALYZE:convert the totals LOOKUP:the price list ANALYZE:x IMAGES:none';
    expect(h._parseSearchField(line)).toBe('eur usd rate');
    expect(h._parseLookupField('INTENT:general PASTE:false LOOKUP:the price list ANALYZE:sum it SEARCH:none IMAGES:none')).toBe('the price list');
    expect(h._parseImagesField('INTENT:general PASTE:false IMAGES:none ANALYZE:sum it')).toBe('none');
  });

  it('asks for a calculation only when the turn offers one', () => {
    const line = 'INTENT:general PASTE:false ANALYZE:sum by region LOOKUP:none SEARCH:none IMAGES:none';
    expect(H()._headerRequests(line, { analysis: true })).toContainEqual({ type: 'analyze', query: 'sum by region' });
    expect(H()._headerRequests(line, {}).some((e) => e.type === 'analyze')).toBe(false);
    expect(H()._headerRequests(line, { analysis: false }).some((e) => e.type === 'analyze')).toBe(false);
  });

  it('the header-only path reads it too', () => {
    expect(H()._parseHeaderOnly('INTENT:general PASTE:false ANALYZE:mean age SEARCH:none IMAGES:none', ['general']).analyzeQuery).toBe('mean age');
  });
});

describe('both answer paths', () => {
  it('yield an analyze event, and only when asked to offer it', async () => {
    const head = 'INTENT:general PASTE:false ANALYZE:total by region LOOKUP:none SEARCH:none IMAGES:none\n';
    for (const conv of [null, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]]) {
      const on = await events(head, { analysis: true }, conv);
      expect(on.filter((e) => e.type === 'analyze')).toEqual([{ type: 'analyze', query: 'total by region' }]);
      const off = await events(head, {}, conv);
      expect(off.some((e) => e.type === 'analyze')).toBe(false);
      const short = await events('INTENT:general PASTE:false ANALYZE:mean SEARCH:none IMAGES:none', { analysis: true }, conv);
      expect(short.filter((e) => e.type === 'analyze')).toEqual([{ type: 'analyze', query: 'mean' }]);
    }
  });

  it('read the header through the same function', () => {
    expect(ENGINE.match(/_headerRequests\(_firstLine, \{ lookups: !!routingOpts\.lookups, analysis: !!routingOpts\.analysis, make: !!routingOpts\.codeTasks \}\)/g) || []).toHaveLength(2);
    expect(ENGINE.match(/if \(routingOpts\.analysis && h\.analyzeQuery\) yield \{ type: 'analyze', query: h\.analyzeQuery \};/g) || []).toHaveLength(2);
  });
});

describe('the prompt', () => {
  it('only a turn that offers analysis has the ANALYZE field', () => {
    const p = P();
    expect(p.COMBINED_SYSTEM_PROMPT).not.toMatch(/ANALYZE/);
    expect(p.COMBINED_SYSTEM_PROMPT_LOOKUPS).not.toMatch(/ANALYZE/);
    expect(p.livePrompt({})).toBe(p.COMBINED_SYSTEM_PROMPT);
    expect(p.livePrompt({ analysis: true })).toBe(p.COMBINED_SYSTEM_PROMPT_ANALYSIS);
    expect(p.livePrompt({ lookups: true, analysis: true })).toBe(p.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS);
    expect(p.livePrompt({ lookups: true, analysis: false })).toBe(p.COMBINED_SYSTEM_PROMPT_LOOKUPS);
    for (const t of [p.COMBINED_SYSTEM_PROMPT_ANALYSIS, p.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS]) {
      expect(t).toContain(p.ANALYZE_RULES);
      expect(t).toContain('1. First line: an INTENT label, a PASTE flag, an ANALYZE field, ');
      expect(t).toContain('A chart from ANALYSIS RESULTS is embedded the same way');
    }
  });

  it('every example header gets ANALYZE:none right after PASTE', () => {
    const t = P().COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS;
    const heads = t.split('\n').filter((l) => /^\s*INTENT:\w+ PASTE:(true|false) /.test(l));
    expect(heads.length).toBeGreaterThan(3);
    for (const l of heads) expect(l, l).toMatch(/PASTE:(true|false) ANALYZE:none (LOOKUP|SEARCH):/);
  });

  it('says when to calculate, that the reply stops after the header, and that charts can go into a file', () => {
    const r = P().ANALYZE_RULES;
    expect(r).toMatch(/totals, sums, averages, counts/);
    expect(r).toMatch(/A chart, graph or plot of data is an ANALYZE/);
    expect(r).toMatch(/output NOTHING after the header line/);
    expect(r).toMatch(/PDF, Word document or PowerPoint deck, set ANALYZE first/);
    expect(r).toMatch(/Set ANALYZE:none when no calculation is needed/);
  });

  it('a missing anchor throws instead of shipping a prompt without the field', () => {
    expect(() => P().withAnalysis('a prompt without the anchors')).toThrow(/ANALYZE prompt's anchor is missing/);
  });

  it('a candidate prompt without the anchors is used as it is', () => {
    expect(P().livePrompt({ analysis: true, plainPrompt: 'CANDIDATE' })).toBe('CANDIDATE');
  });
});
