import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { generateFile } = require_(path.resolve(SERVER, 'fileGenerator.js'));
const Check = require_(path.resolve(SERVER, 'fileCheck.js'));
const Features = require_(path.resolve(SERVER, 'companyFeatures.js'));
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');

const long = (n, word = 'growth') => Array.from({ length: n }, (_, i) => `${word}${i % 7}`).join(' ');
const para = 'This section explains the plan in plain words, with the steps, the dates and the people who take part in each step.';

async function made(spec, images = []) {
  const file = await generateFile(spec, images);
  return { file, problems: Check.inspect(spec, file, images) };
}
const kinds = (problems) => problems.map((p) => p.kind);

const deckOver = {
  type: 'pptx', filename: 'plan.pptx', title: 'Plan',
  slides: [
    { title: 'Overview', bullets: ['Short point', 'Another short point'] },
    { title: 'Everything at once', bullets: Array.from({ length: 14 }, () => long(60)) },
  ],
};
const deckOk = {
  type: 'pptx', filename: 'plan.pptx', title: 'Plan',
  slides: [
    { title: 'Overview', bullets: ['Short point', 'Another short point', 'A third point'] },
    { title: 'Numbers', table: { headers: ['Month', 'Sales'], rows: [['Jan', '10'], ['Feb', '12']] } },
  ],
};
const wideHeaders = ['Responsibilities', 'Administration', 'Implementation', 'Infrastructure', 'Accountability', 'Communications', 'Documentation', 'Procurement', 'Sustainability'];
const wideTable = { headers: wideHeaders, rows: [wideHeaders.map((h) => `${h}Review`)] };

describe('file check: PowerPoint', () => {
  it('finds text that runs out of its box and says which slide and box', async () => {
    const { problems } = await made(deckOver);
    const over = problems.find((p) => p.kind === 'overflow');
    expect(over.where).toBe('slide 3, text box');
    expect(over.detail).toMatch(/needs about \d{3}% of the box height/);
    expect(Number(over.detail.match(/(\d+)%/)[1])).toBeGreaterThan(150);
    expect(over.fix).toBe(true);
  });

  it('finds a title that is too long for the title box', async () => {
    const { problems } = await made({ ...deckOk, slides: [{ title: long(40, 'Quarterly'), bullets: ['One point'] }] });
    expect(problems.find((p) => p.where === 'slide 2, title box')).toBeTruthy();
  });

  it('finds a slide count that differs from what was asked', async () => {
    const { problems } = await made({ ...deckOk, pages: 5 });
    expect(problems.find((p) => p.kind === 'count').detail).toBe('it has 3 slides, 5 were asked for');
  });

  it('a long table split over extra slides is not a wrong count when no count was asked for (#213)', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => [`Item ${i}`, String(i)]);
    const spec = { ...deckOk, slides: [{ title: 'All items', table: { headers: ['Item', 'Count'], rows } }] };
    const { file, problems } = await made(spec);
    expect(problems.find((p) => p.kind === 'count')).toBeUndefined();
    let asked = 0;
    const r = await Check.review({ spec, file, images: [], build: (s) => generateFile(s, []), ask: async () => { asked++; return ''; } });
    expect(asked).toBe(0);
    expect(r.round).toBe('none');
  });

  it('counts every slide, continuation slides too, when a count was asked for', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => [`Item ${i}`, String(i)]);
    const { problems } = await made({ ...deckOk, pages: 2, slides: [{ title: 'All items', table: { headers: ['Item', 'Count'], rows } }] });
    expect(problems.find((p) => p.kind === 'count').detail).toBe('it has 4 slides, 2 were asked for');
  });

  it('finds a slide with only a title', async () => {
    const { problems } = await made({ ...deckOk, slides: [...deckOk.slides, { title: 'Risks' }] });
    expect(problems.find((p) => p.kind === 'empty')).toMatchObject({ where: 'slide "Risks"', detail: 'only a title, nothing under it' });
  });

  it('finds a table with words wider than its columns', async () => {
    const { problems } = await made({ ...deckOk, slides: [{ title: 'Teams', table: wideTable }] });
    const t = problems.find((p) => p.kind === 'table');
    expect(t.where).toBe('slide 2, table');
    expect(t.detail).toMatch(/^9 columns; words in columns [\d, ]+ are wider than the column and break$/);
  });

  it('finds a picture that was asked for and not placed', async () => {
    const { problems } = await made({ ...deckOk, slides: [{ title: 'Site', bullets: ['The site today'], image: { index: 0 } }] });
    expect(problems.find((p) => p.kind === 'image')).toMatchObject({ where: 'slide 2 ("Site")', fix: false });
  });

  it('finds nothing in a deck that fits', async () => {
    expect((await made(deckOk)).problems).toEqual([]);
  });
});

describe('file check: Word', () => {
  const doc = {
    type: 'docx', filename: 'report.docx', title: 'Report',
    sections: [{ heading: 'Summary', level: 1, body: para }, { heading: 'Plan', level: 2, body: para, table: { headers: ['Step', 'When'], rows: [['Start', 'May']] } }],
  };

  it('finds nothing in a plain report', async () => {
    expect((await made(doc)).problems).toEqual([]);
  });

  it('finds a table wider than the page', async () => {
    const { problems } = await made({ ...doc, sections: [...doc.sections, { heading: 'Teams', level: 1, body: para, table: wideTable }] });
    const t = problems.find((p) => p.kind === 'table');
    expect(t.where).toBe('table under "Teams"');
    expect(t.detail).toMatch(/^9 columns, wider than the page: it needs about [\d.]+ in and the page has 6\.3 in, so words break$/);
  });

  it('finds an empty section but not a heading with sub-sections under it', async () => {
    const { problems } = await made({ ...doc, sections: [{ heading: 'Parts', level: 1 }, { heading: 'Part A', level: 2, body: para }, { heading: 'Risks', level: 1 }, { heading: 'Next', level: 1, body: para }] });
    expect(problems.filter((p) => p.kind === 'empty')).toEqual([expect.objectContaining({ where: 'section "Risks"', detail: 'the section is empty' })]);
  });

  it('finds heading levels that skip', async () => {
    const { problems } = await made({ ...doc, sections: [{ heading: 'Top', level: 1, body: para }, { heading: 'Deep', level: 3, body: para }] });
    expect(problems.find((p) => p.kind === 'heading')).toMatchObject({ where: 'heading "Deep"', detail: 'level 3 comes right after level 1, a level is skipped' });
  });

  it('finds a picture asked for in a section and not placed', async () => {
    const { problems } = await made({ ...doc, sections: [doc.sections[0], { ...doc.sections[1], image: { index: 0 } }] });
    expect(problems.find((p) => p.kind === 'image')).toMatchObject({ where: 'section 2 ("Plan")', fix: false });
  });
});

describe('file check: PDF', () => {
  const pdf = { type: 'pdf', filename: 'report.pdf', title: 'Report', sections: [{ heading: 'Summary', body: para }] };

  it('finds nothing in a plain PDF', async () => {
    expect((await made(pdf)).problems).toEqual([]);
  });

  it('finds an empty section and a wide table', async () => {
    const { problems } = await made({ ...pdf, sections: [...pdf.sections, { heading: 'Risks' }, { heading: 'Teams', table: wideTable }] });
    expect(kinds(problems).sort()).toEqual(['empty', 'table']);
    expect(problems.find((p) => p.kind === 'table').detail).toMatch(/^9 columns, wider than the page/);
  });

  it('finds a page count that differs, and leaves its sentence to the page-count note', async () => {
    const { problems } = await made({ ...pdf, pages: 3 });
    expect(problems.find((p) => p.kind === 'count')).toMatchObject({ noted: true });
    expect(Check.note(problems)).toBe('');
  });
});

describe('file check: measuring', () => {
  it('wraps words onto lines from font size, width and an average character width', () => {
    expect(Check.wrapLines('aaaa bbbb', 10, 100, 0.5)).toBe(1);
    expect(Check.wrapLines('aaaa bbbb cccc dddd', 10, 50, 0.5)).toBe(2);
    expect(Check.wrapLines('a\nb', 10, 100, 0.5)).toBe(2);
    expect(Check.charWidth('Verdana', false)).toBeGreaterThan(Check.charWidth('Calibri', false));
    expect(Check.charWidth('Calibri', true)).toBeGreaterThan(Check.charWidth('Calibri', false));
  });

  it('never throws on a broken file', () => {
    expect(Check.inspect({ type: 'pptx' }, { buffer: Buffer.from('not a zip') })).toEqual([]);
    expect(Check.inspect(null, null)).toEqual([]);
  });

  it('checks no other file types', async () => {
    const csv = { type: 'csv', filename: 'a.csv', headers: ['A'], rows: [['1']] };
    expect(Check.inspect(csv, await generateFile(csv))).toEqual([]);
  });
});

describe('fix round', () => {
  const fixedDeck = { ...deckOver, slides: [deckOver.slides[0], { title: 'Everything at once', bullets: ['A short point', 'Another'] }] };
  const build = (s) => generateFile(s, []);
  async function start(spec = deckOver) {
    const file = await generateFile(spec, []);
    return { spec, file, images: [], build };
  }

  it('sends the corrected file when the model fixes it', async () => {
    const calls = [];
    const r = await Check.review({ ...await start(), ask: async (sys, msg) => { calls.push({ sys, msg }); return `[FILE]${JSON.stringify(fixedDeck)}[/FILE]`; } });
    expect(calls).toHaveLength(1);
    expect(calls[0].sys).toBe(Check.FIX_SYSTEM);
    expect(calls[0].msg).toContain('- slide 3, text box: the text needs about');
    expect(r).toMatchObject({ round: 'done', fixed: true, problems: [], note: '' });
    expect(r.spec).toEqual(fixedDeck);
  });

  it('keeps the first file and says what is still wrong when the fix does not help', async () => {
    const first = await start();
    const r = await Check.review({ ...first, ask: async () => `[FILE]${JSON.stringify(deckOver)}[/FILE]` });
    expect(r).toMatchObject({ round: 'done', fixed: false });
    expect(r.file).toBe(first.file);
    expect(r.note).toMatch(/^I checked the file before sending it and some things are still not right: slide 3, text box: the text needs about \d+% of the box height\.$/);
  });

  it('keeps the first file when the model returns no valid spec', async () => {
    for (const answer of ['Sorry, I cannot.', '[FILE]{"type":"pptx"[/FILE]', `[FILE]${JSON.stringify({ ...fixedDeck, type: 'pdf' })}[/FILE]`, '[FILE]{"type":"pptx","slides":[]}[/FILE]']) {
      const first = await start();
      const r = await Check.review({ ...first, ask: async () => answer });
      expect(r.round).toBe('invalid');
      expect(r.file).toBe(first.file);
      expect(r.note).toMatch(/still not right/);
    }
  });

  it('keeps the first file when the model is too slow, and stops the model call (#213)', async () => {
    const first = await start();
    const t0 = Date.now();
    let signal = null;
    const r = await Check.review({ ...first, ask: (sys, msg, opts) => { signal = opts && opts.signal; return new Promise(() => {}); }, limits: { timeMs: 50 } });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r).toMatchObject({ round: 'timeout', fixed: false });
    expect(r.file).toBe(first.file);
    expect(signal).toBeTruthy();
    expect(signal.aborted).toBe(true);
  });

  it('a call that answers in time is not stopped', async () => {
    let signal = null;
    await Check.review({ ...await start(), ask: async (sys, msg, opts) => { signal = opts.signal; return `[FILE]${JSON.stringify(fixedDeck)}[/FILE]`; } });
    expect(signal.aborted).toBe(false);
  });

  it('the saved answer holds the fixed file, so history and Save to Drive get it (#213)', () => {
    const GF = require('../generatedFiles');
    const answer = `Here is the deck.\n[FILE]${JSON.stringify(deckOver)}[/FILE]\nIt has three slides. Price: $5 [FILE]{"type":"md"}[/FILE]`;
    const saved = Check.savedAnswer(answer, fixedDeck);
    const block = saved.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/)[1];
    expect(JSON.parse(block)).toEqual(fixedDeck);
    expect(GF.specKey(JSON.parse(block))).toBe(GF.specKey(fixedDeck));
    expect(saved.startsWith('Here is the deck.\n')).toBe(true);
    expect(saved).toContain('\nIt has three slides. Price: $5 [FILE]{"type":"md"}[/FILE]');
    expect(Check.savedAnswer('no file here', fixedDeck)).toBe('no file here');
    const at = AI.indexOf("if (_checked && _checked.fixed) fullResponse = require('../fileCheck').savedAnswer(fullResponse, _sentSpec);");
    expect(at).toBeGreaterThan(AI.indexOf('const _sentSpec = _checked ? _checked.spec : spec;'));
    expect(at).toBeLessThan(AI.indexOf("require('../generatedFiles').keep(userId, _sentSpec"));
    expect(AI.indexOf('const savedCount = await appendExchange(')).toBeGreaterThan(at);
  });

  it('keeps the first file when the model call fails', async () => {
    const first = await start();
    const r = await Check.review({ ...first, ask: async () => { throw new Error('down'); } });
    expect(r).toMatchObject({ round: 'failed', fixed: false });
  });

  it('does not ask the model when the spec is over the size budget', async () => {
    let asked = 0;
    const r = await Check.review({ ...await start(), ask: async () => { asked++; return ''; }, limits: { specChars: 100 } });
    expect(asked).toBe(0);
    expect(r.round).toBe('too_big');
    expect(r.note).toMatch(/still not right/);
  });

  it('does not ask the model when the file has no problems', async () => {
    let asked = 0;
    const r = await Check.review({ ...await start(deckOk), ask: async () => { asked++; return ''; } });
    expect(asked).toBe(0);
    expect(r).toMatchObject({ round: 'none', fixed: false, note: '' });
  });

  it('does not ask the model about a missing picture, and says so', async () => {
    let asked = 0;
    const spec = { ...deckOk, slides: [{ title: 'Site', bullets: ['The site today'], image: { index: 0 } }] };
    const r = await Check.review({ ...await start(spec), ask: async () => { asked++; return ''; } });
    expect(asked).toBe(0);
    expect(r.round).toBe('skipped');
    expect(r.note).toBe('I checked the file before sending it and some things are still not right: slide 2 ("Site"): a picture was asked for here and none was placed, because it is not available.');
  });

  it('lists at most three problems in its one sentence', () => {
    const p = Array.from({ length: 5 }, (_, i) => ({ kind: 'empty', where: `section ${i}`, detail: 'the section is empty' }));
    expect(Check.note(p)).toBe('I checked the file before sending it and some things are still not right: section 0: the section is empty; section 1: the section is empty; section 2: the section is empty; and 2 more.');
  });
});

describe('the fileCheck switch', () => {
  it('is off unless set', () => {
    expect(Features.FEATURES.fileCheck.offUnlessSet).toBe(true);
    expect(Features.view([]).fileCheck.on).toBe(false);
    expect(Features.view([{ feature: 'fileCheck', enabled: true, updated_at: null }]).fileCheck.on).toBe(true);
  });

  it('runs the check only when it is on, and sends the first file unchanged when off', () => {
    const at = AI.indexOf("const _checkOn = req.company ? await companyFeatures.isOn(req.company.id, 'fileCheck').catch(() => false) : false;");
    expect(at).toBeGreaterThan(AI.indexOf('await generateFile(spec, _fileImages, _fileOpts)'));
    expect(AI).toContain("const _checked = _checkOn\n          ? await require('../fileCheck').review({");
    expect(AI).toContain('          : null;');
    expect(AI).toContain('const buffer = _checked ? _checked.file.buffer : _firstBuffer;');
    expect(AI).toContain('const _sentSpec = _checked ? _checked.spec : spec;');
    expect(AI).toContain('if (_checked && _checked.note) {');
    expect(AI.match(/require\('\.\.\/fileCheck'\)/g)).toHaveLength(2);
  });

  it('records the fix call like other model calls, with its own label', () => {
    expect(AI).toContain("ask: (sys, msg, { signal } = {}) => require('../llmClient').backgroundCompletion(sys, msg, { label: 'file-check-fix', tier: 'quality', userId, signal }),");
  });

  it('the app is told when the file it gets is the fixed one, so it can keep that one too (#213)', () => {
    expect(AI).toContain("file: { filename, mime, base64, size, spec: _sentSpec, ...(_checked && _checked.fixed ? { fixed: true } : {}) }");
  });

  it('the fix rebuild uses the same builder options as the first file, brand kit included (#213)', () => {
    expect(AI).toContain('const _fileOpts = { companyId: req.company ? req.company.id : null, brandKit: _brandKit };');
    expect(AI).toContain('build: (s) => generateFile(s, _fileImages, _fileOpts),');
  });

  it('is not needed by the modules the desktop app copies', () => {
    const staged = readFileSync(path.resolve(SERVER, '../desktop/scripts/stage-server.js'), 'utf8').match(/const FILES\s*=\s*\[([^\]]*)\]/)[1];
    for (const f of staged.match(/'[^']+'/g).map((x) => x.slice(1, -1))) {
      expect(readFileSync(path.resolve(SERVER, f), 'utf8')).not.toMatch(/require\(['"]\.\/fileCheck/);
    }
  });
});
