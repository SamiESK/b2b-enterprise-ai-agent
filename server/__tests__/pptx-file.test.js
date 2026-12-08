import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const { generateFile, PPTX_LIMITS } = require_(path.resolve(SERVER, 'fileGenerator.js'));
const Theme = require_(path.resolve(SERVER, 'pptxTheme.js'));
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

async function open(file) {
  const zip = await JSZip.loadAsync(file.buffer);
  const names = Object.keys(zip.files);
  const slides = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  const text = (n) => zip.file(n).async('string');
  return { zip, names, slides, text, charts: names.filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n)), media: names.filter((n) => /^ppt\/media\//.test(n) && !n.endsWith('/')) };
}

const Q3 = {
  type: 'pptx', filename: 'q3-results', title: 'Q3 results', subtitle: 'Board review',
  slides: [
    { title: 'Agenda', layout: 'section' },
    { title: 'Highlights', bullets: ['Revenue up **18%**', { text: 'Churn 2.1%', level: 1 }], notes: 'Open with the revenue number' },
    { title: 'Revenue by month', body: 'Grew every month', chart: { type: 'bar', title: 'Revenue', labels: ['Jul', 'Aug', 'Sep'], series: [{ name: '2025', values: [1, 2, 3] }, { name: '2026', values: ['1,200', 2.5, 4] }] } },
    { title: 'Mix', chart: { type: 'pie', labels: ['A', 'B'], series: [{ name: 'Share', values: [60, 40] }] } },
    { title: 'Accounts', table: { headers: ['Account', 'Value'], rows: [['North', '10'], ['South', '12']] } },
    { title: 'Thank you', layout: 'closing' },
  ],
};

describe('a PowerPoint file', () => {
  it('is a real .pptx: title slide, one slide per entry, the right type and name', async () => {
    const f = await generateFile(Q3);
    expect(f.filename).toBe('q3-results.pptx');
    expect(f.mime).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    const d = await open(f);
    expect(d.names).toContain('[Content_Types].xml');
    expect(d.names).toContain('ppt/presentation.xml');
    expect(d.slides).toHaveLength(7);
    expect(await d.text(d.slides[0])).toContain('Q3 results');
    expect(await d.text(d.slides[0])).toContain('Board review');
    expect(await d.text(d.slides[2])).toContain('Revenue up ');
    expect(await d.text(d.slides[2])).toMatch(/b="1"[^>]*>(?:<[^>]+>)*18%/);
  });

  it('draws native charts PowerPoint can edit, from the numbers given', async () => {
    const d = await open(await generateFile(Q3));
    expect(d.charts).toHaveLength(2);
    const xml = (await Promise.all(d.charts.map(d.text))).join('\n');
    expect(xml).toContain('<c:barChart>');
    expect(xml).toContain('<c:barDir val="col"/>');
    expect(xml).toContain('<c:pieChart>');
    expect(xml).toContain('<c:v>1200</c:v>');
    expect(d.names.some((n) => /^ppt\/embeddings\/.+\.xlsx$/.test(n))).toBe(true);
    expect(await d.text(d.slides[3])).toContain('graphicFrame');
  });

  it('a chart with no real numbers is not drawn: all zero, empty or placeholder words', async () => {
    const deck = (chart) => ({ type: 'pptx', title: 'Solar', slides: [{ title: 'Growth', bullets: ['Up every year'], chart }] });
    for (const chart of [
      { type: 'bar', title: 'Placeholder Values', labels: ['2020', '2021'], series: [{ name: 'GW', values: [0, 0] }] },
      { type: 'bar', labels: ['2020', '2021'], series: [{ name: 'GW', values: ['TBD', 'n/a'] }] },
      { type: 'bar', labels: ['2020', '2021'], series: [{ name: 'GW', values: [] }] },
    ]) {
      const d = await open(await generateFile(deck(chart)));
      expect(d.charts).toHaveLength(0);
      expect(d.slides).toHaveLength(2);
      expect(await d.text(d.slides[1])).toContain('Up every year');
    }
  });

  it('reads the numbers models write as text, and points given as objects or under "data"', async () => {
    const d = await open(await generateFile({ type: 'pptx', slides: [{ title: 'Capacity', chart: { type: 'bar', labels: ['A', 'B', 'C', 'D', 'E'], series: [
      { name: 'Text', values: ['1,200', '$1.2 billion', '-3.5%', '12k', '5 km'] },
      { name: 'Objects', data: [{ value: 7 }, { y: '8' }, 'x', 9, null] },
    ] } }] }));
    expect(d.charts).toHaveLength(1);
    const xml = await d.text(d.charts[0]);
    for (const v of ['1200', '1200000000', '-3.5', '12000', '5', '7', '8', '9']) expect(xml).toContain(`<c:v>${v}</c:v>`);
  });

  it('reads numbers written with an exponent ("1e6" is a million, not 1)', async () => {
    const d = await open(await generateFile({ type: 'pptx', slides: [{ title: 'Scale', chart: { type: 'bar', labels: ['A', 'B', 'C', 'D'], series: [
      { name: 'Exp', values: ['1e6', '2.5E3', '-4e-2', '3e2 million'] },
    ] } }] }));
    const xml = await d.text(d.charts[0]);
    for (const v of ['1000000', '2500', '-0.04', '300000000']) expect(xml).toContain(`<c:v>${v}</c:v>`);
    expect(xml).not.toContain('<c:v>1</c:v>');
  });

  it('the prompts count the title slide in the slides asked for, and never fill a chart with figures nobody gave', () => {
    const engine = read('actionEngine.js');
    expect(engine).toContain('A deck of N slides has N slides in all, the title slide counted as slide 1, so N-1 entries in "slides", unless the user says the title slide is extra; when your reply names a slide by number, count the same way.');
    expect(engine).toContain('A chart\'s numbers come only from the user, the screen or this conversation, a lookup, a file or a web source you cite; never make figures up for a chart, not even as examples or estimates. When the user asks for a chart and none of these gives the numbers, ask them for the numbers, or make the deck without that chart and say in your reply why it is not there;');
    const ai = read('routes/ai.js');
    const spec = ai.slice(ai.indexOf('const _specSys = `'), ai.indexOf('`;', ai.indexOf('const _specSys = `')));
    expect(spec).toContain('a deck of N slides is N slides counting the title slide, so N-1 entries in "slides"');
    expect(spec).toContain('a chart\'s numbers come only from the user, the screen or this conversation, a lookup, a file or a cited web source; with none of these, leave the chart out, never invent, estimate, zero or placeholder values');
    for (const text of [engine, spec]) {
      expect(text).not.toMatch(/example figures|illustrative|published figures you know/i);
    }
    expect(engine).toContain('Key figures ("figures") and a big number ("number") follow the chart rule: their numbers come only from the user, the screen or this conversation, a lookup, a file or a web source you cite; never make one up, not even as an example or estimate. When none of these gives them, ask for the numbers, or leave the figures or the big-number slide out and say in your reply why they are not there;');
    expect(spec).toContain('key figures ("figures") and a big-number slide\'s "number" follow the same rule, left out when nothing gives them');
  });

  it('carries the speaker notes and the table', async () => {
    const d = await open(await generateFile(Q3));
    const notes = (await Promise.all(d.names.filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n)).map(d.text))).join('\n');
    expect(notes).toContain('Open with the revenue number');
    const table = await d.text(d.slides[5]);
    expect(table).toContain('<a:tbl>');
    expect(table).toContain('North');
  });

  it('the type can be named the way people say it, and the extension is fixed', async () => {
    for (const type of ['pptx', 'PPTX', '.pptx', 'powerpoint', 'PowerPoint', 'deck', 'slides', 'presentation', 'ppt']) {
      const f = await generateFile({ type, filename: 'plan.ppt', title: 'Plan', slides: [{ title: 'One', bullets: ['a'] }] });
      expect([f.filename, f.mime], type).toEqual(['plan.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']);
    }
  });

  it('a spec in the PDF / Word shape becomes slides, one per section', async () => {
    const d = await open(await generateFile({ type: 'pptx', filename: 'x.pptx', title: 'T', sections: [{ heading: 'A', body: '- one\n- two' }, { heading: 'B', body: 'text' }] }));
    expect(d.slides).toHaveLength(3);
    expect(await d.text(d.slides[1])).toContain('one');
  });

  it('a long table goes on as many slides as it needs, marked continued', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => [`r${i}`, i]);
    const d = await open(await generateFile({ type: 'pptx', filename: 't', slides: [{ title: 'Rows', table: { headers: ['A', 'B'], rows } }] }));
    expect(d.slides).toHaveLength(Math.ceil(30 / PPTX_LIMITS.tableRows));
    expect(await d.text(d.slides[1])).toContain('Rows (continued)');
    expect(await d.text(d.slides[2])).toContain('r29');
  });

  it('stops at the slide limit', async () => {
    const slides = Array.from({ length: PPTX_LIMITS.slides + 40 }, (_, i) => ({ title: `S${i}`, bullets: ['x'] }));
    const d = await open(await generateFile({ type: 'pptx', filename: 'big', title: 'Big', slides }));
    expect(d.slides).toHaveLength(PPTX_LIMITS.slides);
  });

  it('places attached images on their slides and adds any left over at the end', async () => {
    const images = [{ buffer: png(40, 20), mime: 'image/png' }, { buffer: png(10, 30, [0, 0, 200]), mime: 'image/png' }];
    const d = await open(await generateFile({ type: 'pptx', filename: 'img', slides: [{ title: 'Photo', bullets: ['look'], image: { index: 0, caption: 'The site' } }] }, images));
    expect(d.slides).toHaveLength(2);
    expect(d.media.filter((n) => /\.png$/.test(n)).length).toBeGreaterThanOrEqual(2);
    expect(await d.text(d.slides[0])).toContain('The site');
    expect(await d.text(d.slides[1])).toContain('<p:pic>');
  });

  it('never fetches an image named in the spec: only attached image bytes go in', async () => {
    const d = await open(await generateFile({ type: 'pptx', filename: 'u', slides: [{ title: 'A', image: { path: 'https://example.com/a.png', index: 3 } }] }));
    expect(d.media).toHaveLength(0);
  });

  it('an empty spec still makes a valid deck', async () => {
    const d = await open(await generateFile({ type: 'pptx', filename: 'e' }));
    expect(d.slides).toHaveLength(1);
  });
});

describe('the theme', () => {
  let dir;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });
  const folder = (name, theme, files = {}) => {
    const f = path.join(dir, name);
    mkdirSync(f, { recursive: true });
    writeFileSync(path.join(f, 'theme.json'), typeof theme === 'string' ? theme : JSON.stringify(theme));
    for (const [n, b] of Object.entries(files)) writeFileSync(path.join(f, n), b);
    return f;
  };

  it('is neutral when nothing is set', () => {
    const t = Theme.loadTheme({ dir: undefined, name: undefined });
    expect(t.id).toBe('neutral');
    expect(t.logo).toBeNull();
    expect(t.colors.accent).toBe(Theme.NEUTRAL.colors.accent);
  });

  it('is read from a folder as data: colours, fonts, footer and logo, invalid values kept neutral', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pptx-theme-'));
    folder('default', {
      id: 'sample', layout: 'LAYOUT_16x9',
      fonts: { heading: 'Georgia', body: 'Arial; DROP' },
      colors: { accent: '#AA3300', titleBackground: '112233', text: 'red', chart: ['123456', 'nope'] },
      footer: { text: 'Internal use', slideNumber: true },
      logo: { file: 'logo.png', w: 2, h: 1, place: 'bottom-left', on: ['title', 'content'] },
    }, { 'logo.png': png(20, 10) });
    const t = Theme.loadTheme({ dir });
    expect(t.id).toBe('sample');
    expect(t.layout).toBe('LAYOUT_16x9');
    expect(t.fonts).toEqual({ heading: 'Georgia', body: Theme.NEUTRAL.fonts.body });
    expect(t.colors.accent).toBe('AA3300');
    expect(t.colors.text).toBe(Theme.NEUTRAL.colors.text);
    expect(t.colors.chart).toEqual(['123456']);
    expect(t.logo).toMatchObject({ w: 2, h: 1, place: 'bottom-left', on: ['title', 'content'] });
    expect(t.logo.data.startsWith('image/png;base64,')).toBe(true);

    const d = await open(await generateFile({ type: 'pptx', filename: 'th', title: 'Themed', slides: [{ title: 'A', bullets: ['b'] }] }, [], { theme: t }));
    const masters = (await Promise.all(d.names.filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n)).map(d.text))).join('\n');
    expect(masters).toContain('112233');
    expect(masters).toContain('AA3300');
    expect(masters).toContain('Internal use');
    expect(d.media.length).toBeGreaterThanOrEqual(1);
    const pres = await d.text('ppt/presentation.xml');
    expect(pres).toContain('cx="9144000"');
  });

  it('a company folder wins over the server default, and QM_PPTX_THEME names the default', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pptx-theme-'));
    folder('default', { id: 'server' });
    folder('other', { id: 'named' });
    folder('c0ffee-1', { id: 'company' });
    expect(Theme.loadTheme({ dir, companyId: 'c0ffee-1' }).id).toBe('company');
    expect(Theme.loadTheme({ dir, companyId: 'someone-else' }).id).toBe('server');
    expect(Theme.loadTheme({ dir, name: 'other' }).id).toBe('named');
    expect(Theme.loadTheme({ dir, companyId: '../default' }).id).toBe('server');
    expect(Theme.candidates({ dir, companyId: '../x', name: '../../etc' })).toEqual([path.join(dir, 'default')]);
  });

  it('a broken theme or a logo outside its folder falls back, never throws', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pptx-theme-'));
    folder('default', '{ not json');
    expect(Theme.loadTheme({ dir }).id).toBe('neutral');
    writeFileSync(path.join(dir, 'outside.png'), png(4, 4));
    folder('default', { id: 'x', logo: { file: '../outside.png' } });
    expect(Theme.loadTheme({ dir }).logo).toBeNull();
    folder('default', { id: 'x', logo: { file: 'missing.png' } });
    expect(Theme.loadTheme({ dir })).toMatchObject({ id: 'x', logo: null });
    folder('default', { id: 'x', logo: { file: 'logo.svg' } }, { 'logo.svg': '<svg/>' });
    expect(Theme.loadTheme({ dir }).logo).toBeNull();
  });

  it('the route picks the theme by the user\'s company', () => {
    expect(read('routes/ai.js')).toContain("const _fileOpts = { companyId: req.company ? req.company.id : null, brandKit: _brandKit };");
    expect(read('routes/ai.js')).toContain('await generateFile(spec, _fileImages, _fileOpts)');
    expect(read('fileGenerator.js')).toContain("loadTheme({ companyId: opts.companyId })");
  });
});

describe('the rest of the file path knows a deck', () => {
  const G = require_(path.resolve(SERVER, 'fileSpecGuard.js'));
  const D = require_(path.resolve(SERVER, 'integrations/driveUpload.js'));

  it('slide text is content, a slide image is an image ask', () => {
    expect(G.contentSize({ type: 'pptx', title: 'T', slides: [{ title: 'Only titles here' }] })).toBeGreaterThan(0);
    expect(G.emptyFileReason({ type: 'pptx', slides: [{ title: 'Agenda' }] }, 0)).toBeNull();
    expect(G.specWantsImages({ type: 'pptx', slides: [{ title: 'A', image: { index: 0 } }] })).toBe(true);
    expect(G.emptyFileReason({ type: 'pptx', slides: [{ image: { index: 0 } }] }, 0)).toBe('no_images');
  });

  it('Drive keeps the .pptx name and type', () => {
    const mime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    expect(D.safeName('Q3.pptx', mime)).toBe('Q3.pptx');
    expect(D.safeName('Q3', mime)).toBe('Q3.pptx');
    expect(D.mimeFor('Q3.pptx')).toBe(mime);
  });

  it('both prompts describe the deck', () => {
    const engine = read('actionEngine.js');
    expect(engine).toContain('- PPTX: [FILE]{"type":"pptx"');
    expect(engine).toContain('never make figures up for a chart');
    const ai = read('routes/ai.js');
    const spec = ai.slice(ai.indexOf('const _specSys = `'), ai.indexOf('`;', ai.indexOf('const _specSys = `')));
    expect(spec).toContain('- PPTX: [FILE]{"type":"pptx"');
    expect(spec).toContain('a PowerPoint, deck, slides or presentation is PPTX');
  });

  it('the server image installs the library from the lock file', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(SERVER, '..', 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(path.resolve(SERVER, '..', 'package-lock.json'), 'utf8'));
    expect(pkg.dependencies.pptxgenjs).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages['node_modules/pptxgenjs'].version).toBe(pkg.dependencies.pptxgenjs);
    expect(readFileSync(path.resolve(SERVER, '..', 'Dockerfile'), 'utf8')).toMatch(/COPY package\.json package-lock\.json[^\n]*\nRUN npm ci --omit=dev/);
  });
});
