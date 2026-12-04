import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const { sourceLinks, createCollector } = require_(path.join(ROOT, 'server/citations.js'));
const { renderMarkdown } = await import(path.join(ROOT, 'desktop/src/shared/markdown.js'));
const appCitations = readFileSync(path.join(ROOT, 'desktop/src/shared/citations.js'), 'utf8');

const src = (n, url, extra = {}) => ({ n, url, title: url, span: null, ...extra });

describe('sources with nowhere to sit in the answer become links the app turns into source chips', () => {
  it('one link per site, named by its bare domain, on a line of its own after the answer', () => {
    const line = sourceLinks([
      src(1, 'https://www.investing.com/commodities/brent-oil'),
      src(2, 'https://reuters.com/markets/a'),
      src(3, 'https://www.investing.com/news/other'),
    ], 'Brent was $63 on 3 December.');
    expect(line).toBe('\n\n[investing.com](https://www.investing.com/commodities/brent-oil) [reuters.com](https://reuters.com/markets/a)');
  });

  it('nothing is added when the answer already places its sources', () => {
    const list = [src(1, 'https://reuters.com/a')];
    expect(sourceLinks(list, 'Brent rose[1].')).toBe('');
    expect(sourceLinks([src(1, 'https://reuters.com/a', { span: { start: 0, end: 4 } })], 'Brent rose.')).toBe('');
    expect(sourceLinks(list, 'See [Reuters](https://www.reuters.com/x).')).toBe('');
    expect(sourceLinks(list, '')).toBe('');
    expect(sourceLinks([], 'Brent rose.')).toBe('');
    expect(sourceLinks(null, 'Brent rose.')).toBe('');
  });

  it('a link markdown cannot carry is left out', () => {
    expect(sourceLinks([src(1, 'https://a.example/x)y'), src(2, 'javascript:alert(1)'), src(3, 'https://b.example/ok')], 'Text.'))
      .toBe('\n\n[b.example](https://b.example/ok)');
  });

  it('the app renders each as a link whose text is the bare domain it points to, the form its renderer chips', () => {
    const html = renderMarkdown(`Brent was $63 on 3 December.${sourceLinks([src(1, 'https://www.investing.com/x'), src(2, 'https://reuters.com/y')], 'Brent')}`);
    expect(html).toContain('<a href="https://www.investing.com/x" target="_blank" rel="noopener noreferrer">investing.com</a> <a href="https://reuters.com/y" target="_blank" rel="noopener noreferrer">reuters.com</a>');
    expect(appCitations).toContain("if (!/^(?:https?:\\/\\/)?(?:www\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)+\\/?$/i.test(text)) continue;");
    expect(appCitations).toContain("const src = byDomain.get(_domainOf(a.getAttribute('href') || text))");
  });

  it('the answer route adds the line before done, unless the answer was cut, continued, empty, pasted, or the app shows the sources itself', () => {
    const ai = readFileSync(path.join(ROOT, 'server/routes/ai.js'), 'utf8');
    expect(ai).toContain("const _links = _answerCut || _continuing || _toldEmpty || clientGone || _pasteDecision || _clientShowsSources ? '' : sourceLinks(_sources, fullResponse);");
    expect(ai).toContain('const _clientShowsSources = req.body?.sourceChips === true;');
    const at = ai.indexOf('const _links = ');
    expect(at).toBeGreaterThan(ai.indexOf("if (event.type === 'sources') { _sources = event.sources;"));
    expect(at).toBeLessThan(ai.indexOf("if (event.type === 'done' && !_assistantChecked && !_continuing)"));
  });
});

describe('the app that shows sources from the sources event says so, so they are not also written into the answer', () => {
  it('every request whose answer the app renders sends sourceChips, and the app shows sources the answer does not place', () => {
    const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
    for (const [f, start] of [['desktop/ipc/strip.js', 'const textCmdPayload = {'], ['desktop/ipc/pill.js', 'const aiPayload = {'], ['desktop/ipc/conversations.js', 'const payload = {\n      command,']]) {
      const src = read(f);
      const at = src.indexOf(start);
      expect(at, f).toBeGreaterThan(-1);
      expect(src.slice(at, src.indexOf('};', at)), f).toMatch(/sourceChips:\s+true,/);
    }
    expect(appCitations).toContain('if (!placed) placed += _sourceRow(doc, rootEl, list);');
  });
});

describe('cited pages get the numbers they are listed under', () => {
  it('a page cited again keeps its number; a page left out of the sources gets no number', () => {
    const c = createCollector();
    const mine = new Set(['me.example/about']);
    expect(c.cite([{ url: 'https://a.example/1' }], mine)).toEqual([1]);
    expect(c.cite([{ url: 'https://b.example/2' }, { url: 'https://me.example/about' }, { url: 'https://a.example/1/' }], mine)).toEqual([2, 1]);
    expect(c.cite([{ url: 'https://linkedin.com/in/someone' }], mine)).toEqual([]);
    expect(c.resolve(mine).map((s) => [s.n, s.url])).toEqual([[1, 'https://a.example/1'], [2, 'https://b.example/2']]);
  });

  it('pages past the most the app shows get no number', () => {
    const c = createCollector();
    const got = [];
    for (let i = 1; i <= 10; i++) got.push(...c.cite([{ url: `https://s${i}.example/` }]));
    expect(got).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});
