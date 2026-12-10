import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const FT = require('../fileTemplates');
const docx = require('docx');
const ExcelJS = require('exceljs');
const PptxGenJS = require('pptxgenjs');
const JSZip = require('jszip');
const { docxText } = require('../integrations/officeText');

let wordTemplate;
let excelTemplate;
let deckTemplate;

async function rezip(buf, change) {
  const z = await JSZip.loadAsync(buf);
  await change(z);
  return Buffer.from(await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

const refusal = async (name, buf) => {
  try { await FT.inspect(name, buf); } catch (e) { return e; }
  return null;
};

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

beforeAll(async () => {
  const d = new docx.Document({
    sections: [{
      headers: { default: new docx.Header({ children: [new docx.Paragraph('Company letterhead, {{month}}')] }) },
      children: [
        new docx.Paragraph({ children: [new docx.TextRun('Report for '), new docx.TextRun({ text: '{{month}}', bold: true })] }),
        new docx.Paragraph('{{summary}}'),
        new docx.Paragraph('{{risks}}'),
        new docx.Paragraph('{{table}}'),
        new docx.Paragraph('{{left_out}}'),
      ],
    }],
  });
  wordTemplate = await docx.Packer.toBuffer(d);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Report');
  ws.getCell('A1').value = 'Month';
  ws.getCell('A1').font = { bold: true };
  ws.getCell('C3').value = { formula: 'SUM(B5:B9)' };
  wb.definedNames.add('Report!$B$1', 'month');
  wb.definedNames.add('Report!$A$5', 'lines');
  excelTemplate = Buffer.from(await wb.xlsx.writeBuffer());

  const p = new PptxGenJS();
  p.layout = 'LAYOUT_WIDE';
  p.addSlide().addText('Title', { x: 1, y: 1 });
  const raw = Buffer.from(await p.write({ outputType: 'nodebuffer' }));
  deckTemplate = await rezip(raw, async (z) => {
    const t = await z.file('ppt/theme/theme1.xml').async('string');
    z.file('ppt/theme/theme1.xml', t.replace(/<a:accent1>[\s\S]*?<\/a:accent1>/, '<a:accent1><a:srgbClr val="C8102E"/></a:accent1>')
      .replace(/(<a:majorFont>\s*<a:latin typeface=")[^"]*"/, '$1Georgia"'));
    z.file('ppt/media/logo.png', PNG);
    const rels = await z.file('ppt/slideMasters/_rels/slideMaster1.xml.rels').async('string');
    z.file('ppt/slideMasters/_rels/slideMaster1.xml.rels', rels.replace('</Relationships>',
      '<Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/></Relationships>'));
  });
});

describe('checking a template when it is uploaded', () => {
  it('lists a Word template\'s placeholders, in the body and the header, and the text it found', async () => {
    const info = await FT.inspect('board-report.docx', wordTemplate);
    expect(info.kind).toBe('docx');
    expect(info.markers).toEqual(['month', 'summary', 'risks', 'table', 'left_out']);
    expect(info.text).toContain('Report for {{month}}');
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lists an Excel template\'s named cells as its placeholders', async () => {
    expect((await FT.inspect('lines.xlsx', excelTemplate)).markers).toEqual(['month', 'lines']);
  });

  it('reads a PowerPoint template\'s colours, fonts, slide size and logo', async () => {
    const info = await FT.inspect('deck.pptx', deckTemplate);
    expect(info.markers).toEqual([]);
    expect(info.checks.theme).toMatchObject({ fonts: { heading: 'Georgia' }, colors: { accent: 'C8102E' }, layout: 'LAYOUT_WIDE', logo: true });
    const theme = FT.themeFromPptx(deckTemplate);
    expect(theme.colors.accent).toBe('C8102E');
    expect(theme.colors.chart[0]).toBe('C8102E');
    expect(theme.logo.data).toMatch(/^image\/png;base64,/);
  });

  it('refuses another file type, an empty file and a file over 5 MB', async () => {
    expect((await refusal('notes.txt', Buffer.from('x'))).reason).toBe('bad_type');
    expect((await refusal('a.docm', wordTemplate)).reason).toBe('bad_type');
    expect((await refusal('a.docx', Buffer.alloc(0))).reason).toBe('empty');
    expect((await refusal('a.docx', Buffer.alloc(FT.FILE_MAX_BYTES + 1))).reason).toBe('too_big');
    expect((await refusal('a.docx', Buffer.from('not a zip at all'))).reason).toBe('not_office');
  });

  it('refuses a file of another kind than its name says', async () => {
    expect((await refusal('report.xlsx', wordTemplate)).reason).toBe('not_office');
  });

  it('refuses macros', async () => {
    const withVba = await rezip(wordTemplate, (z) => { z.file('word/vbaProject.bin', Buffer.from('vba')); });
    expect((await refusal('a.docx', withVba)).reason).toBe('macros');
    const macroType = await rezip(wordTemplate, async (z) => {
      const t = await z.file('[Content_Types].xml').async('string');
      z.file('[Content_Types].xml', t.replace('wordprocessingml.document.main+xml', 'ms-word.document.macroEnabled.main+xml'));
    });
    expect((await refusal('a.docx', macroType)).reason).toBe('macros');
  });

  it('refuses external links: a remote template or a linked image', async () => {
    const remote = await rezip(wordTemplate, async (z) => {
      const rels = await z.file('word/_rels/document.xml.rels').async('string');
      z.file('word/_rels/document.xml.rels', rels.replace('</Relationships>',
        '<Relationship Id="rIdX" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://example.com/a.png" TargetMode="External"/></Relationships>'));
    });
    expect((await refusal('a.docx', remote)).reason).toBe('external');
    const attached = await rezip(wordTemplate, async (z) => {
      const rels = await z.file('word/_rels/settings.xml.rels') ? await z.file('word/_rels/settings.xml.rels').async('string') : '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
      z.file('word/_rels/settings.xml.rels', rels.replace('</Relationships>',
        '<Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="file:///share/t.dotm" TargetMode="External"/></Relationships>'));
    });
    expect((await refusal('a.docx', attached)).reason).toBe('external');
  });

  it('keeps an ordinary web link (a hyperlink)', async () => {
    const link = await rezip(wordTemplate, async (z) => {
      const rels = await z.file('word/_rels/document.xml.rels').async('string');
      z.file('word/_rels/document.xml.rels', rels.replace('</Relationships>',
        '<Relationship Id="rIdH" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>'));
    });
    expect((await FT.inspect('a.docx', link)).markers).toContain('month');
  });

  it('refuses embedded objects', async () => {
    const ole = await rezip(wordTemplate, (z) => { z.file('word/embeddings/oleObject1.bin', Buffer.from('ole')); });
    expect((await refusal('a.docx', ole)).reason).toBe('embedded');
    const rel = await rezip(wordTemplate, async (z) => {
      const rels = await z.file('word/_rels/document.xml.rels').async('string');
      z.file('word/_rels/document.xml.rels', rels.replace('</Relationships>',
        '<Relationship Id="rIdO" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/package" Target="x.xlsx"/></Relationships>'));
    });
    expect((await refusal('a.docx', rel)).reason).toBe('embedded');
  });

  it('refuses a workbook with charts or pivot tables, which filling would lose', async () => {
    const chart = await rezip(excelTemplate, (z) => { z.file('xl/charts/chart1.xml', '<c:chartSpace/>'); });
    expect((await refusal('a.xlsx', chart)).reason).toBe('excel_extras');
    const pivot = await rezip(excelTemplate, (z) => { z.file('xl/pivotTables/pivotTable1.xml', '<pivotTableDefinition/>'); });
    expect((await refusal('a.xlsx', pivot)).reason).toBe('excel_extras');
  });

  it('refuses a file that unpacks to far more than allowed (a zip bomb)', async () => {
    const bomb = await rezip(wordTemplate, (z) => { z.file('word/media/zeros.bin', Buffer.alloc(FT.UNZIPPED_MAX_BYTES + 1024 * 1024)); });
    expect(bomb.length).toBeLessThan(FT.FILE_MAX_BYTES);
    expect((await refusal('a.docx', bomb)).reason).toBe('zip_bomb');
  });

  it('refuses more than 50 placeholders', async () => {
    const many = await docx.Packer.toBuffer(new docx.Document({ sections: [{ children: Array.from({ length: 51 }, (_, i) => new docx.Paragraph(`{{f${i}}}`)) }] }));
    expect((await refusal('a.docx', many)).reason).toBe('too_many_markers');
  });
});

describe('filling a template', () => {
  it('Word: text, Markdown, bullet points and a table go in their places; the header is filled; a field left out is emptied', async () => {
    const out = await FT.fillDocx(wordTemplate, {
      month: 'November 2026',
      summary: 'Revenue rose 4%.\n\n- Two late shipments',
      risks: ['Port strike', 'Fuel prices'],
      table: { headers: ['Region', 'Sales'], rows: [['North', '1,350']] },
    });
    const text = docxText(out);
    expect(text).toContain('Report for November 2026');
    expect(text).toContain('Revenue rose 4%.');
    expect(text).toContain('Port strike');
    expect(text).toContain('North');
    expect(text).not.toMatch(/\{\{/);
    const parts = FT.unpack(out);
    const header = [...parts.keys()].find((k) => /^word\/header\d*\.xml$/.test(k));
    expect(parts.get(header).toString()).toContain('November 2026');
    expect(FT.docxMarkers(parts)).toEqual([]);
  });

  it('Word: an image field takes an attached image or chart by its index', async () => {
    const out = await FT.fillDocx(wordTemplate, { summary: { image: 0, caption: 'Sales' } }, [{ buffer: PNG, mime: 'image/png' }]);
    expect([...FT.unpack(out).keys()].some((k) => /^word\/media\//.test(k))).toBe(true);
  });

  it('Excel: named cells get a value or rows; formulas and styles stay, and Excel recalculates on open', async () => {
    const out = await FT.fillXlsx(excelTemplate, { month: 'November', lines: [['North', 1350], ['South', '1100']], unknown: 'x' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(out);
    const ws = wb.getWorksheet('Report');
    expect(ws.getCell('B1').value).toBe('November');
    expect(ws.getCell('A5').value).toBe('North');
    expect(ws.getCell('B6').value).toBe(1100);
    expect(ws.getCell('C3').value).toMatchObject({ formula: 'SUM(B5:B9)' });
    expect(ws.getCell('A1').font).toMatchObject({ bold: true });
    expect(FT.unpack(out).get('xl/workbook.xml').toString()).toMatch(/fullCalcOnLoad="1"/);
  });

  it('PowerPoint: the deck is built as usual with the template\'s theme', async () => {
    const g = await FT.generate({ type: 'pptx', filename: 'Board deck.pptx', template: 'deck.pptx', title: 'Q4', slides: [{ title: 'Results', bullets: ['Up 4%'] }] }, { filename: 'deck.pptx', bytes: deckTemplate });
    expect(g.filename).toBe('Board deck.pptx');
    const slides = [...FT.unpack(g.buffer)].filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).map(([, v]) => v.toString()).join('');
    expect(slides).toContain('Georgia');
    expect([...FT.unpack(g.buffer).keys()].some((k) => /^ppt\/media\/.+\.png$/.test(k))).toBe(true);
  });

  it('the template decides the kind of file, and the name comes from the spec', async () => {
    const g = await FT.generate({ type: 'pdf', filename: 'November report.pdf', template: 'board-report.docx', fields: { month: 'Nov' } }, { filename: 'board-report.docx', bytes: wordTemplate });
    expect(g.filename).toBe('November report.docx');
    expect(g.mime).toBe(FT.KINDS.docx.mime);
  });
});

describe('a template file that cannot be used', () => {
  it('becomes an ordinary file with the fields as sections', () => {
    expect(FT.plainSpec({ type: 'docx', filename: 'r.docx', template: 'x.docx', fields: { month: 'Nov', risks: ['a', 'b'], table: { headers: ['A'], rows: [['1']] } } })).toEqual({
      type: 'docx', filename: 'r.docx',
      sections: [{ heading: 'Month', body: 'Nov' }, { heading: 'Risks', body: '- a\n- b' }, { heading: 'Table', table: { headers: ['A'], rows: [['1']] } }],
    });
    expect(FT.plainSpec({ type: 'pptx', template: 'x.pptx', slides: [] })).toEqual({ type: 'pptx', slides: [] });
    expect(FT.plainSpec({ type: 'xlsx', template: 'x.xlsx', fields: { month: 'Nov' } }).sheets[0].rows).toEqual([['Month', 'Nov']]);
  });
});

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

async function withBody(buf, xml) {
  return rezip(buf, async (z) => {
    const d = await z.file('word/document.xml').async('string');
    z.file('word/document.xml', d.replace('<w:body>', `<w:body>${xml}`));
  });
}

async function withRel(buf, file, rel) {
  return rezip(buf, async (z) => {
    const f = z.file(file);
    const rels = f ? await f.async('string') : '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    z.file(file, rels.replace('</Relationships>', `${rel}</Relationships>`));
  });
}

const complexField = (instr) => `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>${instr.map((t) => `<w:r><w:instrText xml:space="preserve">${t}</w:instrText></w:r>`).join('')}<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>x</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;

async function withSheetXml(buf, change) {
  return rezip(buf, async (z) => {
    const name = Object.keys(z.files).find((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    z.file(name, change(await z.file(name).async('string')));
  });
}

describe('fields, links and objects that reach outside the file (#219)', () => {
  it('refuses Word fields that fetch or link to something outside, naming the field', async () => {
    for (const [instr, name] of [
      [[' INCLUDEPICTURE "\\\\\\\\files\\\\share\\\\x.png" \\d '], 'INCLUDEPICTURE'],
      [[' INCLUDETEXT "C:\\\\x.docx" '], 'INCLUDETEXT'],
      [[' LINK Excel.Sheet.8 "x.xlsx" "" \\\\a '], 'LINK'],
      [[' DDEAUTO c:\\\\windows\\\\system32\\\\cmd.exe "/k calc" '], 'DDEAUTO'],
      [[' DDE app topic '], 'DDE'],
      [[' INCL', 'UDEPICTURE "http://example.com/a.png" '], 'INCLUDEPICTURE'],
      [[' includepicture "http://example.com/a.png" '], 'INCLUDEPICTURE'],
      [[' IMPORT "x.png" '], 'IMPORT'],
      [[' HYPERLINK "\\\\\\\\files\\\\share\\\\x.docx" '], 'HYPERLINK'],
      [[' HYPERLINK "file:///c:/x.docx" '], 'HYPERLINK'],
    ]) {
      const e = await refusal('a.docx', await withBody(wordTemplate, complexField(instr)));
      expect(e && e.reason, instr.join('')).toBe('fields');
      expect(e.message).toContain(name);
      expect(e.message).toContain('word/document.xml');
    }
  });

  it('refuses a simple field and a field in the header', async () => {
    const simple = await withBody(wordTemplate, `<w:p><w:fldSimple w:instr=" INCLUDETEXT &quot;\\\\files\\x.docx&quot; "><w:r><w:t>x</w:t></w:r></w:fldSimple></w:p>`);
    expect((await refusal('a.docx', simple)).reason).toBe('fields');
    const header = await rezip(wordTemplate, async (z) => {
      const name = Object.keys(z.files).find((n) => /^word\/header\d*\.xml$/.test(n));
      const h = await z.file(name).async('string');
      z.file(name, h.replace(/<w:p\b/, `${complexField([' INCLUDEPICTURE "http://example.com/a.png" '])}<w:p`));
    });
    const e = await refusal('a.docx', header);
    expect(e.reason).toBe('fields');
    expect(e.message).toMatch(/word\/header\d*\.xml/);
  });

  it('refuses a field whose name is built from another field', async () => {
    const nested = `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>${complexField([' QUOTE "INCLUDEPICTURE" ']).replace(/^<w:p>|<\/w:p>$/g, '')}<w:r><w:instrText> "http://example.com/a.png" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;
    expect((await refusal('a.docx', await withBody(wordTemplate, nested))).reason).toBe('fields');
  });

  it('keeps ordinary fields: page numbers, a table of contents and web links', async () => {
    const ok = await withBody(wordTemplate, [
      complexField([' PAGE ']),
      complexField([' TOC \\o "1-3" \\h ']),
      complexField([' HYPERLINK \\l "_Toc1" ']),
      complexField([' HYPERLINK "https://example.com/a" ']),
      '<w:p><w:fldSimple w:instr=" DATE \\@ &quot;d MMMM yyyy&quot; "><w:r><w:t>x</w:t></w:r></w:fldSimple></w:p>',
    ].join(''));
    expect((await FT.inspect('a.docx', ok)).markers).toContain('month');
  });

  it('refuses a link to a file or network path, and keeps web and mail links', async () => {
    for (const target of ['file:///c:/x.docx', '\\\\files\\share\\x.docx', 'smb://files/x']) {
      const e = await refusal('a.docx', await withRel(wordTemplate, 'word/_rels/document.xml.rels', `<Relationship Id="rIdH" Type="${REL}/hyperlink" Target="${target}" TargetMode="External"/>`));
      expect(e && e.reason, target).toBe('external');
      expect(e.message).toContain('word/_rels/document.xml.rels');
    }
    const mail = await withRel(wordTemplate, 'word/_rels/document.xml.rels', `<Relationship Id="rIdH" Type="${REL}/hyperlink" Target="mailto:info@example.com" TargetMode="External"/>`);
    expect((await FT.inspect('a.docx', mail)).kind).toBe('docx');
  });

  it('names the remote template that was found', async () => {
    const e = await refusal('a.docx', await withRel(wordTemplate, 'word/_rels/settings.xml.rels', `<Relationship Id="rIdT" Type="${REL}/attachedTemplate" Target="https://example.com/t.dotm" TargetMode="External"/>`));
    expect(e.reason).toBe('external');
    expect(e.message).toContain('attachedTemplate');
  });

  it('refuses OLE objects and controls written in the document itself', async () => {
    const ole = await withBody(wordTemplate, '<w:p><w:r><w:object><o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" ProgID="Package"/></w:object></w:r></w:p>');
    const e = await refusal('a.docx', ole);
    expect(e.reason).toBe('embedded');
    expect(e.message).toContain('OLEObject');
    const deckOle = await rezip(deckTemplate, async (z) => {
      const s = await z.file('ppt/slides/slide1.xml').async('string');
      z.file('ppt/slides/slide1.xml', s.replace('</p:spTree>', '<p:graphicFrame><a:graphic><a:graphicData><p:oleObj progId="Package"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree>'));
    });
    expect((await refusal('deck.pptx', deckOle)).reason).toBe('embedded');
  });

  it('PowerPoint: refuses linked media and a link that starts a program', async () => {
    const media = await withRel(deckTemplate, 'ppt/slides/_rels/slide1.xml.rels', `<Relationship Id="rIdV" Type="${REL}/video" Target="\\\\files\\share\\v.mp4" TargetMode="External"/>`);
    expect((await refusal('deck.pptx', media)).reason).toBe('external');
    const program = await withRel(deckTemplate, 'ppt/slides/_rels/slide1.xml.rels', `<Relationship Id="rIdP" Type="${REL}/hyperlink" Target="file:///c:/windows/system32/calc.exe" TargetMode="External"/>`);
    expect((await refusal('deck.pptx', program)).reason).toBe('external');
  });

  it('Excel: refuses formulas that reach outside, Excel 4 macro sheets and data connections', async () => {
    for (const f of ["cmd|'/c calc'!A1", 'WEBSERVICE("https://example.com/x")', 'RTD("x.server",,"a")', 'IMAGE("https://example.com/a.png")', 'CALL("kernel32","x","J")', "'\\\\files\\share\\[book.xlsx]Sheet1'!A1", '[1]Sheet1!A1']) {
      const bad = await withSheetXml(excelTemplate, (s) => s.replace(/<f>SUM\(B5:B9\)<\/f>/, `<f>${f.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</f>`));
      const e = await refusal('a.xlsx', bad);
      expect(e && e.reason, f).toBe('formulas');
      expect(e.message).toMatch(/xl\/worksheets\/sheet\d+\.xml/);
    }
    const strOk = await withSheetXml(excelTemplate, (s) => s.replace(/<f>SUM\(B5:B9\)<\/f>/, '<f>CONCAT("a|b","[1]")</f>'));
    expect((await FT.inspect('a.xlsx', strOk)).kind).toBe('xlsx');
    const named = await rezip(excelTemplate, async (z) => {
      const w = await z.file('xl/workbook.xml').async('string');
      z.file('xl/workbook.xml', w.replace('</definedNames>', '<definedName name="pull">WEBSERVICE("https://example.com")</definedName></definedNames>'));
    });
    expect((await refusal('a.xlsx', named)).reason).toBe('formulas');
    const xlm = await rezip(excelTemplate, (z) => { z.file('xl/macrosheets/sheet1.xml', '<xm:macrosheet/>'); });
    expect((await refusal('a.xlsx', xlm)).reason).toBe('macros');
    const conn = await rezip(excelTemplate, (z) => { z.file('xl/connections.xml', '<connections/>'); });
    const ce = await refusal('a.xlsx', conn);
    expect(ce.reason).toBe('external');
    expect(ce.message).toContain('xl/connections.xml');
  });

  it('checks the template again when a file is built from it, for every kind', async () => {
    const word = await withBody(wordTemplate, complexField([' INCLUDEPICTURE "\\\\\\\\files\\\\share\\\\x.png" ']));
    await expect(FT.generate({ type: 'docx', template: 'a.docx', fields: { month: 'Nov' } }, { filename: 'a.docx', bytes: word })).rejects.toMatchObject({ code: 'template_refused', reason: 'fields' });
    const book = await withSheetXml(excelTemplate, (s) => s.replace(/<f>SUM\(B5:B9\)<\/f>/, '<f>WEBSERVICE("https://example.com")</f>'));
    await expect(FT.generate({ type: 'xlsx', template: 'a.xlsx', fields: { month: 'Nov' } }, { filename: 'a.xlsx', bytes: book })).rejects.toMatchObject({ reason: 'formulas' });
    const deck = await withRel(deckTemplate, 'ppt/slides/_rels/slide1.xml.rels', `<Relationship Id="rIdX" Type="${REL}/image" Target="https://example.com/a.png" TargetMode="External"/>`);
    await expect(FT.generate({ type: 'pptx', template: 'deck.pptx', slides: [{ title: 'A' }] }, { filename: 'deck.pptx', bytes: deck })).rejects.toMatchObject({ reason: 'external' });
  });
});

const MAIN = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const PIC = '"http://example.com/a.png"';
const fieldRuns = (inner) => `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>${inner}<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>x</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;
const instrRun = (t) => `<w:r><w:instrText xml:space="preserve">${t}</w:instrText></w:r>`;
const nestedField = (t) => fieldRuns(instrRun(t)).replace(/^<w:p>|<\/w:p>$/g, '');

async function withPart(buf, name, content) {
  return rezip(buf, async (z) => { z.file(name, content); });
}

async function changeBody(buf, change) {
  return rezip(buf, async (z) => { z.file('word/document.xml', change(await z.file('word/document.xml').async('string'))); });
}

describe('field names written to get past the check (#219)', () => {
  it('refuses a field name written as CDATA, at upload and when a file is built', async () => {
    const file = await withBody(wordTemplate, fieldRuns(`<w:r><w:instrText><![CDATA[ INCLUDEPICTURE ${PIC} ]]></w:instrText></w:r>`));
    const e = await refusal('a.docx', file);
    expect(e && e.reason).toBe('fields');
    expect(e.message).toContain('word/document.xml');
    await expect(FT.fillDocx(file, { month: 'Nov' })).rejects.toMatchObject({ code: 'template_refused', reason: 'fields' });
    const split = await withBody(wordTemplate, fieldRuns(`<w:r><w:instrText> INCL<![CDATA[UDE]]>PICTURE ${PIC} </w:instrText></w:r>`));
    expect((await refusal('a.docx', split) || {}).reason).toBe('fields');
  });

  it('refuses field elements without a prefix, or with another prefix', async () => {
    const simple = await withBody(wordTemplate, `<w:p><fldSimple xmlns="${MAIN}" w:instr=" INCLUDEPICTURE &quot;http://example.com/a.png&quot; "><r><t>x</t></r></fldSimple></w:p>`);
    const e = await refusal('a.docx', simple);
    expect(e && e.reason).toBe('fields');
    expect(e.message).toContain('INCLUDEPICTURE');
    await expect(FT.fillDocx(simple, { month: 'Nov' })).rejects.toMatchObject({ reason: 'fields' });
    const complex = await withBody(wordTemplate, `<p xmlns="${MAIN}"><r><fldChar w:fldCharType="begin"/></r><r><instrText> INCL</instrText></r><r><instrText>UDEPICTURE ${PIC} </instrText></r><r><fldChar w:fldCharType="end"/></r></p>`);
    expect((await refusal('a.docx', complex) || {}).reason).toBe('fields');
    const other = await withBody(wordTemplate, `<x:p xmlns:x="${MAIN}"><x:r><x:fldChar x:fldCharType="begin"/></x:r><x:r><x:instrText> DDEAUTO a b </x:instrText></x:r><x:r><x:fldChar x:fldCharType="end"/></x:r></x:p>`);
    expect((await refusal('a.docx', other) || {}).reason).toBe('fields');
    const template = await rezip(wordTemplate, async (z) => {
      z.file('word/settings.xml', `<?xml version="1.0"?><settings xmlns="${MAIN}" xmlns:r="${REL}"><attachedTemplate r:id="rId1"/></settings>`);
    });
    expect((await refusal('a.docx', template) || {}).reason).toBe('external');
  });

  it('refuses a field whose name is partly built by another field', async () => {
    const partly = fieldRuns(`${instrRun(' INCLUD')}${nestedField(' QUOTE "EPICTURE" ')}${instrRun(` ${PIC} `)}`);
    const e = await refusal('a.docx', await withBody(wordTemplate, partly));
    expect(e && e.reason).toBe('fields');
    expect(e.message).toContain('comes from another field');
    const simpleInside = fieldRuns(`${instrRun(' INCLUD')}<w:fldSimple w:instr=" QUOTE &quot;EPICTURE&quot; "/>${instrRun(` ${PIC} `)}`);
    expect((await refusal('a.docx', await withBody(wordTemplate, simpleInside)) || {}).reason).toBe('fields');
    const target = fieldRuns(`${instrRun(' HYPERLINK ')}${nestedField(' QUOTE "\\\\\\\\files\\\\share\\\\x.docx" ')}`);
    expect((await refusal('a.docx', await withBody(wordTemplate, target)) || {}).reason).toBe('fields');
  });

  it('refuses a field name split by a comment, a processing instruction or hidden characters', async () => {
    for (const instr of [
      ` INCL<!-- x -->UDEPICTURE ${PIC} `,
      ` INCL<?x y?>UDEPICTURE ${PIC} `,
      ` INCL<?x <!-- ?>UDEPICTURE ${PIC} <?y --> ?>`,
      ` INCL<w:x/>UDEPICTURE ${PIC} `,
      ` INCL\u00ADUDE\u200BPICTURE ${PIC} `,
      ` INCL&#173;UDEPICTURE ${PIC} `,
    ]) {
      const e = await refusal('a.docx', await withBody(wordTemplate, fieldRuns(`<w:r><w:instrText>${instr}</w:instrText></w:r>`)));
      expect(e && e.reason, instr).toBe('fields');
    }
  });

  it('refuses a field whose marks are written with other quotes, character codes or a ">" in an attribute', async () => {
    const split = `${instrRun(' INCL')}${instrRun(`UDEPICTURE ${PIC} `)}`;
    for (const begin of ['<w:fldChar w:fldCharType=\'begin\'/>', '<w:fldChar w:fldCharType="&#98;egin"/>', '<w:fldChar w:x="a>b" w:fldCharType = "begin" />']) {
      const xml = `<w:p><w:r>${begin}</w:r>${split}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;
      expect((await refusal('a.docx', await withBody(wordTemplate, xml)) || {}).reason, begin).toBe('fields');
    }
    for (const simple of [
      `<w:fldSimple w:x="a>b" w:instr=" INCLUDEPICTURE &quot;http://example.com/a.png&quot; "/>`,
      `<w:fldSimple w:instr = ' INCLUDE&#80;ICTURE ${PIC} '/>`,
      `<w:fldSimple\n w:instr=" DDEAUTO a b "/>`,
    ]) {
      expect((await refusal('a.docx', await withBody(wordTemplate, `<w:p>${simple}</w:p>`)) || {}).reason, simple).toBe('fields');
    }
    const unknown = `<w:p><w:r><w:fldChar w:fldCharType="start"/></w:r>${split}</w:p>`;
    expect((await refusal('a.docx', await withBody(wordTemplate, unknown)) || {}).reason).toBe('fields');
  });

  it('refuses the same field in footnotes, a footer, or a part with another name or place', async () => {
    const field = fieldRuns(`<w:r><w:instrText><![CDATA[ INCLUDEPICTURE ${PIC} ]]></w:instrText></w:r>`);
    for (const name of ['word/footnotes.xml', 'word/footer9.xml', 'word/glossary/document.xml', 'custom/body.xml', 'word/body.dat']) {
      const e = await refusal('a.docx', await withPart(wordTemplate, name, `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W}>${field}</w:footnotes>`));
      expect(e && e.reason, name).toBe('fields');
      expect(e.message).toContain(name);
    }
  });

  it('reads a part saved as UTF-16 and refuses a part it cannot read', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-16"?><w:footnotes ${W}>${fieldRuns(instrRun(` INCLUDEPICTURE ${PIC} `))}</w:footnotes>`;
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(xml, 'utf16le').swap16()]);
    for (const bytes of [le, be, Buffer.from(xml, 'utf16le')]) {
      expect((await refusal('a.docx', await withPart(wordTemplate, 'word/footnotes.xml', bytes)) || {}).reason).toBe('fields');
    }
    const utf7 = `<?xml version="1.0" encoding="UTF-7"?><w:footnotes ${W}>+ADw-w:fldSimple w:instr=+ACI-INCLUDEPICTURE x+ACI-/+AD4-</w:footnotes>`;
    const e = await refusal('a.docx', await withPart(wordTemplate, 'word/footnotes.xml', utf7));
    expect(e && e.reason).toBe('unreadable');
    expect(e.message).toContain('word/footnotes.xml');
    const utf32 = Buffer.from([...`<w:footnotes ${W}/>`].flatMap((c) => [c.charCodeAt(0), 0, 0, 0]));
    expect((await refusal('a.docx', await withPart(wordTemplate, 'word/footnotes.xml', utf32)) || {}).reason).toBe('unreadable');
    expect((await refusal('a.docx', await withPart(wordTemplate, 'word/footnotes.xml', Buffer.from([0x4c, 0x6f, 0xa7, 0x94]))) || {}).reason).toBe('unreadable');
    const sheet = await withSheetXml(excelTemplate, (s) => s);
    const wide = await rezip(sheet, async (z) => {
      const name = Object.keys(z.files).find((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
      const s = (await z.file(name).async('string')).replace(/<f>SUM\(B5:B9\)<\/f>/, '<f>WEBSERVICE("https://example.com")</f>').replace(/encoding="UTF-8"/i, 'encoding="UTF-16"');
      z.file(name, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]));
    });
    expect((await refusal('a.xlsx', wide) || {}).reason).toBe('formulas');
  });

  it('refuses a document type declaration, which can define its own names, and broken markup', async () => {
    const dtd = await changeBody(wordTemplate, (d) => d.replace(/<w:document\b/, '<!DOCTYPE w:document [<!ENTITY f "INCLUDEPICTURE">]><w:document')
      .replace('<w:body>', `<w:body>${fieldRuns(instrRun(` &f; ${PIC} `))}`));
    const e = await refusal('a.docx', dtd);
    expect(e && e.reason).toBe('unreadable');
    expect(e.message).toContain('word/document.xml');
    await expect(FT.fillDocx(dtd, { month: 'Nov' })).rejects.toMatchObject({ code: 'template_refused', reason: 'unreadable' });
    const broken = await withBody(wordTemplate, '<w:p><w:r><w:t>a</w:t></w:r><!-- never closed </w:p>');
    expect((await refusal('a.docx', broken) || {}).reason).toBe('unreadable');
  });

  it('Excel: refuses a formula whose name is split by a comment or CDATA', async () => {
    for (const f of ['WEB<!-- x -->SERVICE("https://example.com")', 'WEB<![CDATA[SERV]]>ICE("https://example.com")', '<![CDATA[WEBSERVICE("https://example.com")]]>', 'WEBSERVICE<?x y?>("https://example.com")']) {
      const book = await withSheetXml(excelTemplate, (s) => s.replace(/<f>SUM\(B5:B9\)<\/f>/, `<f>${f}</f>`));
      expect((await refusal('a.xlsx', book) || {}).reason, f).toBe('formulas');
    }
    const prefixed = await withSheetXml(excelTemplate, (s) => s.replace(/<f>SUM\(B5:B9\)<\/f>/, '<x:f xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" t="a>b">RTD("a",,"b")</x:f>'));
    expect((await refusal('a.xlsx', prefixed) || {}).reason).toBe('formulas');
  });

  it('keeps ordinary templates: fields inside another field\'s arguments, comments, CDATA text and a picture with its own declaration', async () => {
    const ok = await withBody(wordTemplate, [
      fieldRuns(`${instrRun(' IF ')}${nestedField(' PAGE ')}${instrRun(' = 1 "first" "later" ')}`),
      fieldRuns(`${instrRun(' =')}${nestedField(' PAGE ')}${instrRun(' + 1 ')}`),
      fieldRuns(`${instrRun(' HYPERLINK \\l "_Toc1" ')}`),
      fieldRuns(`${instrRun(' TOC \\o "1-3" ')}`).replace('<w:r><w:t>x</w:t></w:r>', nestedField(' PAGEREF _Toc1 \\h ')),
      '<!-- a note --><?mso-application progid="Word.Document"?>',
      '<w:p><w:r><w:t><![CDATA[plain text]]></w:t></w:r></w:p>',
      `<p xmlns="${MAIN}"><fldSimple w:instr=" NUMPAGES "><r><t>3</t></r></fldSimple></p>`,
    ].join(''));
    const picture = await rezip(ok, async (z) => {
      z.file('word/media/logo.svg', '<?xml version="1.0" encoding="iso-8859-1"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [<!ENTITY ns "x">]><svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[a{}]]></style></svg>');
      const t = await z.file('[Content_Types].xml').async('string');
      z.file('[Content_Types].xml', t.replace(/<Types\b([^>]*)>/, '<Types$1><Default Extension="svg" ContentType="image/svg+xml"/>'));
    });
    const info = await FT.inspect('a.docx', picture);
    expect(info.markers).toContain('month');
    const out = await FT.fillDocx(picture, { month: 'November', summary: 'Good.' });
    expect(await docxText(out)).toContain('November');
    const disguised = await rezip(picture, async (z) => {
      const t = await z.file('[Content_Types].xml').async('string');
      z.file('[Content_Types].xml', t.replace(/<Types\b([^>]*)>/, '<Types$1><Override PartName="/word/media/logo.svg" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>'));
    });
    expect((await refusal('a.docx', disguised) || {}).reason).toBe('unreadable');
  });
});

describe('Arabic in a filled template (#218)', () => {
  const AR_MONTH = 'نوفمبر';
  const AR_SUMMARY = 'ارتفعت الإيرادات بنسبة أربعة في المئة هذا الشهر.';
  const AR_FIELDS = {
    month: AR_MONTH,
    summary: AR_SUMMARY,
    risks: ['إضراب في الميناء', 'أسعار الوقود'],
    table: { headers: ['المنطقة', 'المبيعات'], rows: [['الشمال', '1,350']] },
  };
  const EN_FIELDS = { month: 'November 2026', summary: 'Revenue rose 4%.', risks: ['Port strike'], table: { headers: ['Region', 'Sales'], rows: [['North', '1,350']] } };
  const paraOf = (xml, text) => xml.split('</w:p>').find((p) => p.includes(text)) || '';
  const sheetXml = (buf) => FT.unpack(buf).get('xl/worksheets/sheet1.xml').toString();

  it('Word: a mainly Arabic field is right-to-left, its runs are right-to-left with an Arabic font, and an Arabic table is mirrored', async () => {
    const g = await FT.generate({ type: 'docx', template: 'board-report.docx', direction: 'auto', fields: AR_FIELDS }, { filename: 'board-report.docx', bytes: wordTemplate });
    const parts = FT.unpack(g.buffer);
    const body = parts.get('word/document.xml').toString();
    const summary = paraOf(body, AR_SUMMARY);
    expect(summary).toMatch(/<w:bidi\/>/);
    expect(summary).toMatch(/<w:rtl\/>/);
    expect(summary).toMatch(/w:cs="Arial"/);
    expect(paraOf(body, 'إضراب في الميناء')).toMatch(/<w:bidi\/>/);
    expect(body).toMatch(/<w:bidiVisual\/>/);
    expect(paraOf(body, 'الشمال')).toMatch(/<w:rtl\/>/);
    const report = paraOf(body, 'Report for');
    expect(report).toMatch(/<w:rtl\/>/);
    expect(report).not.toMatch(/<w:bidi\/>/);
    const header = [...parts.keys()].find((k) => /^word\/header\d*\.xml$/.test(k));
    const letterhead = paraOf(parts.get(header).toString(), AR_MONTH);
    expect(letterhead).toMatch(/<w:rtl\/>/);
    expect(letterhead).not.toMatch(/<w:bidi\/>/);
    expect(docxText(g.buffer)).toContain(AR_SUMMARY);
  });

  it('Word: an explicit right-to-left direction sets every filled paragraph right-to-left', async () => {
    const out = await FT.fillDocx(wordTemplate, { month: 'November', summary: 'Revenue rose.' }, [], { direction: 'rtl' });
    const body = FT.unpack(out).get('word/document.xml').toString();
    expect(paraOf(body, 'Revenue rose.')).toMatch(/<w:bidi\/>/);
    expect(paraOf(body, 'Report for')).toMatch(/<w:bidi\/>/);
  });

  it('Word: English content, and Arabic content with the switch off, are filled as before', async () => {
    const plainEn = await FT.fillDocx(wordTemplate, EN_FIELDS);
    const autoEn = await FT.fillDocx(wordTemplate, EN_FIELDS, [], { direction: 'auto' });
    expect(FT.unpack(autoEn).get('word/document.xml').equals(FT.unpack(plainEn).get('word/document.xml'))).toBe(true);
    const offAr = FT.unpack(await FT.fillDocx(wordTemplate, AR_FIELDS)).get('word/document.xml').toString();
    expect(offAr).toContain(AR_SUMMARY);
    expect(offAr).not.toMatch(/<w:bidi\/>|<w:rtl\/>|<w:bidiVisual\/>/);
  });

  it('Word: the safety check still runs on a template filled with Arabic', async () => {
    const file = await withBody(wordTemplate, fieldRuns(instrRun(` INCLUDEPICTURE ${PIC} `)));
    await expect(FT.fillDocx(file, AR_FIELDS, [], { direction: 'auto' })).rejects.toMatchObject({ code: 'template_refused', reason: 'fields' });
  });

  it('Excel: a mainly Arabic sheet is shown right-to-left and Arabic cells read right-to-left', async () => {
    const g = await FT.generate({ type: 'xlsx', template: 'r.xlsx', direction: 'auto', fields: { month: AR_MONTH, lines: [['الشمال', 1350], ['الجنوب', 1100]] } }, { filename: 'r.xlsx', bytes: excelTemplate });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(g.buffer);
    const ws = wb.getWorksheet('Report');
    expect(ws.views[0]).toMatchObject({ rightToLeft: true });
    expect(ws.getCell('B1').alignment).toMatchObject({ readingOrder: 'rtl' });
    expect(ws.getCell('A5').alignment).toMatchObject({ readingOrder: 'rtl' });
    expect(ws.getCell('B5').value).toBe(1350);
    expect(ws.getCell('C3').value).toMatchObject({ formula: 'SUM(B5:B9)' });
  });

  it('Excel: English content, and Arabic content with the switch off, are filled as before', async () => {
    const en = { month: 'November', lines: [['North', 1350]] };
    expect(sheetXml(await FT.fillXlsx(excelTemplate, en, { direction: 'auto' }))).toBe(sheetXml(await FT.fillXlsx(excelTemplate, en)));
    const off = sheetXml(await FT.fillXlsx(excelTemplate, { month: AR_MONTH }));
    expect(off).not.toMatch(/rightToLeft|readingOrder/);
  });
});

const zlib = require('zlib');

function rawZip(entries, { countLess = 0, zip64 = false } = {}) {
  const locals = [];
  const centrals = [];
  let off = 0;
  const field = (id, body) => { const f = Buffer.alloc(4 + body.length); f.writeUInt16LE(id, 0); f.writeUInt16LE(body.length, 2); body.copy(f, 4); return f; };
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const local = Buffer.from(e.localName == null ? e.name : e.localName, 'utf8');
    const data = zlib.deflateRawSync(e.data);
    const crc = zlib.crc32(e.data);
    const extras = [];
    if (e.upath) {
      const head = Buffer.alloc(5);
      head.writeUInt8(1, 0);
      head.writeUInt32LE(zlib.crc32(name), 1);
      extras.push(field(0x7075, Buffer.concat([head, Buffer.from(e.upath, 'utf8')])));
    }
    if (e.ucomment) extras.push(field(0x6375, Buffer.concat([Buffer.from([1, 0, 0, 0, 0]), Buffer.from(e.ucomment, 'utf8')])));
    const extra = Buffer.concat(extras);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(local.length, 26); lh.writeUInt16LE(e.localOnly ? extra.length : 0, 28);
    locals.push(lh, local, e.localOnly ? extra : Buffer.alloc(0), data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(e.localOnly ? 0 : extra.length, 30); ch.writeUInt32LE(off, 42);
    centrals.push(ch, name, e.localOnly ? Buffer.alloc(0) : extra);
    off += 30 + local.length + (e.localOnly ? extra.length : 0) + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  const count = entries.length - countLess;
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  if (!zip64) return Buffer.concat([...locals, cd, eocd]);
  const rec = Buffer.alloc(56);
  rec.writeUInt32LE(0x06064b50, 0); rec.writeBigUInt64LE(44n, 4); rec.writeUInt16LE(45, 12); rec.writeUInt16LE(45, 14);
  rec.writeBigUInt64LE(BigInt(count), 24); rec.writeBigUInt64LE(BigInt(count), 32);
  rec.writeBigUInt64LE(BigInt(cd.length), 40); rec.writeBigUInt64LE(BigInt(off), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(off + cd.length), 8); loc.writeUInt32LE(1, 16);
  eocd.writeUInt16LE(0xffff, 8); eocd.writeUInt16LE(0xffff, 10); eocd.writeUInt32LE(0xffffffff, 12); eocd.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([...locals, cd, rec, loc, eocd]);
}

async function entriesOf(buf) {
  const z = await JSZip.loadAsync(buf);
  const out = [];
  for (const name of Object.keys(z.files)) {
    if (!z.files[name].dir) out.push({ name, data: await z.file(name).async('nodebuffer') });
  }
  return out;
}

const reasonOf = async (fn) => { try { await fn(); } catch (e) { return e.reason || e.message; } return null; };

describe('relationships are read the way the file\'s markup allows (#129)', () => {
  const withRel = (rel, part = 'word/_rels/document.xml.rels') => rezip(wordTemplate, async (z) => {
    const r = z.file(part) ? await z.file(part).async('string')
      : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    z.file(part, r.replace('</Relationships>', `${rel}</Relationships>`));
  });
  const IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
  const LINK = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
  const TEMPLATE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate';

  it.each([
    ['single quotes', `<Relationship Id='rIdX' Type='${IMAGE}' Target='file://host/share/a.png' TargetMode='External'/>`],
    ['mixed quotes', `<Relationship Id="rIdX" Type='${IMAGE}' Target="file://host/share/a.png" TargetMode='External'/>`],
    ['spaces around the equals sign', `<Relationship Id = "rIdX" Type = "${IMAGE}" Target = "file://host/share/a.png" TargetMode = "External" />`],
    ['entity-encoded values', `<Relationship Id="rIdX" Type="${IMAGE}" Target="file://host/share/a.png" TargetMode="&#69;xtern&#x61;l"/>`],
    ['a prefixed element', `<r:Relationship xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships" Id="rIdX" Type="${IMAGE}" Target="file://host/a.png" TargetMode="External"/>`],
  ])('refuses a linked image written with %s, at upload and when the file is built', async (_label, rel) => {
    const buf = await withRel(rel);
    expect((await refusal('a.docx', buf) || {}).reason).toBe('external');
    expect(await reasonOf(() => FT.fillDocx(buf, { month: 'x' }))).toBe('external');
  });

  it('refuses a remote template and a link to a network path written with single quotes or spaces', async () => {
    expect((await refusal('a.docx', await withRel(`<Relationship Id="rIdT" Type = '${TEMPLATE}' Target="\\\\host\\t.dotx" TargetMode="External"/>`, 'word/_rels/settings.xml.rels')) || {}).reason).toBe('external');
    expect((await refusal('a.docx', await withRel(`<Relationship Id='rIdL' Type='${LINK}' Target='file:///C:/a.docx' TargetMode='External'/>`)) || {}).reason).toBe('external');
    expect((await refusal('a.docx', await withRel(`<Relationship Id="rIdL" Type="${LINK.replace(/\//g, '&#x2F;')}" Target="&#92;&#92;host&#92;a" TargetMode="External"/>`)) || {}).reason).toBe('external');
  });

  it('refuses a relationship that gives a setting twice, and keeps an ordinary web link', async () => {
    expect((await refusal('a.docx', await withRel(`<Relationship Id="rIdX" Type="${IMAGE}" Target="a.png" TargetMode="Internal" TargetMode="External"/>`)) || {}).reason).toBe('unreadable');
    const web = await withRel(`<Relationship Id='rIdW' Type='${LINK}' Target='https://example.com/a' TargetMode='External'/>`);
    expect((await FT.inspect('a.docx', web)).markers).toContain('month');
  });
});

describe('the zip is read the way the filling library reads it (#129)', () => {
  const swapped = async (change) => {
    const list = await entriesOf(wordTemplate);
    const body = list.find((e) => e.name === 'word/document.xml');
    const evil = Buffer.from(body.data.toString('utf8').replace('<w:body>', '<w:body><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> INCLUDEPICTURE "\\\\\\\\host\\\\a.png" \\d </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'));
    return change(list, evil);
  };

  it('an ordinary file built the same way passes', async () => {
    const buf = rawZip(await entriesOf(wordTemplate));
    expect((await FT.inspect('a.docx', buf)).markers).toContain('month');
  });

  it('refuses a part renamed by a Unicode path field, at upload and when the file is built', async () => {
    const buf = await swapped((list, evil) => rawZip(list.map((e) => (e.name === 'word/document.xml' ? { name: 'word/media/a.png', upath: 'word/document.xml', data: evil } : e))));
    expect(Object.keys((await JSZip.loadAsync(buf)).files)).toContain('word/document.xml');
    expect((await refusal('a.docx', buf) || {}).reason).toBe('unreadable');
    expect(await reasonOf(() => FT.fillDocx(buf, {}))).toBe('unreadable');
    const local = await swapped((list, evil) => rawZip([...list, { name: 'word/media/b.png', upath: 'word/x.xml', data: evil, localOnly: true }]));
    expect((await refusal('a.docx', local) || {}).reason).toBe('unreadable');
    const comment = rawZip((await entriesOf(wordTemplate)).map((e, i) => (i === 0 ? { ...e, ucomment: 'x' } : e)));
    expect((await refusal('a.docx', comment) || {}).reason).toBe('unreadable');
  });

  it('refuses a part whose local name differs from its listed name', async () => {
    const buf = await swapped((list, evil) => rawZip([...list.filter((e) => e.name !== 'word/document.xml'), { name: 'word/media/a.png', localName: 'word/document.xml', data: evil }, list.find((e) => e.name === 'word/document.xml')].filter(Boolean)));
    expect((await refusal('a.docx', buf) || {}).reason).toBe('unreadable');
  });

  it('refuses two parts with the same name, also when they differ only in case', async () => {
    const twice = await swapped((list, evil) => rawZip([...list, { name: 'word/document.xml', data: evil }]));
    expect((await refusal('a.docx', twice) || {}).reason).toBe('unreadable');
    const cased = await swapped((list, evil) => rawZip([...list, { name: 'Word/Document.xml', data: evil }]));
    expect((await refusal('a.docx', cased) || {}).reason).toBe('unreadable');
  });

  it.each([
    ['a dot-dot step', 'word/media/../document.xml'],
    ['a dot step', 'word/./document.xml'],
    ['a double slash', 'word//document.xml'],
    ['a backslash', 'word\\document.xml'],
    ['a leading slash', '/word/document.xml'],
  ])('refuses a part name with %s', async (_label, name) => {
    const buf = await swapped((list, evil) => rawZip([...list.filter((e) => e.name !== 'word/document.xml'), { name, data: evil }, list.find((e) => e.name === 'word/document.xml')]));
    expect((await refusal('a.docx', buf) || {}).reason).toBe('unreadable');
  });

  it('reads a zip with a Zip64 end record, as .NET and Java writers make, and refuses one whose Zip64 record does not add up', async () => {
    const wide = rawZip(await entriesOf(wordTemplate), { zip64: true });
    expect(Object.keys((await JSZip.loadAsync(wide)).files)).toContain('word/document.xml');
    expect((await FT.inspect('a.docx', wide)).markers).toContain('month');
    const off = Buffer.from(wide);
    off.writeBigUInt64LE(off.readBigUInt64LE(off.length - 22 - 20 - 56 + 40) - 1n, off.length - 22 - 20 - 56 + 40);
    expect((await refusal('a.docx', off) || {}).reason).toBe('not_office');
  });

  it('refuses a central directory with more parts than it says, or with bytes in front of the zip', async () => {
    const hidden = await swapped((list, evil) => rawZip([...list, { name: 'word/glossary/document.xml', data: evil }], { countLess: 1 }));
    expect(Object.keys((await JSZip.loadAsync(hidden)).files)).toContain('word/glossary/document.xml');
    expect((await refusal('a.docx', hidden) || {}).reason).toBe('not_office');
    const prepended = Buffer.concat([Buffer.from('PK\u0003\u0004 not a part'), rawZip(await entriesOf(wordTemplate))]);
    expect(Object.keys((await JSZip.loadAsync(prepended)).files)).toContain('word/document.xml');
    expect((await refusal('a.docx', prepended) || {}).reason).toBe('not_office');
  });
});

describe('a template that would be slow or fail to fill is refused at upload (#129)', () => {
  const withDocument = (fn) => rezip(wordTemplate, async (z) => {
    const s = await z.file('word/document.xml').async('string');
    z.file('word/document.xml', fn(s));
  });
  const lines = (n) => Array.from({ length: n }, (_, i) => `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">line ${i}</w:t></w:r></w:p>`).join('');

  it('refuses a part with more than 10 MB of text quickly, at upload and when the file is built', async () => {
    const para = '<w:p><w:r><w:t xml:space="preserve">Line of ordinary text in a long policy document number</w:t></w:r></w:p>';
    const big = await withDocument((s) => s.replace('<w:body>', `<w:body>${para.repeat(Math.ceil((FT.PART_MAX_BYTES + 1024) / para.length))}`));
    expect(big.length).toBeLessThan(FT.FILE_MAX_BYTES);
    const t = Date.now();
    expect((await refusal('a.docx', big) || {}).reason).toBe('part_too_big');
    expect(await reasonOf(() => FT.fillDocx(big, {}))).toBe('part_too_big');
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it('refuses a part that unpacks to over 100 times its packed size', async () => {
    const packed = await rezip(wordTemplate, (z) => { z.file('word/media/blank.bin', Buffer.alloc(4 * 1024 * 1024)); });
    expect((await refusal('a.docx', packed) || {}).reason).toBe('zip_bomb');
  });

  const page = (n) => Array.from({ length: 12 }, (_, i) => `<w:p><w:pPr><w:pStyle w:val="Normal"/><w:spacing w:after="120" w:line="276" w:lineRule="auto"/><w:jc w:val="both"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr><w:t xml:space="preserve">Page ${n}, paragraph ${i}: the terms below apply to every order placed under this agreement.</w:t></w:r></w:p>`).join('');

  it('keeps an ordinary long template: 40 pages with 25 placeholders fill within the time limit', async () => {
    const marked = Array.from({ length: 25 }, (_, i) => `<w:p><w:r><w:t>{{f${i}}}</w:t></w:r></w:p>`).join('');
    const long = await withDocument((s) => s.replace('<w:body>', `<w:body>${marked}${Array.from({ length: 40 }, (_, n) => page(n)).join('')}`));
    expect(FT.testFillMs({})).toBe(3000);
    expect((await FT.inspect('a.docx', long, { testFill: { ms: 20000 } })).markers.length).toBeGreaterThanOrEqual(25);
    expect(FT.__trialWorkers()).toBe(0);
  }, 60000);

  it('refuses a template whose test fill runs past the time limit, and stops the fill', async () => {
    const marked = Array.from({ length: 20 }, (_, i) => `<w:p><w:r><w:t>{{f${i}}}</w:t></w:r></w:p>`).join('');
    const slow = await withDocument((s) => s.replace('<w:body>', `<w:body>${marked}${Array.from({ length: 300 }, (_, n) => page(n)).join('')}`));
    const t = Date.now();
    const e = await reasonOf(() => FT.inspect('a.docx', slow, { testFill: { ms: 300 } }));
    expect(e).toBe('too_complex');
    expect(Date.now() - t).toBeLessThan(15000);
    expect(FT.__trialWorkers()).toBe(0);
    expect(FT.testFillMs({ TEMPLATE_TEST_FILL_MS: '5000' })).toBe(5000);
    expect(FT.testFillMs({ TEMPLATE_TEST_FILL_MS: 'x' })).toBe(3000);
  }, 60000);

  it('runs at most a set number of test fills at once; one that waits too long is refused as busy', async () => {
    const marked = Array.from({ length: 20 }, (_, i) => `<w:p><w:r><w:t>{{f${i}}}</w:t></w:r></w:p>`).join('');
    const slow = await withDocument((s) => s.replace('<w:body>', `<w:body>${marked}${Array.from({ length: 300 }, (_, n) => page(n)).join('')}`));
    const first = reasonOf(() => FT.inspect('a.docx', slow, { testFill: { max: 1, ms: 1500 } }));
    const t = Date.now();
    const waited = await (async () => { try { await FT.inspect('a.docx', wordTemplate, { testFill: { max: 1, wait: 200 } }); } catch (e) { return e; } return null; })();
    expect(waited).toMatchObject({ code: 'template_refused', reason: 'busy', status: 503 });
    expect(waited.message).toBe(FT.REFUSALS.busy);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(await first).toBe('too_complex');
    expect(FT.__trialSlots()).toEqual({ running: 0, waiting: 0 });
    expect((await FT.inspect('a.docx', wordTemplate, { testFill: { max: 1, wait: 200 } })).markers).toContain('month');
    expect(FT.testFillsMax({})).toBe(2);
    expect(FT.testFillsMax({ TEMPLATE_TEST_FILLS_MAX: '4' })).toBe(4);
    expect(FT.testFillsMax({ TEMPLATE_TEST_FILLS_MAX: '0' })).toBe(2);
  }, 60000);

  it('a test fill that waits for a free slot runs once one is free', async () => {
    const marked = Array.from({ length: 20 }, (_, i) => `<w:p><w:r><w:t>{{f${i}}}</w:t></w:r></w:p>`).join('');
    const slow = await withDocument((s) => s.replace('<w:body>', `<w:body>${marked}${Array.from({ length: 300 }, (_, n) => page(n)).join('')}`));
    const first = reasonOf(() => FT.inspect('a.docx', slow, { testFill: { max: 1, ms: 500 } }));
    const second = FT.inspect('a.docx', wordTemplate, { testFill: { max: 1, wait: 20000 } });
    expect(FT.__trialSlots()).toEqual({ running: 1, waiting: 1 });
    expect(await first).toBe('too_complex');
    expect((await second).markers).toContain('month');
    expect(FT.__trialSlots()).toEqual({ running: 0, waiting: 0 });
  }, 60000);

  it('refuses a template whose test fill fails, with a plain message', async () => {
    const deep = await rezip(wordTemplate, (z) => { z.file('customXml/item1.xml', `<?xml version="1.0"?>${'<a>'.repeat(6000)}${'</a>'.repeat(6000)}`); });
    const e = await refusal('a.docx', deep);
    expect(e).toMatchObject({ code: 'template_refused', reason: 'cannot_fill', status: 400 });
    expect(e.message).toBe(FT.REFUSALS.cannot_fill);
  });

  it('a passed check is kept by the file\'s sha256 and the checker version, so building does not check again', async () => {
    const fresh = await withDocument((s) => s.replace('<w:body>', '<w:body><w:p><w:r><w:t>cache test</w:t></w:r></w:p>'));
    expect(FT.__checked.has('docx', fresh)).toBe(false);
    await FT.inspect('a.docx', fresh);
    expect(FT.__checked.has('docx', fresh)).toBe(true);
    expect(FT.__checked.has('xlsx', fresh)).toBe(false);
    expect(FT.__checked.key('docx', fresh)).toMatch(new RegExp(`^${FT.CHECKER_VERSION}:docx:[0-9a-f]{64}$`));
    const bad = await rezip(fresh, (z) => { z.file('word/vbaProject.bin', 'vba'); });
    await refusal('a.docx', bad);
    expect(FT.__checked.has('docx', bad)).toBe(false);
  });
});
