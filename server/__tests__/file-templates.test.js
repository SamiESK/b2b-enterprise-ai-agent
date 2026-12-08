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
