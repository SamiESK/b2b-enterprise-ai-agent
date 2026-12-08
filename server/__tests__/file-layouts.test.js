import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const { generateFile } = require_(path.resolve(SERVER, 'fileGenerator.js'));
const Guard = require_(path.resolve(SERVER, 'fileSpecGuard.js'));
const { madeNote } = Guard;
const JSZip = require_('jszip');

function png(w, h, rgb = [200, 30, 30]) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = ~0; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (~c) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t, 'latin1'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (1 + w * 3) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function word(spec, images) {
  const file = await generateFile({ type: 'docx', ...spec }, images);
  const zip = await JSZip.loadAsync(file.buffer);
  const names = Object.keys(zip.files);
  const part = (n) => (zip.file(n) ? zip.file(n).async('string') : Promise.resolve(''));
  const xml = await part('word/document.xml');
  const count = (re) => (xml.match(re) || []).length;
  const texts = (xml.match(/<w:t[^>]*>[^<]*/g) || []).map((t) => t.replace(/<w:t[^>]*>/, ''));
  const blocks = (xml.slice(xml.indexOf('<w:body>')).match(/<w:tbl>|<\/w:tbl>|<w:pStyle w:val="[^"]+"\/>|<w:p>|<w:p /g) || []);
  return { file, names, part, xml, count, texts, blocks };
}

async function deck(spec, images) {
  const file = await generateFile({ type: 'pptx', ...spec }, images);
  const zip = await JSZip.loadAsync(file.buffer);
  const names = Object.keys(zip.files);
  const byNumber = (re) => names.filter((n) => re.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  const slides = await Promise.all(byNumber(/^ppt\/slides\/slide\d+\.xml$/).map((n) => zip.file(n).async('string')));
  const notes = await Promise.all(byNumber(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).map((n) => zip.file(n).async('string')));
  const masters = (await Promise.all(names.filter((n) => /^ppt\/slide(Masters|Layouts)\/[^/]+\.xml$/.test(n)).map((n) => zip.file(n).async('string')))).join('\n');
  const shapes = (xml) => (xml.match(/<p:sp>/g) || []).length;
  const textsOf = (xml) => (xml.match(/<a:t>[^<]*/g) || []).map((t) => t.slice(5));
  const sizes = (xml) => (xml.match(/sz="\d+"/g) || []).map((t) => Number(t.match(/\d+/)[0]));
  return { file, names, slides, notes, masters, shapes, textsOf, sizes, charts: names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n)) };
}

function pdfPages(buffer) {
  const raw = buffer.toString('latin1');
  const objects = new Map();
  const re = /(\d+) 0 obj\s([\s\S]*?)endobj/g;
  let m;
  while ((m = re.exec(raw))) objects.set(Number(m[1]), m[2]);
  const pages = [];
  for (const body of objects.values()) {
    if (!/\/Type \/Page\b(?!s)/.test(body)) continue;
    const ref = body.match(/\/Contents (\d+) 0 R/);
    const obj = ref ? objects.get(Number(ref[1])) : '';
    const at = obj.indexOf('stream\n');
    const end = obj.lastIndexOf('\nendstream');
    let content = '';
    if (at >= 0 && end > at) {
      const bytes = Buffer.from(obj.slice(at + 7, end), 'latin1');
      try { content = zlib.inflateSync(bytes).toString('latin1'); } catch { content = bytes.toString('latin1'); }
    }
    const text = (content.match(/\[[^\]]*\]\s*TJ/g) || []).map((tj) => (tj.match(/<[0-9a-fA-F]+>/g) || []).map((h) => Buffer.from(h.slice(1, -1), 'hex').toString('latin1')).join('')).join('\n');
    pages.push({ text, images: (content.match(/\/I\d+ Do/g) || []).length });
  }
  return pages;
}

const ORDERS = { headers: ['Month', 'Work orders'], rows: [['January', '112'], ['February', '98'], ['March', '131']] };
const ORDER_LINES = 'Work orders by month:\nMonth | Work orders\nJanuary | 112\nFebruary | 98\nMarch | 131';

describe('a table written as pipe lines becomes a real table (#179, #154)', () => {
  it('Word: the lines above a section table that repeat it are left out, the table appears once with a header row', async () => {
    const d = await word({ title: 'Work orders', sections: [{ heading: 'Summary', body: ORDER_LINES, table: ORDERS }] });
    expect(d.count(/<w:tbl>/g)).toBe(1);
    expect(d.count(/<w:tblHeader\/>/g)).toBe(1);
    expect(d.texts.filter((t) => t === '112')).toHaveLength(1);
    expect(d.texts.filter((t) => t === 'Work orders')).toHaveLength(2);
    expect(d.texts.some((t) => t.includes('|'))).toBe(false);
    expect(d.texts).toContain('Work orders by month:');
  });

  it('Word: one header line of the table left in the text is dropped too, other text stays', async () => {
    const d = await word({ sections: [{ heading: 'Summary', body: 'Month | Work orders\nThree months are shown.', table: ORDERS }] });
    expect(d.count(/<w:tbl>/g)).toBe(1);
    expect(d.texts.some((t) => t.includes('|'))).toBe(false);
    expect(d.texts).toContain('Three months are shown.');
  });

  it('Word: pipe lines with no table field become a table, with or without the dashes line', async () => {
    const plain = await word({ sections: [{ heading: 'Summary', body: ORDER_LINES }] });
    const dashed = await word({ sections: [{ heading: 'Summary', body: 'Month | Work orders\n---|---\nJanuary | 112' }] });
    for (const d of [plain, dashed]) {
      expect(d.count(/<w:tbl>/g)).toBe(1);
      expect(d.count(/<w:tblHeader\/>/g)).toBe(1);
      expect(d.texts.some((t) => t.includes('|'))).toBe(false);
    }
    expect(plain.count(/<w:tr>|<w:tr /g)).toBe(4);
  });

  it('two lines of prose with a pipe stay text; two lines fenced with pipes, or three lines, are a table', async () => {
    const prose = await word({ sections: [{ heading: 'Choice', body: 'Option A | Option B\nPlan X | Plan Y' }] });
    expect(prose.count(/<w:tbl>/g)).toBe(0);
    expect(prose.texts).toEqual(expect.arrayContaining(['Option A | Option B', 'Plan X | Plan Y']));
    const fenced = await word({ sections: [{ heading: 'Sites', body: '| Site | Open |\n| North | 4 |' }] });
    expect(fenced.count(/<w:tbl>/g)).toBe(1);
    const three = await word({ sections: [{ heading: 'Sites', body: 'Site | Open\nNorth | 4\nSouth | 9' }] });
    expect(three.count(/<w:tbl>/g)).toBe(1);
  });

  it('Word: a different table in the text is kept beside the section table, and one line with a pipe stays text', async () => {
    const d = await word({ sections: [{ heading: 'Summary', body: 'Site | Open\nNorth | 4\nSouth | 9\n\nUse A | B as the separator.', table: ORDERS }] });
    expect(d.count(/<w:tbl>/g)).toBe(2);
    expect(d.texts).toContain('Use A | B as the separator.');
  });

  it('PDF: the same text draws one table, no pipe lines', async () => {
    const f = await generateFile({ type: 'pdf', title: 'Work orders', sections: [{ heading: 'Summary', body: ORDER_LINES, table: ORDERS }] });
    const [page] = pdfPages(f.buffer);
    expect(page.text).not.toContain('|');
    expect(page.text.split('\n').filter((t) => t === '112')).toHaveLength(1);
    expect(page.text).toContain('Work orders by month:');
  });

  it('PowerPoint: a table in the slide text is a real table, not bullets', async () => {
    const d = await deck({ title: 'Work orders', slides: [{ title: 'By month', body: ORDER_LINES }, { title: 'Both', body: ORDER_LINES, table: ORDERS }] });
    expect(d.slides).toHaveLength(3);
    for (const xml of d.slides.slice(1)) {
      expect((xml.match(/<a:tbl>/g) || [])).toHaveLength(1);
      expect(d.textsOf(xml).some((t) => t.includes('|'))).toBe(false);
      expect(d.textsOf(xml)).toContain('Work orders by month:');
      expect(d.textsOf(xml).filter((t) => t === '112')).toHaveLength(1);
    }
  });

  it('PowerPoint: a second table in the slide text gets its own slide, nothing is dropped', async () => {
    const d = await deck({ slides: [{ title: 'Two tables', body: 'Site | Open\nNorth | 4\nSouth | 9', table: ORDERS }] });
    expect(d.slides).toHaveLength(2);
    expect(d.textsOf(d.slides[0])).toContain('January');
    expect(d.textsOf(d.slides[1])).toContain('Two tables (continued)');
    expect(d.textsOf(d.slides[1])).toContain('North');
  });
});

describe('a PDF title page and page count (#180)', () => {
  const IMAGE = [{ buffer: png(40, 30), mime: 'image/png' }];
  const REPORT = { type: 'pdf', filename: 'site-report.pdf', title: 'Site report', sections: [{ heading: 'Photo', body: 'The site this morning.', image: { index: 0 } }] };

  it('"titlePage" puts the title on its own page, the content starts on page 2', async () => {
    const f = await generateFile({ ...REPORT, subtitle: 'December', titlePage: true, pages: 2 }, IMAGE);
    const pages = pdfPages(f.buffer);
    expect(pages).toHaveLength(2);
    expect(pages[0].text).toBe('Site report\nDecember');
    expect(pages[0].images).toBe(0);
    expect(pages[1].text).toContain('Photo');
    expect(pages[1].images).toBe(1);
    expect(madeNote(f.buffer)).toBe('');
  });

  it('without it the file is one page, as before', async () => {
    const pages = pdfPages((await generateFile(REPORT, IMAGE)).buffer);
    expect(pages).toHaveLength(1);
    expect(pages[0].text).toContain('Site report');
    expect(pages[0].images).toBe(1);
  });

  it('a page count that the content reaches with smaller text is met', async () => {
    const body = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the report.`).join('\n');
    const free = await generateFile({ type: 'pdf', title: 'Long', sections: [{ heading: 'All', body }] });
    const fitted = await generateFile({ type: 'pdf', title: 'Long', pages: 1, sections: [{ heading: 'All', body }] });
    expect(pdfPages(free.buffer)).toHaveLength(2);
    expect(pdfPages(fitted.buffer)).toHaveLength(1);
    expect(pdfPages(fitted.buffer)[0].text).toContain('Line 40 of the report.');
    expect(madeNote(fitted.buffer)).toBe('');
  });

  it('a page count that cannot be met is said, with the real count', async () => {
    const body = Array.from({ length: 200 }, (_, i) => `Line ${i + 1} of the report.`).join('\n');
    const long = await generateFile({ type: 'pdf', title: 'Long', pages: 1, sections: [{ heading: 'All', body }] });
    const n = pdfPages(long.buffer).length;
    expect(n).toBeGreaterThan(1);
    expect(pdfPages(long.buffer).map((p) => p.text).join('\n')).toContain('Line 200 of the report.');
    expect(madeNote(long.buffer)).toBe(`The PDF has ${n} pages, not the 1 asked for: the content does not fit on 1 page, even with smaller text.`);
    const short = await generateFile({ ...REPORT, pages: 3 }, IMAGE);
    expect(madeNote(short.buffer)).toBe('The PDF has 1 page, not the 3 asked for: the content fills only 1 page.');
    const titled = await generateFile({ ...REPORT, titlePage: true, pages: 1 }, IMAGE);
    expect(madeNote(titled.buffer)).toBe('The PDF has 2 pages, not the 1 asked for: the content does not fit on 1 page, even with smaller text, and the title page takes one.');
  });

  it('Word: the title page ends with a page break, and a page count is said to be unchecked', async () => {
    const d = await word({ title: 'Site report', titlePage: true, pages: 2, sections: [{ heading: 'Photo', body: 'Text' }] });
    expect(d.count(/<w:br w:type="page"\/>/g)).toBe(1);
    expect(d.xml.indexOf('<w:br w:type="page"/>')).toBeLessThan(d.xml.indexOf('Photo'));
    expect(madeNote(d.file.buffer)).toBe('Word sets the page count when it opens the file, so the 2 pages asked for could not be checked here.');
    expect(madeNote((await word({ title: 'T', sections: [{ body: 'x' }] })).file.buffer)).toBe('');
  });

  it('the route adds that sentence to the answer, and the model is told when to say a page count', () => {
    const ai = read('routes/ai.js');
    expect(ai).toContain('const _madeNote = fileSpecGuard.madeNote(buffer);');
    expect(ai).toContain('fullResponse += `\\n\\n${_madeNote}`;');
    const { __prompt } = require_(path.resolve(SERVER, 'actionEngine.js'));
    for (const p of [__prompt.COMBINED_SYSTEM_PROMPT, __prompt.COMBINED_SYSTEM_PROMPT_LOOKUPS]) {
      expect(p).toContain('"titlePage":true (the title on its own page)');
      expect(p).toContain('Say a page count in your reply only when you set "pages".');
      expect(p).toContain('A table goes in "table", never as lines of text in "body".');
    }
  });
});

describe('Word layout fields', () => {
  it('heading levels are real heading styles', async () => {
    const d = await word({ title: 'T', sections: [{ heading: 'One', body: 'a' }, { heading: 'Two', level: 2, body: 'b' }, { heading: 'Three', level: 3, body: 'c' }, { heading: 'Odd', level: 9, body: 'd' }] });
    expect(d.count(/<w:pStyle w:val="Heading1"\/>/g)).toBe(2);
    expect(d.count(/<w:pStyle w:val="Heading2"\/>/g)).toBe(1);
    expect(d.count(/<w:pStyle w:val="Heading3"\/>/g)).toBe(1);
  });

  it('bullets and numbered lists are real lists, each numbered list starts again at 1', async () => {
    const d = await word({ sections: [
      { heading: 'A', bullets: ['one', { text: 'two', level: 1 }], numbered: ['first', 'second', { text: 'detail', level: 1 }] },
      { heading: 'B', numbered: ['again'] },
    ] });
    expect(d.count(/<w:numPr>/g)).toBe(6);
    expect(d.count(/<w:ilvl w:val="1"\/>/g)).toBe(2);
    const ids = [...d.xml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(3);
    const numbering = await d.part('word/numbering.xml');
    expect(numbering).toContain('<w:numFmt w:val="decimal"/>');
    expect(d.texts).toEqual(expect.arrayContaining(['one', 'two', 'first', 'second', 'detail', 'again']));
    expect(d.texts.some((t) => /^\d+\./.test(t))).toBe(false);
  });

  it('a table of contents is a Word field over the headings', async () => {
    const d = await word({ title: 'T', toc: true, sections: [{ heading: 'One', body: 'a' }, { heading: 'Two', level: 2, body: 'b' }] });
    expect(d.xml).toMatch(/<w:instrText[^>]*>TOC [^<]*\\o &quot;1-3&quot;/);
    expect(d.xml).toContain('<w:sdt>');
    expect(await d.part('word/settings.xml')).not.toContain('updateFields');
    expect(d.xml).not.toContain('w:dirty="true"');
    expect(d.texts).toEqual(expect.arrayContaining(['One', 'Two']));
    expect(d.count(/<w:pStyle w:val="TOC2"\/>/g)).toBe(1);
    const none = await word({ title: 'T', toc: true, sections: [{ body: 'no headings' }] });
    expect(none.xml).not.toContain('TOC ');
  });

  it('callout and quote are shaded or ruled paragraphs of text', async () => {
    const d = await word({ sections: [{ heading: 'A', callout: { title: 'Note', text: 'Check the valve' }, quote: { text: 'It held all winter', by: 'Site lead' } }] });
    expect(d.xml).toContain('<w:shd w:fill="EEF3F8" w:color="auto" w:val="clear"/>');
    expect(d.xml).toContain('<w:left w:val="single" w:color="2F5D8A" w:sz="18" w:space="8"/>');
    expect(d.xml).toContain('<w:left w:val="single" w:color="BBBBBB" w:sz="12" w:space="10"/>');
    expect(d.texts).toEqual(expect.arrayContaining(['Note', 'Check the valve', 'It held all winter', 'Site lead']));
    expect(d.count(/<w:tbl>/g)).toBe(0);
    expect(d.names.some((n) => n.startsWith('word/media/'))).toBe(false);
    const plain = await word({ sections: [{ heading: 'A', callout: 'Just text' }] });
    expect(plain.texts).toContain('Just text');
  });

  it('key figures are a row of cells, four to a row', async () => {
    const d = await word({ sections: [{ heading: 'A', figures: [{ value: '42%', label: 'On time' }, { value: '7', label: 'Sites' }, { value: '3' }, { value: '9' }, { value: '11', label: 'Late' }] }] });
    expect(d.count(/<w:tbl>/g)).toBe(2);
    expect(d.count(/<w:tc>/g)).toBe(5);
    expect(d.texts).toEqual(expect.arrayContaining(['42%', 'On time', '7', 'Sites', '11', 'Late']));
    expect(d.xml).toContain('<w:sz w:val="44"/>');
  });

  it('header, footer and page numbers are real header and footer parts', async () => {
    const d = await word({ title: 'T', titlePage: true, header: 'Internal', footer: 'Operations', pageNumbers: true, sections: [{ heading: 'A', body: 'b' }] });
    const headers = (await Promise.all(d.names.filter((n) => /^word\/header\d+\.xml$/.test(n)).map(d.part))).join('\n');
    const footers = (await Promise.all(d.names.filter((n) => /^word\/footer\d+\.xml$/.test(n)).map(d.part))).join('\n');
    expect(headers).toContain('Internal');
    expect(footers).toContain('Operations');
    expect(footers).toMatch(/<w:instrText[^>]*>PAGE</);
    expect(footers).toMatch(/<w:instrText[^>]*>NUMPAGES</);
    expect(d.xml).toContain('<w:headerReference');
    expect(d.xml).toContain('<w:footerReference');
    expect(d.xml).toContain('<w:titlePg');
    const bare = await word({ title: 'T', sections: [{ heading: 'A', body: 'b' }] });
    expect(bare.xml).not.toContain('<w:headerReference');
    expect(bare.names.some((n) => /^word\/(header|footer)\d+\.xml$/.test(n))).toBe(false);
  });

  it('a landscape section is its own page section', async () => {
    const d = await word({ title: 'T', sections: [{ heading: 'A', body: 'a' }, { heading: 'Wide', landscape: true, table: ORDERS }, { heading: 'After', body: 'c' }] });
    expect(d.count(/<w:sectPr/g)).toBe(3);
    expect(d.count(/w:orient="landscape"/g)).toBe(1);
    expect(d.xml.indexOf('Wide')).toBeLessThan(d.xml.indexOf('w:orient="landscape"'));
    expect(d.xml.indexOf('w:orient="landscape"')).toBeLessThan(d.xml.indexOf('After'));
  });

  it('a table takes column widths and a header colour', async () => {
    const d = await word({ sections: [{ heading: 'A', table: { ...ORDERS, widths: [3, 1], headerFill: '#2f5d8a' } }] });
    expect(d.count(/<w:tcW w:type="pct" w:w="75%"\/>/g)).toBe(4);
    expect(d.count(/<w:tcW w:type="pct" w:w="25%"\/>/g)).toBe(4);
    expect(d.xml).toContain('<w:gridCol w:w="6750"/>');
    expect(d.count(/<w:shd w:fill="2F5D8A"\/>/g)).toBe(2);
    expect(d.xml).toContain('<w:color w:val="FFFFFF"/>');
    const wrong = await word({ sections: [{ heading: 'A', table: { ...ORDERS, widths: [3, 1, 1], headerFill: 'blue' } }] });
    expect(wrong.xml).not.toContain('w:type="pct" w:w="60%"');
    expect(wrong.count(/<w:shd w:fill="EEF0F4"\/>/g)).toBe(2);
  });

  it('the same fields are drawn in a PDF and written in a Markdown file, so no content is lost', async () => {
    const sections = [{ heading: 'A', level: 2, bullets: ['one'], numbered: ['first', 'second'], callout: { title: 'Note', text: 'Check the valve' }, quote: { text: 'It held', by: 'Site lead' }, figures: [{ value: '42%', label: 'On time' }], table: { ...ORDERS, widths: [3, 1], headerFill: '2F5D8A' } }];
    const pdf = await generateFile({ type: 'pdf', title: 'T', header: 'Internal', footer: 'Operations', pageNumbers: true, sections });
    const [page] = pdfPages(pdf.buffer);
    for (const t of ['one', 'first', 'second', 'Note', 'Check the valve', 'It held', 'Site lead', '42%', 'On time', 'January', 'Internal', 'Operations', 'Page 1 of 1']) expect(page.text).toContain(t);
    const md = (await generateFile({ type: 'md', title: 'T', sections })).buffer.toString('utf8');
    for (const t of ['- one', '1. first', '> **Note**', '> Check the valve', '> It held', '> Site lead', '- **42%** On time', '| January | 112 |']) expect(md).toContain(t);
  });
});

describe('PowerPoint layouts', () => {
  const IMAGE = [{ buffer: png(60, 40), mime: 'image/png' }];

  it('two columns: a text box per column, with column titles', async () => {
    const d = await deck({ title: 'Deck', slides: [{ title: 'Before and after', layout: 'two-columns', leftTitle: 'Before', rightTitle: 'After', left: ['Manual log', 'Weekly report'], right: ['Live board', 'Daily report'], notes: 'Stress the daily report' }] });
    const xml = d.slides[1];
    expect(d.shapes(xml)).toBe(6);
    expect(d.textsOf(xml)).toEqual(expect.arrayContaining(['Before and after', 'Before', 'Manual log', 'Weekly report', 'After', 'Live board', 'Daily report']));
    const xs = [...xml.matchAll(/<a:off x="(\d+)"/g)].map((m) => Number(m[1]));
    expect(xs.filter((x) => x === Math.round(0.6 * 914400))).toHaveLength(3);
    expect(xs.filter((x) => x > 6.5 * 914400 && x < 7 * 914400)).toHaveLength(2);
    expect(d.notes[1]).toContain('Stress the daily report');
    expect(xml).not.toContain('<p:pic>');
  });

  it('big number: the figure and its label are text, sized large, with the points below', async () => {
    const d = await deck({ title: 'Deck', slides: [{ title: 'On time', layout: 'big-number', number: '94%', label: 'of work orders closed on time', bullets: ['Up from 88%'] }] });
    const xml = d.slides[1];
    expect(d.textsOf(xml)).toEqual(expect.arrayContaining(['94%', 'of work orders closed on time', 'Up from 88%']));
    expect(Math.max(...d.sizes(xml))).toBeGreaterThanOrEqual(6000);
    expect(d.shapes(xml)).toBe(5);
    expect(xml).not.toContain('<p:pic>');
  });

  it('picture: the image fills the slide width, caption and points under it', async () => {
    const d = await deck({ title: 'Deck', slides: [{ title: 'Site', layout: 'picture', bullets: ['North gate'], image: { index: 0, caption: 'Taken this morning' } }] }, IMAGE);
    const xml = d.slides[1];
    expect((xml.match(/<p:pic>/g) || [])).toHaveLength(1);
    expect(d.textsOf(xml)).toEqual(expect.arrayContaining(['Site', 'Taken this morning', 'North gate']));
    const picY = Number(xml.match(/<p:pic>[\s\S]*?<a:off x="\d+" y="(\d+)"/)[1]);
    const textY = Number(xml.slice(xml.lastIndexOf('<p:sp>')).match(/<a:off x="\d+" y="(\d+)"/)[1]);
    expect(textY).toBeGreaterThan(picY);
  });

  it('table and chart layouts stay a native table and a native chart, text under them', async () => {
    const d = await deck({ title: 'Deck', slides: [
      { title: 'Orders', layout: 'table', bullets: ['March is the peak'], table: ORDERS },
      { title: 'Trend', layout: 'chart', bullets: ['Rising'], chart: { type: 'line', labels: ['Jan', 'Feb', 'Mar'], series: [{ name: 'Orders', values: [112, 98, 131] }] } },
    ] });
    expect(d.slides[1]).toContain('<a:tbl>');
    expect(d.textsOf(d.slides[1])).toContain('March is the peak');
    expect(d.slides[2]).toContain('<p:graphicFrame>');
    expect(d.charts).toHaveLength(1);
    expect(d.names.some((n) => /^ppt\/embeddings\/.+\.xlsx$/.test(n))).toBe(true);
    expect(d.textsOf(d.slides[2])).toContain('Rising');
    const frameW = Number(d.slides[2].match(/<p:graphicFrame>[\s\S]*?<a:ext cx="(\d+)"/)[1]);
    const side = await deck({ title: 'Deck', slides: [{ title: 'Trend', bullets: ['Rising'], chart: { type: 'line', labels: ['Jan', 'Feb'], series: [{ name: 'Orders', values: [112, 98] }] } }] });
    expect(frameW).toBeGreaterThan(Number(side.slides[1].match(/<p:graphicFrame>[\s\S]*?<a:ext cx="(\d+)"/)[1]));
  });

  it('title, section and closing slides and speaker notes work as before; an unknown layout is an ordinary slide', async () => {
    const d = await deck({ title: 'Deck', slides: [{ title: 'Part one', layout: 'Section', notes: 'Pause here' }, { title: 'Points', layout: 'bullets', bullets: ['a', 'b'] }, { title: 'Odd', layout: 'mosaic', bullets: ['still here'] }, { title: 'Thanks', layout: 'closing' }] });
    expect(d.slides).toHaveLength(5);
    expect(d.notes[1]).toContain('Pause here');
    expect(d.textsOf(d.slides[3])).toEqual(expect.arrayContaining(['Odd', 'still here']));
    expect(d.shapes(d.slides[3])).toBe(d.shapes(d.slides[2]));
  });

  it('text is sized to its box: many long points get a smaller size, inside the same margins', async () => {
    const long = Array.from({ length: 12 }, (_, i) => `Point ${i + 1}: a long line of text that explains one finding of the review in full detail for the reader`);
    const d = await deck({ title: 'Deck', slides: [{ title: 'Short', layout: 'two-columns', left: ['a'], right: ['b'] }, { title: 'Long', layout: 'two-columns', left: long, right: long }] });
    const body = (xml) => Math.min(...d.sizes(xml).filter((n) => n > 1000));
    expect(body(d.slides[2])).toBeLessThan(body(d.slides[1]));
    for (const xml of d.slides.slice(1)) {
      const xs = [...xml.matchAll(/<p:sp>[\s\S]*?<a:off x="(\d+)" y="\d+"\/><a:ext cx="(\d+)"/g)].map((m) => [Number(m[1]), Number(m[1]) + Number(m[2])]);
      expect(Math.min(...xs.map((x) => x[0]))).toBe(Math.round(0.6 * 914400));
      expect(Math.max(...xs.map((x) => x[1]))).toBeLessThanOrEqual(Math.round((13.333 - 0.6) * 914400) + 2);
    }
  });

  it('a theme given once colours and fonts the whole deck', async () => {
    const d = await deck({ title: 'Deck', theme: { colors: { accent: '#c8102e', text: '111111', background: 'nope' }, fonts: { heading: 'Georgia', body: '<script>' } }, slides: [{ title: 'Part', layout: 'section' }, { title: 'Orders', table: ORDERS }, { title: 'N', layout: 'big-number', number: '7' }] });
    expect(d.masters).toContain('C8102E');
    expect(d.slides[2]).toContain('C8102E');
    expect(d.slides[3]).toContain('C8102E');
    expect(d.slides[2]).toContain('Georgia');
    expect(d.slides[2]).toContain('111111');
    expect(d.slides[2]).toContain('Calibri');
    expect(d.slides[2]).not.toContain('script');
    const plain = await deck({ title: 'Deck', slides: [{ title: 'Orders', table: ORDERS }] });
    expect(plain.slides[1]).toContain('2F5D8A');
    expect(plain.slides[1]).not.toContain('C8102E');
  });
});

describe('the spec guard and the new fields', () => {
  it('keeps valid values, drops invalid ones, leaves unknown fields alone and never throws', () => {
    const spec = {
      type: 'docx', title: 'T', toc: 'yes', titlePage: true, pageNumbers: 'true', header: 7, footer: '  Ops  ', pages: '2', shiny: { a: 1 },
      theme: { colors: { accent: '#c8102e', text: 'red' }, fonts: { heading: 'Georgia', body: 42 } },
      sections: [{ heading: 'A', level: '2', bullets: ['x'], numbered: 'one\n\ntwo', callout: { text: ' note ' }, quote: { by: 'Me' }, figures: [{ value: 42, label: 'n' }, { label: 'no value' }, '7'], landscape: 'no', table: { headers: ['a', 'b'], rows: [['1', '2']], widths: [1, 'x'], headerFill: 'navy' }, extra: true }, 'not a section'],
      slides: [{ title: 'S', layout: 'Two Columns', left: ['a', { text: 'b', level: 5 }, 3], right: 'one\ntwo', number: 42, label: ['x'], sparkle: 1 }, { layout: 'mosaic' }, null],
    };
    const out = Guard.cleanSpec(spec);
    expect(out).toMatchObject({ titlePage: true, pageNumbers: true, footer: 'Ops', pages: 2, shiny: { a: 1 }, theme: { colors: { accent: 'C8102E' }, fonts: { heading: 'Georgia' } } });
    expect('toc' in out).toBe(false);
    expect('header' in out).toBe(false);
    expect(out.theme.colors.text).toBeUndefined();
    expect(out.theme.fonts.body).toBeUndefined();
    expect(out.sections[0]).toEqual({ heading: 'A', level: 2, bullets: ['x'], numbered: ['one', 'two'], callout: 'note', quote: { text: '', by: 'Me' }, figures: [{ value: '42', label: 'n' }, { value: '7', label: '' }], table: { headers: ['a', 'b'], rows: [['1', '2']] }, extra: true });
    expect(out.sections[1]).toBe('not a section');
    expect(out.slides[0]).toEqual({ title: 'S', layout: 'two-columns', left: ['a', { text: 'b', level: 2 }, '3'], right: 'one\ntwo', number: '42', sparkle: 1 });
    expect(out.slides[1]).toEqual({});
    expect(out.slides[2]).toBeNull();
    expect(spec.sections[0].level).toBe('2');
    for (const v of [null, undefined, 'text', 7, []]) expect(Guard.cleanSpec(v)).toBe(v);
    expect(Guard.SLIDE_LAYOUTS).toEqual(['title', 'section', 'bullets', 'two-columns', 'picture', 'big-number', 'table', 'chart', 'diagram', 'closing']);
  });

  it('a spec with bad values still makes its file, and layout switches are not counted as content', async () => {
    const bad = { title: 'T', toc: 5, pages: -1, header: {}, sections: [{ heading: 'A', level: 'x', body: 'text', numbered: 7, callout: [], quote: 3, figures: 'n', landscape: 1, table: { headers: ['a'], rows: [['1']], widths: 'wide', headerFill: 9 } }] };
    const d = await word(bad);
    expect(d.texts).toEqual(expect.arrayContaining(['T', 'A', 'text', '3']));
    expect(d.count(/<w:tbl>/g)).toBe(1);
    expect(madeNote(d.file.buffer)).toBe('');
    const p = await deck({ title: 'T', theme: 'dark', slides: [{ title: 'S', layout: 'two-columns', left: 9, right: {} , bullets: ['kept'] }, { title: 'N', layout: 'big-number', number: {}, bullets: ['kept too'] }] });
    expect(p.slides).toHaveLength(3);
    expect(p.textsOf(p.slides[1])).toContain('kept');
    expect(p.textsOf(p.slides[2])).toContain('kept too');
    expect(Guard.contentSize({ type: 'docx', toc: true, titlePage: true, pageNumbers: true, pages: 2, theme: { colors: { accent: 'C8102E' } }, sections: [{ level: 2, landscape: true, table: { widths: [1, 2], headerFill: '2F5D8A' } }] })).toBe(0);
    expect(Guard.contentSize({ type: 'docx', sections: [{ numbered: ['one'], callout: 'two', figures: [{ value: '3', label: 'x' }] }] })).toBeGreaterThan(0);
  });
});

describe('a spec with none of the new fields builds what it built before', () => {
  const OLD_BODY = 'Para **bold**\n- a\n- b\n1. x\n2. y\n## Sub\n| A | B |\n|---|---|\n| 1 | 2 |\n\nlone | pipe line';

  it('Word: one page section, the same paragraphs, table and styles, no list numbering, header or contents', async () => {
    const d = await word({ title: 'Report', sections: [{ heading: 'One', body: OLD_BODY }, { heading: 'Two', table: { headers: ['A', 'B'], rows: [['1', '2']] } }, { body: 'no heading' }] });
    expect(d.blocks.join(' ')).toBe([
      '<w:p>', '<w:pStyle w:val="Title"/>',
      '<w:p>', '<w:pStyle w:val="Heading1"/>',
      '<w:p>',
      '<w:p>', '<w:pStyle w:val="ListParagraph"/>',
      '<w:p>', '<w:pStyle w:val="ListParagraph"/>',
      '<w:p>', '<w:p>', '<w:p>',
      '<w:tbl>', '<w:p>', '<w:p>', '<w:p>', '<w:p>', '</w:tbl>',
      '<w:p>', '<w:p>',
      '<w:p>', '<w:pStyle w:val="Heading1"/>',
      '<w:tbl>', '<w:p>', '<w:p>', '<w:p>', '<w:p>', '</w:tbl>',
      '<w:p>',
    ].join(' '));
    expect(d.texts).toContain('1.  ');
    expect(d.texts).toContain('lone | pipe line');
    expect(d.count(/<w:sectPr/g)).toBe(1);
    expect(d.xml).not.toContain('landscape');
    expect(d.xml).not.toContain('<w:br w:type="page"/>');
    expect(d.xml).not.toContain('TOC ');
    expect(d.xml).not.toContain('<w:tcW');
    expect(d.count(/<w:shd w:fill="EEF0F4"\/>/g)).toBe(4);
    expect(await d.part('word/numbering.xml')).not.toContain('decimal');
    expect(await d.part('word/settings.xml')).not.toContain('updateFields');
    expect(d.names.some((n) => /^word\/(header|footer)\d+\.xml$/.test(n))).toBe(false);
  });

  it('PDF: one page, the same lines of text in the same order', async () => {
    const pages = pdfPages((await generateFile({ type: 'pdf', title: 'Report', sections: [{ heading: 'One', body: OLD_BODY }, { heading: 'Two', table: { headers: ['A', 'B'], rows: [['1', '2']] } }] })).buffer);
    expect(pages).toHaveLength(1);
    expect(pages[0].text.split('\n').filter((t) => t.trim())).toEqual(['Report', 'One', 'Para ', 'bold', '\x95  ', 'a', '\x95  ', 'b', '1.  ', 'x', '2.  ', 'y', 'Sub', 'A', 'B', '1', '2', 'lone | pipe line', 'Two', 'A', 'B', '1', '2']);
  });

  it('PowerPoint: the same slides, shapes, table and chart', async () => {
    const d = await deck({ title: 'Q3', subtitle: 'Board', slides: [
      { title: 'Agenda', layout: 'section' },
      { title: 'Highlights', bullets: ['a **b**', { text: 'c', level: 1 }], notes: 'n' },
      { title: 'Revenue', body: 'Grew', chart: { type: 'bar', labels: ['a', 'b'], series: [{ name: 's', values: [1, 2] }] } },
      { title: 'Accounts', table: { headers: ['A', 'B'], rows: [['1', '2']] } },
      { title: 'End', layout: 'closing' },
    ] });
    expect(d.slides.map(d.shapes)).toEqual([2, 2, 3, 3, 2, 1]);
    expect(d.slides.map((x) => (x.match(/<p:graphicFrame>/g) || []).length)).toEqual([0, 0, 0, 1, 1, 0]);
    expect(d.sizes(d.slides[2])).toEqual(expect.arrayContaining([2800, 1800]));
    expect(d.slides[3]).toContain(`<a:off x="${Math.round(0.6 * 914400)}"`);
    expect(d.slides[4]).toContain('2F5D8A');
    expect(d.charts).toHaveLength(1);
  });
});
