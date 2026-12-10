import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';

const require_ = createRequire(import.meta.url);
const C = require_('../fileChecks');
const { makeOffice } = require_('./fixtures/makeOffice');
const { pdfFile, packedPdf } = require_('./fixtures/plainPdf');

const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const rel = (body) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
const pdfWith = (body) => pdfFile([body]);
const DOC_RELS = 'word/_rels/document.xml.rels';

describe('made PDF files', () => {
  it('actions hidden by name escapes, links, attachments and forms are refused', () => {
    const bad = {
      'escaped_js.pdf': '1 0 obj\n<< /Type /Catalog /OpenAction << /S /J#61vaScript /J#53 (app.alert(1)) >> >>\nendobj',
      'escaped_launch.pdf': '1 0 obj\n<< /S /L#61#75nch /F (cmd.exe) >>\nendobj',
      'nul_launch.pdf': '1 0 obj\n<< /S /L#61unch\u0000/F (cmd.exe) >>\nendobj',
      'open_uri.pdf': '1 0 obj\n<< /Type /Catalog /OpenAction << /S /URI /URI (https://example.com/x) >> >>\nendobj',
      'link.pdf': '4 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.com) >> >>\nendobj',
      'open_ref.pdf': '1 0 obj\n<< /Type /Catalog /OpenAction 5 0 R >>\nendobj',
      'page_aa.pdf': '3 0 obj\n<< /Type /Page /AA << /O 6 0 R >> >>\nendobj',
      'submit.pdf': '1 0 obj\n<< /S /SubmitForm /F (https://example.com) >>\nendobj',
      'import.pdf': '1 0 obj\n<< /S /ImportData /F (x.fdf) >>\nendobj',
      'gotor.pdf': '1 0 obj\n<< /S /GoToR /F (x.pdf) >>\nendobj',
      'attached.pdf': '1 0 obj\n<< /Type /EmbeddedFile /Length 1 >>\nstream\nx\nendstream\nendobj',
      'richmedia.pdf': '1 0 obj\n<< /Subtype /RichMedia >>\nendobj',
      'xfa.pdf': '1 0 obj\n<< /AcroForm << /XFA 7 0 R >> >>\nendobj',
    };
    for (const [name, body] of Object.entries(bad)) expect([name, C.pdfCheck(pdfWith(body))]).toEqual([name, 'pdf_active']);
  });

  it('compressed object streams, cross-reference streams and encryption are refused as not checkable', () => {
    const packed = zlib.deflateSync(Buffer.from('5 0 << /S /JavaScript /JS (app.alert(1)) >>'));
    const objStm = (type) => Buffer.concat([Buffer.from(`2 0 obj\n<< /Type /${type} /N 1 /First 4 /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`), packed, Buffer.from('\nendstream\nendobj')]);
    expect(C.pdfCheck(pdfWith(objStm('ObjStm')))).toBe('unchecked');
    expect(C.pdfCheck(pdfWith(objStm('O#62jStm')))).toBe('unchecked');
    expect(C.pdfCheck(pdfWith('9 0 obj\n<< /Type /XRef /Size 10 /W [1 2 1] >>\nstream\n\nendstream\nendobj'))).toBe('unchecked');
    expect(C.pdfCheck(Buffer.from('%PDF-1.5\ntrailer\n<< /Root 1 0 R /XRefStm 900 >>\n%%EOF\n'))).toBe('unchecked');
    expect(C.pdfCheck(Buffer.from('%PDF-1.5\ntrailer\n<< /Root 1 0 R /Encrypt 8 0 R >>\n%%EOF\n'))).toBe('unchecked');
  });

  it('packed objects are refused even when the streams are not named', () => {
    const bare = packedPdf();
    const text = bare.toString('latin1');
    for (const word of ['ObjStm', 'XRef', 'JavaScript', '/JS', 'OpenAction', '\nxref']) expect([word, text.includes(word)]).toEqual([word, false]);
    expect(zlib.inflateSync(bare.subarray(text.indexOf('stream\n') + 7, text.indexOf('\nendstream'))).toString('latin1')).toContain('/OpenAction 3 0 R');
    expect(C.pdfCheck(bare)).toBe('unchecked');
    expect(C.contentCheck('pdf', bare)).toBe('unchecked');
    expect(C.pdfCheck(packedPdf({ streamType: '/Type /ObjStm ', tableType: '/Type /XRef ' }))).toBe('unchecked');
  });

  it('a PDF must end in a plain cross-reference table', () => {
    const page = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj';
    const good = pdfFile([page]);
    const goodText = good.toString('latin1');
    const table = goodText.indexOf('xref\n');
    const packed = zlib.deflateSync(Buffer.from('3 0 << /S /JavaScript /JS (app.alert(1)) >>'));
    const stream = (dict) => Buffer.concat([Buffer.from(`2 0 obj${dict}`, 'latin1'), Buffer.from('\nstream\n'), packed, Buffer.from('\nendstream\nendobj')]);
    const swap = (from, to) => Buffer.from(goodText.replace(from, to), 'latin1');
    const update = Buffer.concat([good, Buffer.from('2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n')]);
    const bad = {
      'no_startxref.pdf': Buffer.from(`${goodText.slice(0, goodText.indexOf('startxref'))}%%EOF\n`, 'latin1'),
      'startxref_at_object.pdf': swap(`startxref\n${table}`, 'startxref\n9'),
      'startxref_past_end.pdf': swap(`startxref\n${table}`, 'startxref\n999999'),
      'startxref_comment.pdf': swap('startxref\n', 'startxref %x\n'),
      'startxref_twice.pdf': swap('startxref\n', 'startxref\n9\n%%EOF\nstartxref\n'),
      'prev_at_object.pdf': pdfFile([page], { prev: 9 }),
      'prev_by_reference.pdf': pdfFile([page, `2 0 obj\n${table}\nendobj`], { trailer: '/Root 1 0 R /Prev 2 0 R' }),
      'prev_escaped.pdf': pdfFile([page], { trailer: '/Root 1 0 R /Pre#76 9' }),
      'prev_comment.pdf': pdfFile([page], { trailer: '/Root 1 0 R /Prev %x\n9' }),
      'object_stream.pdf': pdfFile([page, stream(`\n<< /N 1 /First 4 /Filter /FlateDecode /Length ${packed.length} >>`)]),
      'object_stream_escaped.pdf': pdfFile([page, stream('\n<< /#4E 1 /F#69rst 4 /Filter /FlateDecode >>')]),
      'object_stream_by_reference.pdf': pdfFile([page, stream('\n<< /N 3 0 R /First 4 0 R /Filter /FlateDecode >>')]),
      'object_stream_after_words.pdf': pdfFile([page, stream('\n<< /N 1 /Note (5 0 obj >> stream\n) /Hex <6f626a> /First 4 >>')]),
      'object_stream_after_comment.pdf': pdfFile([page, stream('%x\n<< /N 1 % >> endobj\n /First 4 >>%y\r')]),
      'object_stream_nested.pdf': pdfFile([page, stream('\n<< /DecodeParms << /Columns 1 >> /First 4 /N 1 >>')]),
      'table_stream.pdf': pdfFile([page, stream(`\n<< /W [1 2 1] /Size 3 /Root 1 0 R /Length ${packed.length} >>`)]),
      'table_stream_as_update.pdf': Buffer.concat([update, stream(`\n<< /W [1 2 1] /Index [2 2] /Size 4 /Root 1 0 R /Prev ${table} >>`), Buffer.from(`\nstartxref\n${update.length}\n%%EOF\n`)]),
    };
    for (const [name, data] of Object.entries(bad)) expect([name, C.pdfCheck(data)]).toEqual([name, 'unchecked']);
    const outline = pdfFile([
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>\nendobj',
      '3 0 obj\n<< /Type /Outlines /First 4 0 R /Last 5 0 R /Count 2 >>\nendobj',
      '4 0 obj\n<< /Title (One) /Parent 3 0 R /Next 5 0 R /Dest [6 0 R /Fit] >>\nendobj',
      '5 0 obj\n<< /Title (Two) /Parent 3 0 R /Prev 4 0 R /Dest [6 0 R /Fit] >>\nendobj',
      '7 0 obj\n<< /N 3 /Alternate /DeviceRGB /Length 4 >>\nstream\nabcd\nendstream\nendobj',
      '8 0 obj\n<< /Type /Font /Subtype /CIDFontType2 /W [0 [600 600]] /DW 1000 >>\nendobj',
      '9 0 obj\n<< /FunctionType 0 /Size [2] /BitsPerSample 8 /Length 2 >>\nstream\nab\nendstream\nendobj',
    ]);
    const updated = Buffer.concat([update, Buffer.from(`xref\n2 1\n${String(good.length).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 3 /Root 1 0 R /Prev ${table} >>\nstartxref\n${update.length}\n%%EOF\n`)]);
    for (const [name, data] of Object.entries({ 'plain.pdf': good, 'outline.pdf': outline, 'updated.pdf': updated })) expect([name, C.pdfCheck(data)]).toEqual([name, null]);
  });

  it('more ways to write an action name are refused', () => {
    const bad = {
      'first_letter.pdf': '1 0 obj\n<< /S /#4AavaScript /#4A#53 (app.alert(1)) >>\nendobj',
      'no_spaces.pdf': '1 0 obj\n<</S/JavaScript/JS(app.alert(1))>>\nendobj',
      'name_by_reference.pdf': '1 0 obj\n<< /S 2 0 R /F (cmd.exe) >>\nendobj\n2 0 obj\n/Launch\nendobj',
      'open_comment.pdf': '1 0 obj\n<< /Type /Catalog /OpenAction %x\n5 0 R >>\nendobj',
      'open_escaped.pdf': '1 0 obj\n<< /Type /Catalog /Open#41ction 5 0 R >>\nendobj',
      'update.pdf': '1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n1 0 obj\n<< /Type /Catalog /AA << /WC 5 0 R >> >>\nendobj',
    };
    for (const [name, body] of Object.entries(bad)) expect([name, C.pdfCheck(pdfWith(body))]).toEqual([name, 'pdf_active']);
  });

  it('the check stays fast on a file built to slow it down', () => {
    for (const body of ['obj<<'.repeat(40_000), 'obj<<('.repeat(40_000), 'trailer<<('.repeat(30_000)]) {
      const t = Date.now();
      expect(C.pdfCheck(pdfWith(body))).toBe('unchecked');
      expect(Date.now() - t).toBeLessThan(5000);
    }
    const t = Date.now();
    expect(C.pdfCheck(pdfWith(`1 0 obj\n<< /Length 150000 >>\nstream\n${'q 1 0 0 1 0 0 cm Q\n'.repeat(7500)}endstream\nendobj`))).toBe(null);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('the check stays fast when a string or a comment never ends', () => {
    const plain = (mid) => {
      const body = `%PDF-1.7\n${mid}\n`;
      return Buffer.from(`${body}xref\n0 1\n0000000000 65535 f \nstartxref\n${body.length}\n%%EOF\n`, 'latin1');
    };
    for (const mid of ['obj<< <x'.repeat(200_000), 'obj<</A <x'.repeat(200_000), 'obj%'.repeat(400_000), 'obj '.repeat(400_000)]) {
      const t = Date.now();
      C.pdfCheck(plain(mid));
      expect([mid.slice(0, 10), Date.now() - t < 1000]).toEqual([mid.slice(0, 10), true]);
    }
    expect(C.pdfCheck(plain('obj<< <x'.repeat(200_000)))).toBe('unchecked');
    expect(C.pdfCheck(plain('1 0 obj\n<< /Type /Catalog /ID [<ab> <cd>] >>\nendobj'))).toBe(null);
  });

  it('plain view actions and words in the text pass', () => {
    expect(C.pdfCheck(pdfWith('1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction [3 0 R /Fit] >>\nendobj'))).toBe(null);
    expect(C.pdfCheck(pdfWith('4 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /GoTo /D [3 0 R /Fit] >> >>\nendobj'))).toBe(null);
    expect(C.pdfCheck(pdfWith('5 0 obj\n<< /Length 30 >>\nstream\nBT (A JSON report) Tj ET\nendstream\nendobj'))).toBe(null);
  });
});

describe('made Office files', () => {
  const bad = {
    'template.docx': [makeOffice('docx', { 'word/_rels/settings.xml.rels': rel(`<Relationship Id="r1" Type="${RT}attachedTemplate" Target="file://host/share/t.dotm" TargetMode="External"/>`) }), 'office_external'],
    'template_inside.docx': [makeOffice('docx', { 'word/_rels/settings.xml.rels': rel(`<Relationship Id="r1" Type="${RT}attachedTemplate" Target="t.dotx"/>`) }), 'office_external'],
    'mode_escaped.docx': [makeOffice('docx', { [DOC_RELS]: rel(`<Relationship Id="r1" Type="${RT}image" Target="https://example.com/a.png" TargetMode="&#69;xternal"/>`) }), 'office_external'],
    'link.xlsx': [makeOffice('xlsx', { 'xl/worksheets/_rels/sheet1.xml.rels': rel(`<Relationship Id='r1' Type='${RT}hyperlink' Target='https://example.com' TargetMode = 'External'/>`) }), 'office_external'],
    'unc.pptx': [makeOffice('pptx', { 'ppt/slides/_rels/slide1.xml.rels': rel(`<Relationship Id="r1" Type="${RT}image" Target="\\\\host\\share\\a.png"/>`) }), 'office_external'],
    'utf16.docx': [makeOffice('docx', { [DOC_RELS]: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(rel(`<Relationship Id="r1" Type="${RT}frame" Target="https://example.com" TargetMode="External"/>`), 'utf16le')]) }), 'office_external'],
    'ole.docx': [makeOffice('docx', { 'word/embeddings/oleObject1.bin': Buffer.from([0xd0, 0xcf, 0x11, 0xe0]) }), 'office_active'],
    'ole_rel.pptx': [makeOffice('pptx', { 'ppt/slides/_rels/slide1.xml.rels': rel(`<Relationship Id="r1" Type="${RT}oleObject" Target="../embeddings/x.xlsx"/>`) }), 'office_active'],
    'activex.docx': [makeOffice('docx', { 'word/activeX/activeX1.xml': '<ax/>' }), 'office_active'],
    'activex_type.xlsx': [makeOffice('xlsx', {}, { typesExtra: '<Default Extension="ax" ContentType="application/vnd.ms-office.activeX+xml"/>' }), 'office_active'],
    'other_embed.pptx': [makeOffice('pptx', { 'ppt/embeddings/run.exe': Buffer.from('MZ') }), 'office_active'],
    'macro_embed.pptx': [makeOffice('pptx', { 'ppt/embeddings/Book1.xlsx': makeOffice('xlsx', { 'xl/vbaProject.bin': 'x' }) }), 'macro'],
    'link_embed.pptx': [makeOffice('pptx', { 'ppt/embeddings/Book1.xlsx': makeOffice('xlsx', { 'xl/_rels/workbook.xml.rels': rel(`<Relationship Id="r9" Type="${RT}externalLink" Target="externalLinks/externalLink1.xml"/>`) }) }), 'office_external'],
    'dde.docx': [makeOffice('docx', {}, { mainXml: '<w:document><w:r><w:instrText>DD</w:instrText></w:r><w:r><w:instrText xml:space="preserve">EAUTO c:\\\\windows\\\\cmd.exe "/c calc"</w:instrText></w:r></w:document>' }), 'office_active'],
    'dde_comment.docx': [makeOffice('docx', {}, { mainXml: '<w:document><w:instrText>D<!-- x -->DE x</w:instrText></w:document>' }), 'office_active'],
    'include.docx': [makeOffice('docx', { 'word/header1.xml': '<w:hdr><w:fldSimple w:instr=" INCLUDEPICTURE &quot;https://example.com/a.png&quot; \\\\d"/></w:hdr>' }), 'office_external'],
    'include_ref.docx': [makeOffice('docx', {}, { mainXml: '<w:document><w:instrText>&#73;NCLUDETEXT "x.docx"</w:instrText></w:document>' }), 'office_external'],
    'mailmerge.docx': [makeOffice('docx', { 'word/settings.xml': '<w:settings><w:mailMerge><w:connectString w:val="x"/></w:mailMerge></w:settings>' }), 'office_external'],
    'ole_element.docx': [makeOffice('docx', {}, { mainXml: '<w:document><w:object><o:OLEObject Type="Link" ProgID="Excel"/></w:object></w:document>' }), 'office_active'],
    'dde.xlsx': [makeOffice('xlsx', { 'xl/worksheets/sheet1.xml': "<worksheet><c r='A1'><f>cmd|' /C calc'!A0</f></c></worksheet>" }), 'office_active'],
    'web.xlsx': [makeOffice('xlsx', { 'xl/worksheets/sheet1.xml': '<worksheet><c r="A1"><f>WEBSERVICE("https://example.com")</f></c></worksheet>' }), 'office_external'],
    'name.xlsx': [makeOffice('xlsx', {}, { mainXml: '<workbook><definedNames><definedName name="x">HYPERLINK("https://example.com")</definedName></definedNames></workbook>' }), 'office_external'],
    'external.xlsx': [makeOffice('xlsx', { 'xl/externalLinks/externalLink1.xml': '<externalLink/>' }), 'office_active'],
    'query.xlsx': [makeOffice('xlsx', { 'xl/connections.xml': '<connections/>' }), 'office_active'],
    'program.pptx': [makeOffice('pptx', { 'ppt/slides/slide1.xml': '<p:sld><a:hlinkClick r:id="" action="ppaction://program"/></p:sld>' }), 'office_active'],
    'doctype.docx': [makeOffice('docx', {}, { mainXml: '<!DOCTYPE x [<!ENTITY e SYSTEM "https://example.com">]><w:document>&e;</w:document>' }), 'unchecked'],
    'twice.docx': [makeOffice('docx', { 'Word/document.xml': '<x/>' }), 'type'],
  };

  it('external links, remote templates, OLE and ActiveX parts, calling fields and formulas are refused', () => {
    for (const [name, [data, why]] of Object.entries(bad)) expect([name, C.officeType(data)]).toEqual([name, { reason: why }]);
  });

  it('plain files with inside links, page fields, sums and an embedded clean workbook pass', () => {
    const good = {
      pptx: makeOffice('pptx', { 'ppt/slides/slide1.xml': '<p:sld><a:hlinkClick r:id="" action="ppaction://hlinkshowjump?jump=nextslide"/></p:sld>', 'ppt/printerSettings/printerSettings1.bin': Buffer.alloc(10), 'ppt/embeddings/Book1.xlsx': makeOffice('xlsx') }),
      docx: makeOffice('docx', { [DOC_RELS]: rel(`<Relationship Id="r1" Type="${RT}image" Target="media/image1.png"/>`) }, { mainXml: '<w:document><w:fldSimple w:instr=" PAGE "/><w:instrText> NUMPAGES </w:instrText></w:document>' }),
      xlsx: makeOffice('xlsx', { 'xl/worksheets/sheet1.xml': '<worksheet><c r="A3"><f>SUM(A1:A2)</f></c></worksheet>' }),
    };
    for (const [type, data] of Object.entries(good)) expect(C.officeType(data)).toEqual({ type });
  });

  it('add-ins (web extensions) are refused by relationship, content type and part', () => {
    const MS = 'http://schemas.microsoft.com/office/2011/relationships/';
    const bad = {
      'panes_rel.docx': makeOffice('docx', { '_rels/.rels': rel(`<Relationship Id="r9" Type="${MS}webextensiontaskpanes" Target="word/taskpanes.xml"/>`) }),
      'addin_rel.xlsx': makeOffice('xlsx', { 'xl/_rels/workbook.xml.rels': rel(`<Relationship Id="r9" Type="${MS}webextension" Target="addin1.xml"/>`) }),
      'addin_part.pptx': makeOffice('pptx', { 'ppt/webextensions/webextension1.xml': '<we:webextension/>' }),
      'addin_type.docx': makeOffice('docx', {}, { typesExtra: '<Override PartName="/word/addin1.xml" ContentType="application/vnd.ms-office.webextension+xml"/>' }),
      'panes_type.xlsx': makeOffice('xlsx', {}, { typesExtra: '<Override PartName="/xl/panes.xml" ContentType="application/vnd.ms-office.webextensiontaskpanes+xml"/>' }),
    };
    for (const [name, data] of Object.entries(bad)) expect([name, C.officeType(data)]).toEqual([name, { reason: 'office_active' }]);
  });

  it('a DOCTYPE or CDATA is found in UTF-16 parts too', () => {
    const doctype = '<!DOCTYPE x [<!ENTITY e SYSTEM "https://example.com">]><w:document>&e;</w:document>';
    const cdata = '<w:document><w:instrText><![CDATA[DDEAUTO x]]></w:instrText></w:document>';
    const be = (t) => Buffer.from(t, 'utf16le').swap16();
    const bad = {
      le_bom: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(doctype, 'utf16le')]),
      le: Buffer.from(doctype, 'utf16le'),
      be_bom: Buffer.concat([Buffer.from([0xfe, 0xff]), be(cdata)]),
      be: be(cdata),
      utf32: Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), Buffer.from([...doctype].flatMap((ch) => [ch.charCodeAt(0), 0, 0, 0]))]),
    };
    for (const [name, xml] of Object.entries(bad)) expect([name, C.officeType(makeOffice('docx', {}, { mainXml: xml }))]).toEqual([name, { reason: 'unchecked' }]);
    expect(C.officeType(makeOffice('docx', {}, { mainXml: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<w:document>x</w:document>', 'utf16le')]) }))).toEqual({ type: 'docx' });
  });

  it('comments and instructions are skipped exactly as before', () => {
    const cases = {
      pi: ['<w:document><w:instrText>D<?x y?>DE x</w:instrText></w:document>', 'office_active'],
      open_comment: ['<w:document><!-- <w:instrText>D<?x?>DE x</w:instrText></w:document>', 'office_active'],
      open_pi: ['<w:document><? <w:instrText>D<!-- y -->DE x</w:instrText></w:document>', 'office_active'],
      hidden: ['<w:document><!-- <w:instrText>DDE x</w:instrText> --></w:document>', null],
      arrow: ['<w:document><!--><w:instrText>DDE x</w:instrText>--></w:document>', null],
    };
    for (const [name, [xml, why]] of Object.entries(cases)) {
      expect([name, C.officeType(makeOffice('docx', {}, { mainXml: xml }))]).toEqual([name, why ? { reason: why } : { type: 'docx' }]);
    }
  });

  it('the check stays fast on parts built to slow it down', () => {
    const timed = (kind, xml) => {
      const data = makeOffice(kind, kind === 'xlsx' ? { 'xl/worksheets/sheet1.xml': xml } : {}, kind === 'docx' ? { mainXml: xml } : {});
      const t = Date.now();
      return [C.officeType(data), Date.now() - t];
    };
    for (const filler of ['<!--', '<?', '<!--<?']) {
      const [got, took] = timed('docx', `<w:document>${filler.repeat(1_000_000)}`);
      expect([filler, got]).toEqual([filler, { type: 'docx' }]);
      expect(took).toBeLessThan(1000);
    }
    for (const [kind, filler] of [['docx', '<w:instrText '], ['docx', '<w:instrText>'], ['docx', 'instr="'], ['xlsx', '<f '], ['xlsx', '<definedName '], ['xlsx', '<x:f '], ['xlsx', '<f>']]) {
      const [got, took] = timed(kind, `<w:document>${filler.repeat(Math.floor(4_000_000 / filler.length))}`);
      expect([filler, got]).toEqual([filler, { type: kind }]);
      expect(took).toBeLessThan(3000);
    }
    const [got, took] = timed('docx', `<w:document>${'<!--'.repeat(1_000_000)}--><w:instrText>DDE x</w:instrText>`);
    expect(got).toEqual({ reason: 'office_active' });
    expect(took).toBeLessThan(1000);
  });

  it('a part over the part cap is not checked', () => {
    expect(C.officeType(makeOffice('docx', { 'word/media/big.png': Buffer.alloc(32_000_001) }))).toEqual({ reason: 'unchecked' });
    expect(C.officeType(makeOffice('docx', { 'word/media/fits.png': Buffer.alloc(1000) }))).toEqual({ type: 'docx' });
  });

  it('the type the runner named must match what the file is', () => {
    expect(C.contentCheck('docx', makeOffice('xlsx'))).toBe('type');
    expect(C.contentCheck('xlsx', makeOffice('xlsx'))).toBe(null);
  });
});

describe('made CSV and SVG files', () => {
  it('a CSV cell that would run as a formula is kept as text, numbers and plain text are left alone', () => {
    const cases = {
      'name,link\nx,=HYPERLINK("https://example.com","click")\n': 'name,link\nx,\'=HYPERLINK("https://example.com","click")\n',
      "a\n+cmd|' /C calc'!A0\n": "a\n'+cmd|' /C calc'!A0\n",
      'a;b\n1;@SUM(1+1)\n': "a;b\n1;'@SUM(1+1)\n",
      'a\tb\n1\t-2+3+cmd|x!A0\n': "a\tb\n1\t'-2+3+cmd|x!A0\n",
      'a,b\n1," =1+1"\n': 'a,b\n1,"\' =1+1"\n',
      'a\n＝SUM(1)\n': "a\n'＝SUM(1)\n",
      'a,b\r\n"=1+1",""" =2"\r\n': 'a,b\r\n"\'=1+1",""" =2"\r\n',
      'a,b\n"=SUM(A1,\nB1)",2\n': 'a,b\n"\'=SUM(A1,\nB1)",2\n',
      'a;b\n1;=1+1,"=2+2"\n': 'a;b\n1;\'=1+1,"\'=2+2"\n',
      '=1+1': "'=1+1",
      'change,name\n-5,2+cmd|x!A0\n': "change,name\n'-5,2+cmd|x!A0\n",
      'change;name\n-5;=1+1\n': "change;name\n-5;'=1+1\n",
      'sep=|\nx|=HYPERLINK("https://example.com")\n': 'sep=|\nx|\'=HYPERLINK("https://example.com")\n',
      '"SEP=:"\r\nx:@SUM(1+1)\r\n': '"SEP=:"\r\nx:\'@SUM(1+1)\r\n',
    };
    for (const [text, safe] of Object.entries(cases)) {
      expect([text, C.contentCheck('csv', Buffer.from(text))]).toEqual([text, 'csv_formula']);
      const out = C.csvSafe(Buffer.from(text));
      expect([text, out.toString()]).toEqual([text, safe]);
      expect([text, C.contentCheck('csv', out)]).toEqual([text, null]);
      expect(C.csvSafe(out)).toBe(out);
    }
    expect(C.csvSafe(Buffer.from('﻿a\n=1+1\n')).equals(Buffer.from("﻿a\n'=1+1\n"))).toBe(true);
    expect(C.contentCheck('txt', Buffer.from('=1+1\n'))).toBe(null);
    for (const text of ['sep=a\nxa=1+1\n', 'sep==\nx\n', 'sep="\nx\n', 'sep=\nx\n']) {
      expect([text, C.csvSafe(Buffer.from(text)), C.contentCheck('csv', Buffer.from(text))]).toEqual([text, null, 'csv_formula']);
    }
  });

  it('ordinary cells that start with a sign do not refuse the file', () => {
    const list = Buffer.from('name,amount,phone,note,handle\nA,"-1,234.50",+44 20 7946 0958,- buy milk,@alice\n');
    expect(C.csvSafe(list).toString()).toBe('name,amount,phone,note,handle\nA,"-1,234.50",\'+44 20 7946 0958,\'- buy milk,\'@alice\n');
    const good = Buffer.from('name,change,share\nA,-5,+3.5%\nB,-0.25,1e-3\nC,-,"a, b"\nD,x=y,email@example.com\nE,"-1,234.50","+1.234.567,89"\nF,-.5,+1e5\n'
      + '-5,abc,2024-01-02\n"-1,234.50",+44,x\n+3.5%;note;-2\n-7\tabc\n"-1,5 kg"\n');
    expect(C.contentCheck('csv', good)).toBe(null);
    expect(C.csvSafe(good)).toBe(good);
    for (const cell of ['-1,234.50+cmd|x!A0', '+1e5x', '-1 2', '-A1', '+.', '-,', '-5,SUM(1)', "-5;'file:///x.ods'#$S.A1", '- a, b']) {
      expect([cell, C.csvSafe(Buffer.from(`a\n"${cell}"\n`)).toString()]).toEqual([cell, `a\n"'${cell}"\n`]);
    }
  });

  it('the SVG check stays fast on whitespace after a tag start', () => {
    const pad = ' \t\n'.repeat(1_400_000);
    for (const head of ['<svg xmlns="http://www.w3.org/2000/svg"><', '<svg xmlns="http://www.w3.org/2000/svg"></', '<svg xmlns="http://www.w3.org/2000/svg"><a href=', '<svg xmlns="http://www.w3.org/2000/svg"><a style="fill:url(']) {
      const t = Date.now();
      C.contentCheck('svg', Buffer.from(head + pad));
      expect([head, Date.now() - t < 1000]).toEqual([head, true]);
    }
    expect(C.contentCheck('svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><  /  \n script>x</script></svg>'))).toBe('svg_active');
    expect(C.contentCheck('svg', Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><a href = ' https://example.com'/></svg>"))).toBe('svg_active');
    expect(C.contentCheck('svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><a href = " #x"/></svg>'))).toBe(null);
  });

  it('an SVG with a script or an outside reference is refused here too', () => {
    const bad = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><rect/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://example.com/a)"/></svg>',
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
      '<?xml version="1.0" encoding="utf-7"?><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:image-set(\'https://example.com/a.png\' 1x)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>rect { background: -webkit-image-set("a.png" 1x) }</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:IMAGE-SET (&quot;a.png&quot; 1x)"/></svg>',
    ];
    for (const t of bad) expect([t, C.contentCheck('svg', Buffer.from(t))]).toEqual([t, 'svg_active']);
    const ok = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><clipPath id="p1"><rect/></clipPath></defs><g clip-path="url(#p1)"><use xlink:href="#p1"/></g><image href="data:image/png;base64,iVBORw0KGgo="/></svg>';
    expect(C.contentCheck('svg', Buffer.from(ok))).toBe(null);
    expect(C.contentCheck('svg', Buffer.from('just words'))).toBe('type');
  });
});
