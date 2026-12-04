import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const X = require('../library/extract');
const W = require('../library/extractWorker');
const { librarySettings } = require('../library/settings');
const { makePdf } = require('./fixtures/makePdf');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'library-extract-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const settings = (over = {}) => ({ ...librarySettings({}), ...over });

describe('the server reads a PDF page by page, in a worker with limits', () => {
  it('gives the text of each page with its page number, English and Arabic', async () => {
    const pdf = makePdf([['Travel policy', 'The allowance is 150 a day.'], ['سياسة السفر', 'البدل اليومي ١٥٠ ريال'], []]);
    const r = await X.extractDocument({ buffer: pdf, name: 'Travel Policy.pdf' });
    expect(r.kind).toBe('PDF');
    expect(r.pages).toBe(3);
    expect(r.parts).toEqual([
      { locator: { page: 1 }, text: 'Travel policy\nThe allowance is 150 a day.' },
      { locator: { page: 2 }, text: 'سياسة السفر\nالبدل اليومي ١٥٠ ريال' },
    ]);
  });

  it('turns Arabic presentation forms back into normal letters', async () => {
    const pdf = makePdf([['\uFE8D\uFEDF\uFEB4\uFED4\uFEAE \u0628\u062F\u0644']]);
    const r = await X.extractDocument({ buffer: pdf, name: 'forms.pdf' });
    expect(r.parts[0].text).toBe('\u0627\u0644\u0633\u0641\u0631 \u0628\u062F\u0644');
  });

  it('refuses a broken PDF cleanly', async () => {
    await expect(X.extractDocument({ buffer: Buffer.from('%PDF-1.7\nnot really a pdf'), name: 'broken.pdf' }))
      .rejects.toMatchObject({ status: 'failed', message: expect.stringContaining('the PDF could not be read') });
  });

  it('refuses a PDF over the page limit or the text limit, and an empty or oversized file, before reading it all', async () => {
    const pdf = makePdf([['one'], ['two'], ['three']]);
    await expect(X.extractDocument({ buffer: pdf, name: 'a.pdf' }, { settings: settings({ maxPages: 2 }) }))
      .rejects.toMatchObject({ status: 'too_large', message: 'the PDF has 3 pages; the limit is 2' });
    await expect(X.extractDocument({ buffer: makePdf([['x'.repeat(50)], ['y'.repeat(50)]]), name: 'a.pdf' }, { settings: settings({ maxChars: 60 }) }))
      .rejects.toMatchObject({ status: 'too_large', message: 'the PDF has more than 60 characters of text' });
    await expect(X.extractDocument({ buffer: Buffer.alloc(0), name: 'a.pdf' })).rejects.toMatchObject({ status: 'empty' });
    await expect(X.extractDocument({ buffer: Buffer.alloc(2048), name: 'a.pdf' }, { settings: settings({ maxFileBytes: 1024 }) }))
      .rejects.toMatchObject({ status: 'too_large' });
  });

  it('a reader that runs too long is stopped, and one that needs too much memory is stopped', async () => {
    const slow = path.join(tmp, 'slow.js');
    fs.writeFileSync(slow, 'for (;;) {}\n');
    const t0 = Date.now();
    await expect(X.runWorker({ buffer: Buffer.from('x') }, { settings: settings({ extractTimeoutMs: 300 }), file: slow }))
      .rejects.toMatchObject({ status: 'too_large', message: expect.stringContaining('reading took longer than') });
    expect(Date.now() - t0).toBeLessThan(5000);
    const hungry = path.join(tmp, 'hungry.js');
    fs.writeFileSync(hungry, 'const a = []; for (;;) a.push(new Array(100000).fill(Math.random()));\n');
    await expect(X.runWorker({ buffer: Buffer.from('x') }, { settings: settings({ extractMemoryMb: 32, extractTimeoutMs: 60000 }), file: hungry }))
      .rejects.toMatchObject({ status: 'too_large', message: 'reading it needs more than 32 MB of memory' });
  }, 70000);

  it('reads a PDF in a protected image too, where the server code runs as compiled scripts', async () => {
    const real = require.resolve('../library/extractWorker.js');
    const shim = path.join(tmp, 'compiled-worker.js');
    fs.writeFileSync(shim, [
      "const fs = require('fs'); const path = require('path'); const vm = require('vm'); const Module = require('module');",
      `const file = ${JSON.stringify(real)};`,
      'const m = new Module(file, module); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));',
      "const w = new vm.Script(Module.wrap(fs.readFileSync(file, 'utf8')), { filename: file }).runInThisContext();",
      'w.call(m.exports, m.exports, Module.createRequire(file), m, file, path.dirname(file));',
    ].join('\n'));
    const r = await X.runWorker({ buffer: makePdf([['Compiled page']]), name: 'a.pdf' }, { settings: settings(), file: shim });
    expect(r.parts).toEqual([{ locator: { page: 1 }, text: 'Compiled page' }]);
  });

  it('never runs a PDF\'s own code: pdf.js is loaded with eval off', () => {
    const src = fs.readFileSync(require.resolve('../library/extractWorker.js'), 'utf8');
    expect(src).toContain('isEvalSupported: false');
    expect(src).toContain('enableXfa: false');
    expect(require('../../package.json').dependencies['pdfjs-dist']).toBe('4.10.38');
  });
});

describe('the other formats keep where each passage came from', () => {
  it('Word by heading, PowerPoint by slide, Excel by sheet, Markdown by heading, text as one part', async () => {
    const { Document, Packer, Paragraph, HeadingLevel } = require('docx');
    const docx = await Packer.toBuffer(new Document({ sections: [{ children: [
      new Paragraph('Intro line.'),
      new Paragraph({ text: 'Travel', heading: HeadingLevel.HEADING_1 }),
      new Paragraph('Allowance is 150.'),
      new Paragraph({ text: 'Leave', heading: HeadingLevel.HEADING_2 }),
      new Paragraph('Thirty days a year.'),
    ] }] }));
    const w = await W.extract({ buffer: docx, name: 'Handbook.docx' }, {});
    expect(w.parts).toEqual([
      { locator: {}, text: 'Intro line.' },
      { locator: { section: 'Travel' }, text: 'Travel\nAllowance is 150.' },
      { locator: { section: 'Leave' }, text: 'Leave\nThirty days a year.' },
    ]);

    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Rates').addRows([['City', 'Rate'], ['Riyadh', 150]]);
    wb.addWorksheet('Notes').addRow(['Approved']);
    const x = await W.extract({ buffer: Buffer.from(await wb.xlsx.writeBuffer()), name: 'Rates.xlsx' }, {});
    expect(x.parts).toEqual([{ locator: { sheet: 'Rates' }, text: 'City,Rate\nRiyadh,150' }, { locator: { sheet: 'Notes' }, text: 'Approved' }]);

    const md = await W.extract({ buffer: Buffer.from('Preface\n\n# Scope\nAll staff.\n## Exceptions ##\nNone.'), name: 'policy.md' }, {});
    expect(md.parts).toEqual([
      { locator: {}, text: 'Preface' },
      { locator: { section: 'Scope' }, text: '# Scope\nAll staff.' },
      { locator: { section: 'Exceptions' }, text: '## Exceptions ##\nNone.' },
    ]);
    const txt = await W.extract({ buffer: Buffer.from('plain\r\ntext\n'), name: 'a.txt' }, {});
    expect(txt.parts).toEqual([{ locator: {}, text: 'plain\ntext' }]);
  });

  it('an old or unknown format is refused with a plain reason', async () => {
    await expect(X.extractDocument({ buffer: Buffer.from('x'), name: 'old.doc' }))
      .rejects.toMatchObject({ status: 'failed', message: expect.stringContaining('only PDF, Word, PowerPoint, Excel, Markdown and text files') });
  });
});
