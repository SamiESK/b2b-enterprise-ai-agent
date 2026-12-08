import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';

const require_ = createRequire(import.meta.url);
const C = require_('../fileChecks');
const { makeOffice } = require_('./fixtures/makeOffice');

const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const rel = (body) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
const pdfWith = (body) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n')]);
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

  it('the type the runner named must match what the file is', () => {
    expect(C.contentCheck('docx', makeOffice('xlsx'))).toBe('type');
    expect(C.contentCheck('xlsx', makeOffice('xlsx'))).toBe(null);
  });
});

describe('made CSV and SVG files', () => {
  it('a CSV cell that would run as a formula is refused, numbers and plain text pass', () => {
    const bad = ['name,link\nx,=HYPERLINK("https://example.com","click")\n', "a\n+cmd|' /C calc'!A0\n", 'a;b\n1;@SUM(1+1)\n',
      'a\tb\n1\t-2+3+cmd|x!A0\n', 'a,b\n1," =1+1"\n', 'a\n\uff1dSUM(1)\n'];
    for (const text of bad) expect([text, C.contentCheck('csv', Buffer.from(text))]).toEqual([text, 'csv_formula']);
    expect(C.contentCheck('csv', Buffer.from('name,change,share\nA,-5,+3.5%\nB,-0.25,1e-3\nC,-,"a, b"\nD,x=y,email@example.com\n'))).toBe(null);
    expect(C.contentCheck('txt', Buffer.from('=1+1\n'))).toBe(null);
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
    ];
    for (const t of bad) expect([t, C.contentCheck('svg', Buffer.from(t))]).toEqual([t, 'svg_active']);
    const ok = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><clipPath id="p1"><rect/></clipPath></defs><g clip-path="url(#p1)"><use xlink:href="#p1"/></g><image href="data:image/png;base64,iVBORw0KGgo="/></svg>';
    expect(C.contentCheck('svg', Buffer.from(ok))).toBe(null);
    expect(C.contentCheck('svg', Buffer.from('just words'))).toBe('type');
  });
});
