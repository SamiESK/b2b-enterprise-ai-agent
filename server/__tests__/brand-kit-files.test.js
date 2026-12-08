import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const { brandKitDb, png, jpeg } = require('./fixtures/brandKitDb');
const { generateFile } = require('../fileGenerator');
const JSZip = require('jszip');

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const LOGO = png(240, 80);
const KIT = { primary: '1A4F8B', accent: 'B8451F', headingFont: 'Georgia', bodyFont: 'Verdana', headingFamily: 'serif', bodyFamily: 'sans', footer: 'Northfield Supplies, internal', logo: { buffer: LOGO, mime: 'image/png' }, logoOnEverySlide: false };

const paths = { db: require.resolve('../db'), kit: require.resolve('../companyBrandKit') };
const saved = {};
let db, K;

beforeAll(() => {
  db = brandKitDb();
  for (const p of Object.values(paths)) saved[p] = require.cache[p];
  require.cache[paths.db] = { id: paths.db, filename: paths.db, loaded: true, exports: { pool: { query: (...a) => db.query(...a) } } };
  delete require.cache[paths.kit];
  K = require('../companyBrandKit');
});

afterAll(() => {
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

afterEach(() => { vi.useRealTimers(); });

async function unzip(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files).filter((n) => !n.endsWith('/'));
  const part = (n) => (zip.file(n) ? zip.file(n).async('string') : Promise.resolve(''));
  const bytes = (n) => zip.file(n).async('nodebuffer');
  return { names, part, bytes };
}

function pdf(buffer) {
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
      const b = Buffer.from(obj.slice(at + 7, end), 'latin1');
      try { content = zlib.inflateSync(b).toString('latin1'); } catch { content = b.toString('latin1'); }
    }
    const text = (content.match(/\[[^\]]*\]\s*TJ/g) || []).map((tj) => (tj.match(/<[0-9a-fA-F]+>/g) || []).map((h) => Buffer.from(h.slice(1, -1), 'hex').toString('latin1')).join('')).join('\n');
    pages.push({ text, content, drawn: (content.match(/\/I\d+ Do/g) || []).length });
  }
  const images = [...objects.values()].filter((b) => /\/Subtype \/Image/.test(b)).length;
  const fonts = [...new Set((raw.match(/\/BaseFont \/[A-Za-z-]+/g) || []).map((f) => f.slice(11)))].sort();
  return { pages, images, fonts };
}

const REPORT = {
  title: 'Quarterly review',
  sections: [
    { heading: 'Summary', body: 'Sales grew in every region.\n## Detail\nMore text.', figures: [{ value: '42%', label: 'growth' }], callout: { title: 'Note', text: 'Draft figures.' } },
    { heading: 'Next steps', level: 2, body: 'Plan the next quarter.' },
  ],
};
const DECK = { title: 'Quarterly review', slides: [{ title: 'Summary', bullets: ['Sales grew', 'Costs fell'] }, { layout: 'section', title: 'Detail' }, { title: 'Numbers', table: { headers: ['Region', 'Sales'], rows: [['North', '10'], ['South', '12']] } }, { layout: 'closing', title: 'Thank you' }] };
const SHEET = { headers: ['Region', 'Sales'], rows: [['North', 10], ['South', 12]] };

describe('with no brand kit, files are what they were', () => {
  it('a missing, empty or switched-off kit gives the same bytes as no kit at all', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-07T09:00:00Z') });
    const empty = { primary: null, accent: null, headingFont: null, bodyFont: null, footer: '', logo: null, logoOnEverySlide: false };
    for (const spec of [{ type: 'pdf', ...REPORT }, { type: 'docx', ...REPORT }, { type: 'xlsx', ...SHEET }, { type: 'pptx', ...DECK }, { type: 'csv', ...SHEET }, { type: 'md', ...REPORT }]) {
      const plain = await generateFile(spec);
      for (const brandKit of [null, undefined, empty, 'kit', { primary: 'not a colour', headingFont: '<b>' }]) {
        const again = await generateFile(spec, [], { companyId: CO, brandKit });
        expect(again.buffer.equals(plain.buffer), `${spec.type} with ${JSON.stringify(brandKit)}`).toBe(true);
      }
    }
  });

  it('CSV and Markdown stay plain text even with a kit', async () => {
    for (const spec of [{ type: 'csv', ...SHEET }, { type: 'md', ...REPORT }]) {
      const plain = await generateFile(spec);
      const branded = await generateFile(spec, [], { companyId: CO, brandKit: KIT });
      expect(branded.buffer.equals(plain.buffer)).toBe(true);
    }
  });
});

describe('a Word file', () => {
  const word = async (spec, brandKit) => unzip((await generateFile({ type: 'docx', ...spec }, [], { companyId: CO, brandKit })).buffer);

  it('a diagram takes the kit\'s accent, and keeps the default without a kit', async () => {
    const spec = { title: 'Flow', sections: [{ heading: 'Steps', diagram: { kind: 'flow', nodes: [{ id: 'a', label: 'Order' }, { id: 'b', label: 'Ship' }], edges: [{ from: 'a', to: 'b' }] } }] };
    const branded = await (await word(spec, KIT)).part('word/document.xml');
    expect(branded).toContain('B8451F');
    expect(branded).not.toContain('2F5D8A');
    const plain = await (await word(spec)).part('word/document.xml');
    expect(plain).toContain('2F5D8A');
  });

  it('without a kit has the usual heading colours, no logo and no footer', async () => {
    const z = await word(REPORT);
    const styles = await z.part('word/styles.xml');
    expect(styles).toContain('2E74B5');
    expect(styles).not.toContain('1A4F8B');
    expect(z.names.filter((n) => n.startsWith('word/media/'))).toEqual([]);
    expect(z.names.filter((n) => /^word\/footer/.test(n))).toEqual([]);
  });

  it('with a kit has its heading colour and fonts, the logo on the first page and the footer line', async () => {
    const z = await word(REPORT, KIT);
    const styles = await z.part('word/styles.xml');
    const style = (id) => styles.slice(styles.indexOf(`w:styleId="${id}"`), styles.indexOf('</w:style>', styles.indexOf(`w:styleId="${id}"`)));
    for (const id of ['Title', 'Heading1', 'Heading2', 'Heading3']) {
      expect(style(id), id).toContain('<w:color w:val="1A4F8B"/>');
      expect(style(id), id).toContain('w:ascii="Georgia"');
    }
    expect(style('Title')).toContain('<w:sz w:val="56"/>');
    expect(style('Heading1')).toContain('<w:sz w:val="32"/>');
    expect(styles.slice(0, styles.indexOf('</w:docDefaults>'))).toContain('w:ascii="Verdana"');
    const xml = await z.part('word/document.xml');
    expect(xml).toContain('<w:color w:val="B8451F"/>');
    expect(xml).toContain('w:color="B8451F"');
    expect(xml).not.toContain('2F5D8A');
    const detail = xml.slice(xml.lastIndexOf('<w:r>', xml.indexOf('>Detail<')), xml.indexOf('>Detail<'));
    expect(detail).toContain('<w:color w:val="1A4F8B"/>');
    expect(detail).toContain('w:ascii="Georgia"');
    const media = z.names.filter((n) => n.startsWith('word/media/'));
    expect(media).toHaveLength(1);
    expect((await z.bytes(media[0])).equals(LOGO)).toBe(true);
    expect(xml.indexOf('<w:drawing>')).toBeGreaterThan(0);
    expect(xml.indexOf('<w:drawing>')).toBeLessThan(xml.indexOf('Quarterly review'));
    const footers = z.names.filter((n) => /^word\/footer\d*\.xml$/.test(n));
    expect(footers).toHaveLength(1);
    expect(await z.part(footers[0])).toContain('Northfield Supplies, internal');
  });

  it('a footer the file asks for is added to the company line, never in place of it', async () => {
    const z = await word({ ...REPORT, footer: 'Draft 3', pageNumbers: true }, KIT);
    const footer = await z.part(z.names.find((n) => /^word\/footer\d*\.xml$/.test(n)));
    expect(footer).toContain('Draft 3');
    expect(footer).toContain('Northfield Supplies, internal');
    expect(footer).toContain('PAGE');
    expect((footer.match(/<w:p>|<w:p /g) || [])).toHaveLength(2);
  });

  it('a kit with only a colour changes only the colour', async () => {
    const z = await word(REPORT, { primary: '1A4F8B' });
    const styles = await z.part('word/styles.xml');
    expect(styles).toContain('<w:color w:val="1A4F8B"/>');
    expect(styles).not.toContain('w:ascii=');
    expect(z.names.filter((n) => n.startsWith('word/media/'))).toEqual([]);
    expect(z.names.filter((n) => /^word\/footer/.test(n))).toEqual([]);
    expect(await z.part('word/document.xml')).toContain('2F5D8A');
  });
});

describe('a PDF', () => {
  const make = async (spec, brandKit) => pdf((await generateFile({ type: 'pdf', ...spec }, [], { companyId: CO, brandKit })).buffer);

  it('without a kit has black Helvetica headings, no picture and no footer', async () => {
    const p = await make(REPORT);
    expect(p.images).toBe(0);
    expect(p.fonts).toEqual(['Helvetica', 'Helvetica-Bold']);
    expect(p.pages[0].content).not.toContain('0.10196078431372549 0.30980392156862746 0.5450980392156862 scn');
    expect(p.pages.map((x) => x.text).join('\n')).not.toContain('Northfield');
  });

  it('with a kit has the heading colour, the nearest built-in fonts, the logo once on the first page and the footer on every page', async () => {
    const long = { ...REPORT, sections: [...REPORT.sections, { heading: 'Lines', body: Array.from({ length: 90 }, (_, i) => `Line ${i + 1} of the report.`).join('\n') }] };
    const p = await make(long, KIT);
    expect(p.pages.length).toBeGreaterThan(1);
    expect(p.images).toBe(1);
    expect(p.pages.map((x) => x.drawn)).toEqual([1, ...p.pages.slice(1).map(() => 0)]);
    expect(p.fonts).toEqual(['Helvetica', 'Helvetica-Bold', 'Times-Bold']);
    expect(p.pages[0].content).toContain('0.10196078431372549 0.30980392156862746 0.5450980392156862 scn');
    expect(p.pages[0].content).toContain('0.7215686274509804 0.27058823529411763 0.12156862745098039 scn');
    for (const page of p.pages) expect(page.text).toContain('Northfield Supplies, internal');
    expect(p.pages[0].text).toContain('Quarterly review');
    expect(p.pages[p.pages.length - 1].text).toContain('Line 90 of the report.');
  });

  it('a serif body font draws the text in Times, a mono one in Courier', async () => {
    expect((await make(REPORT, { bodyFont: 'Georgia', bodyFamily: 'serif' })).fonts).toEqual(['Times-Bold', 'Times-Roman']);
    expect((await make(REPORT, { bodyFont: 'Courier New', bodyFamily: 'mono' })).fonts).toEqual(['Courier', 'Courier-Bold']);
  });

  it('the file\'s own footer and page numbers stay beside the company line', async () => {
    const p = await make({ ...REPORT, footer: 'Draft 3', pageNumbers: true }, KIT);
    expect(p.pages[0].text).toContain('Draft 3');
    expect(p.pages[0].text).toContain('Page 1 of 1');
    expect(p.pages[0].text).toContain('Northfield Supplies, internal');
  });

  it('a JPEG logo is drawn too', async () => {
    const p = await make(REPORT, { logo: { buffer: jpeg(200, 64), mime: 'image/jpeg' } });
    expect(p.images).toBe(1);
    expect(p.pages[0].drawn).toBe(1);
  });
});

describe('a PowerPoint deck', () => {
  async function deck(spec, brandKit) {
    const z = await unzip((await generateFile({ type: 'pptx', ...spec }, [], { companyId: CO, brandKit })).buffer);
    const byNumber = (re) => z.names.filter((n) => re.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    const slides = await Promise.all(byNumber(/^ppt\/slides\/slide\d+\.xml$/).map((n) => z.part(n)));
    const layoutNames = z.names.filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n));
    const layouts = {};
    for (const n of layoutNames) {
      const xml = await z.part(n);
      const name = (xml.match(/<p:cSld name="([^"]+)"/) || [])[1];
      layouts[name] = { xml, rels: await z.part(n.replace('slideLayouts/', 'slideLayouts/_rels/') + '.rels') };
    }
    const theme = await z.part('ppt/theme/theme1.xml');
    return { ...z, slides, layouts, theme, media: z.names.filter((n) => /^ppt\/media\/.+\.(png|jpe?g)$/i.test(n)) };
  }
  const pics = (l) => (l.xml.match(/<p:pic>/g) || []).length;

  it('without a kit has the neutral colours and no logo', async () => {
    const d = await deck(DECK);
    expect(d.layouts.QM_TITLE.xml).toContain('1F2937');
    expect(d.layouts.QM_SECTION.xml).toContain('2F5D8A');
    expect(['QM_TITLE', 'QM_SECTION', 'QM_CONTENT', 'QM_CLOSING'].map((n) => pics(d.layouts[n]))).toEqual([0, 0, 0, 0]);
    expect(d.slides.join('')).not.toContain('Georgia');
  });

  it('with a kit has its colours and fonts, the logo on the title slide and the footer line', async () => {
    const d = await deck(DECK, KIT);
    expect(d.layouts.QM_TITLE.xml).toContain('<a:srgbClr val="FFFFFF"/>');
    expect(d.layouts.QM_TITLE.xml).not.toContain('1F2937');
    expect(pics(d.layouts.QM_TITLE)).toBe(1);
    expect(pics(d.layouts.QM_CONTENT)).toBe(0);
    expect(pics(d.layouts.QM_SECTION)).toBe(0);
    expect(pics(d.layouts.QM_CLOSING)).toBe(0);
    expect(d.layouts.QM_SECTION.xml).toContain('B8451F');
    expect(d.layouts.QM_CONTENT.xml).toContain('B8451F');
    expect(d.layouts.QM_CONTENT.xml).toContain('Northfield Supplies, internal');
    expect(d.slides[0]).toContain('<a:srgbClr val="1A4F8B"/>');
    expect(d.slides[0]).toContain('typeface="Georgia"');
    expect(d.slides[1]).toContain('typeface="Verdana"');
    expect(d.slides[3]).toContain('1A4F8B');
    expect(d.theme).toContain('Georgia');
    expect(d.slides.join('') + Object.values(d.layouts).map((l) => l.xml).join('')).not.toContain('2F5D8A');
    const logos = [];
    for (const n of d.media) if ((await d.bytes(n)).equals(LOGO)) logos.push(n);
    expect(logos.length).toBeGreaterThanOrEqual(1);
  });

  it('the logo goes small on content slides and on the closing slide when the kit says so', async () => {
    const d = await deck(DECK, { ...KIT, logoOnEverySlide: true });
    expect(pics(d.layouts.QM_TITLE)).toBe(1);
    expect(pics(d.layouts.QM_CONTENT)).toBe(1);
    expect(pics(d.layouts.QM_CLOSING)).toBe(1);
    expect(pics(d.layouts.QM_SECTION)).toBe(0);
    const width = (l) => Number(l.xml.slice(l.xml.indexOf('<p:pic>')).match(/<a:ext cx="(\d+)"/)[1]);
    expect(width(d.layouts.QM_CONTENT)).toBeLessThan(width(d.layouts.QM_TITLE));
    expect(width(d.layouts.QM_TITLE)).toBe(Math.round(2.4 * 914400));
  });

  it('colours the file sets win over the kit; the logo and footer stay', async () => {
    const d = await deck({ ...DECK, theme: { colors: { accent: '0E7490', titleBackground: '111827', titleText: 'F9FAFB' }, fonts: { heading: 'Tahoma' } } }, KIT);
    expect(d.layouts.QM_SECTION.xml).toContain('0E7490');
    expect(d.layouts.QM_SECTION.xml).not.toContain('B8451F');
    expect(d.layouts.QM_TITLE.xml).toContain('111827');
    expect(d.slides[0]).toContain('F9FAFB');
    expect(d.slides[0]).toContain('typeface="Tahoma"');
    expect(d.slides[3]).toContain('1A4F8B');
    expect(pics(d.layouts.QM_TITLE)).toBe(1);
    expect(d.layouts.QM_CONTENT.xml).toContain('Northfield Supplies, internal');
  });

  it('a file cannot take the logo or the footer off through its theme', async () => {
    const d = await deck({ ...DECK, theme: { logo: null, footer: { text: '' }, colors: { accent: '0E7490' } } }, KIT);
    expect(pics(d.layouts.QM_TITLE)).toBe(1);
    expect(d.layouts.QM_CONTENT.xml).toContain('Northfield Supplies, internal');
  });
});

describe('an Excel file', () => {
  const header = async (brandKit) => {
    const z = await unzip((await generateFile({ type: 'xlsx', ...SHEET }, [], { companyId: CO, brandKit })).buffer);
    return z.part('xl/styles.xml');
  };

  it('without a kit keeps its dark header row', async () => {
    const styles = await header();
    expect(styles).toContain('FF1E1E2E');
    expect(styles).not.toContain('FF1A4F8B');
  });

  it('with a kit has the header row in the company colour, with text that reads on it', async () => {
    const styles = await header(KIT);
    expect(styles).toContain('<fgColor rgb="FF1A4F8B"/>');
    expect(styles).toContain('<color rgb="FFFFFFFF"/>');
    expect(styles).not.toContain('FF1E1E2E');
  });
});

describe('whose kit a file gets', () => {
  it('the kit of the company that asked, read from storage; another company gets none of it', async () => {
    await K.set(CO, { primary: '#1A4F8B', footer: 'Northfield Supplies, internal' });
    await K.setLogo(CO, LOGO);
    await K.set(OTHER, { enabled: false, primary: '#5B2A86' });
    const mine = await unzip((await generateFile({ type: 'docx', ...REPORT }, [], { companyId: CO, brandKit: await K.forFiles(CO) })).buffer);
    expect(await mine.part('word/styles.xml')).toContain('1A4F8B');
    expect(mine.names.filter((n) => n.startsWith('word/media/'))).toHaveLength(1);
    expect(await K.forFiles(OTHER)).toBeNull();
    const theirs = await unzip((await generateFile({ type: 'docx', ...REPORT }, [], { companyId: OTHER, brandKit: await K.forFiles(OTHER) })).buffer);
    const styles = await theirs.part('word/styles.xml');
    expect(styles).not.toContain('1A4F8B');
    expect(styles).not.toContain('5B2A86');
    expect(theirs.names.filter((n) => n.startsWith('word/media/') || /^word\/footer/.test(n))).toEqual([]);
  });

  it('the route reads the kit of the signed-in person\'s company and hands it to the builder', () => {
    const AI = read('routes', 'ai.js');
    expect(AI).toContain("const { brandKit: _brandKit, brandMissed: _brandMissed } = await require('../generatedFiles').brandFor(req.company ? req.company.id : null);");
    expect(AI).toContain('const _fileOpts = { companyId: req.company ? req.company.id : null, brandKit: _brandKit };');
    expect(AI).toContain('await generateFile(spec, _fileImages, _fileOpts)');
    expect(AI).toContain('The company brand could not be loaded just now, so this file has the plain look.');
  });

  it('the builder takes the kit as an argument and never reads the database itself', () => {
    const G = read('fileGenerator.js');
    expect(G).toContain("const brand = ['pdf', 'docx', 'xlsx', 'pptx'].includes(type) ? _brandOf(opts.brandKit) : null;");
    expect(G).not.toMatch(/require\(['"]\.\/(db|companyBrandKit|config)['"]\)/);
  });
});
