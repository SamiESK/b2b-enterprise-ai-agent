import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const G = require_(path.resolve(SERVER, 'fileSpecGuard.js'));
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');

const IMAGES_ONLY = {
  type: 'pdf', filename: 'ID_Cards.pdf', title: 'ID Cards',
  sections: [
    { heading: 'Card 1', body: '', image: { index: 0, caption: 'Front' } },
    { heading: 'Card 2', body: '', image: { index: 1 } },
  ],
};
const REPORT = {
  type: 'pdf', filename: 'report.pdf', title: 'Quarterly report',
  sections: [{ heading: 'Summary', body: 'Revenue grew in every region this quarter. '.repeat(10), image: { index: 0 } }],
};

describe('a file with nothing in it is not built', () => {
  it('a plan that is only images, with no image available', () => {
    expect(G.specWantsImages(IMAGES_ONLY)).toBe(true);
    expect(G.emptyFileReason(IMAGES_ONLY, 0)).toBe('no_images');
  });

  it('the same plan with its images is built', () => {
    expect(G.emptyFileReason(IMAGES_ONLY, 2)).toBe(null);
  });

  it('a written document is built even when the image it names is gone', () => {
    expect(G.contentSize(REPORT)).toBeGreaterThan(G.THIN_TEXT_CHARS);
    expect(G.emptyFileReason(REPORT, 0)).toBe(null);
  });

  it('a plan with a title and headings but no text, rows or images', () => {
    expect(G.emptyFileReason({ type: 'pdf', filename: 'a.pdf', title: 'ID Images Document', sections: [{ heading: 'Images' }] }, 0)).toBe('no_content');
    expect(G.emptyFileReason({ type: 'csv', filename: 'a.csv', headers: ['A', 'B'], rows: [] }, 0)).toBe('no_content');
    expect(G.emptyFileReason({ type: 'xlsx', filename: 'a.xlsx', sheets: [{ name: 'Sheet1', headers: ['A'], rows: [] }] }, 0)).toBe('no_content');
  });

  it('every kind of file with content is built', () => {
    expect(G.emptyFileReason({ type: 'md', filename: 'a.md', content: '# Notes\n\nOne line.' }, 0)).toBe(null);
    expect(G.emptyFileReason({ type: 'csv', filename: 'a.csv', headers: ['A'], rows: [['1']] }, 0)).toBe(null);
    expect(G.emptyFileReason({ type: 'xlsx', filename: 'a.xlsx', sheets: [{ name: 'S', headers: ['A'], rows: [[1]] }] }, 0)).toBe(null);
    expect(G.emptyFileReason({ type: 'docx', filename: 'a.docx', sections: [{ heading: 'H', body: 'Short.' }] }, 0)).toBe(null);
    expect(G.emptyFileReason({ type: 'pdf', filename: 'a.pdf', sections: [{ heading: 'T', table: { headers: ['A'], rows: [['1']] } }] }, 0)).toBe(null);
  });

  it('a broken plan is not a reason to throw', () => {
    for (const bad of [null, undefined, 'x', 3, [], {}]) expect(() => G.emptyFileReason(bad, 0)).not.toThrow();
  });

  it('the user is told why, in words', () => {
    expect(G.noteFor('no_images')).toMatch(/Attach them again/);
    expect(G.noteFor('no_content')).toMatch(/nothing to put in it/);
    expect(G.noteFor(null)).toBe('');
  });
});

describe('content that is still to come is not turned into a file', () => {
  it('the request from the report', () => {
    expect(G.contentComesLater('Need to create a pdf with images I will provide you , they are id images that we need in one file')).toBe(true);
  });

  it('other ways of saying it', () => {
    for (const c of ["I'll send the photos next, make a PDF of them", 'create a word document from the text I am going to paste',
      "we'll share the data in a minute, then build the spreadsheet", 'make a pdf from the images that I will upload']) {
      expect(G.contentComesLater(c), c).toBe(true);
    }
  });

  it('a request with its content is left alone', () => {
    for (const c of ['make a PDF of this document', 'create a spreadsheet of the top 10 countries by population',
      'turn these notes into a word document', 'write me a cover letter as a pdf', 'will this fit on one page? export it as pdf']) {
      expect(G.contentComesLater(c), c).toBe(false);
    }
  });
});

describe('the route applies both', () => {
  it('the forced path stands down when the content is still to come and nothing is attached', () => {
    expect(AI).toMatch(/fileSpecGuard\.contentComesLater\(command\)/);
    expect(AI).toMatch(/if \(_cmdWantsFile && !_nothingYet && !_codeDone\) \{/);
  });

  it('the plan is checked after the images are gathered and before the file is generated', () => {
    const gathered = AI.indexOf('const _attachedImages = await (async () => {');
    const check = AI.indexOf('fileSpecGuard.emptyFileReason(spec, _fileImages.length)');
    const build = AI.indexOf('await generateFile(spec, _fileImages, ');
    expect(gathered).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(gathered);
    expect(build).toBeGreaterThan(check);
  });
});
