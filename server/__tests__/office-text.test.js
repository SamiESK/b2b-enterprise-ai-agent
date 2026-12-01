import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const T = require('../integrations/officeText');

// Reading a OneDrive / SharePoint file (ADR 0043). Graph gives a file's bytes,
// never its text, and the server had no reader for Word or PowerPoint. These
// run the reader on real files the `docx` and `exceljs` packages write, and on
// a deck built entry by entry the way PowerPoint stores one.

/** A zip of the given entries: { name, data, deflate? }. CRC is not checked by the reader. */
function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data);
    const body = e.deflate ? zlib.deflateRawSync(raw) : raw;
    const usize = e.usize != null ? e.usize : raw.length;
    const name = Buffer.from(e.name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(e.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(usize, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(e.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(usize, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const slide = (...paras) => `<?xml version="1.0"?><p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>${paras.map((t) => `<p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp>`).join('')}</p:spTree></p:cSld></p:sld>`;

describe('a Word document', () => {
  it('reads the text of a real .docx: paragraphs, a table, special characters', async () => {
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell } = require('docx');
    const doc = new Document({ sections: [{ children: [
      new Paragraph({ children: [new TextRun('Q3 plan & budget'), new TextRun({ text: ' <draft>', bold: true })] }),
      new Paragraph('Hiring: two designers, one PM.'),
      new Table({ rows: [new TableRow({ children: [new TableCell({ children: [new Paragraph('Item')] }), new TableCell({ children: [new Paragraph('Cost')] })] }),
        new TableRow({ children: [new TableCell({ children: [new Paragraph('Laptops')] }), new TableCell({ children: [new Paragraph('$12,000')] })] })] }),
      new Paragraph('Café, naïve — “quoted”'),
    ] }] });
    const buf = await Packer.toBuffer(doc);
    const r = await T.extractText({ name: 'Q3 Plan.docx', buffer: buf });
    expect(r.kind).toBe('Word document');
    expect(r.text).toContain('Q3 plan & budget <draft>');
    expect(r.text).toContain('Hiring: two designers, one PM.');
    expect(r.text).toMatch(/Laptops\s+\$12,000/);
    expect(r.text).toContain('Café, naïve — “quoted”');
    expect(r.text).not.toMatch(/<w:|xmlns/);
  });
});

describe('a PowerPoint deck', () => {
  it('reads every slide in order, numbered as PowerPoint numbers them', async () => {
    const buf = zip([
      { name: '[Content_Types].xml', data: '<Types/>' },
      { name: 'ppt/slides/slide10.xml', data: slide('Thanks'), deflate: true },
      { name: 'ppt/slides/slide2.xml', data: slide('Revenue up 12%', 'Churn &lt; 2%'), deflate: true },
      { name: 'ppt/slides/slide1.xml', data: slide('Q3 Review') },
    ]);
    const r = await T.extractText({ name: 'deck.pptx', buffer: buf });
    expect(r.kind).toBe('PowerPoint deck');
    expect(r.text).toBe('Slide 1:\nQ3 Review\n\nSlide 2:\nRevenue up 12%\nChurn < 2%\n\nSlide 10:\nThanks');
  });
});

describe('an Excel workbook', () => {
  it('reads each sheet as CSV', async () => {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const a = wb.addWorksheet('Budget');
    a.addRow(['Item', 'Cost']); a.addRow(['Laptops', 12000]); a.addRow(['Desks, chairs', 3400]);
    const b = wb.addWorksheet('Notes');
    b.addRow(['Approved by "Dana"']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await T.extractText({ name: 'budget.xlsx', buffer: buf });
    expect(r.kind).toBe('Excel workbook');
    expect(r.text).toBe('Sheet "Budget":\nItem,Cost\nLaptops,12000\n"Desks, chairs",3400\n\nSheet "Notes":\n"Approved by ""Dana"""');
  });
});

describe('text, and what it cannot read', () => {
  it('plain text as it is, HTML without its tags', async () => {
    expect((await T.extractText({ name: 'a.txt', buffer: Buffer.from('one\r\ntwo\n') })).text).toBe('one\ntwo');
    expect((await T.extractText({ name: 'p.html', buffer: Buffer.from('<html><head><style>x{}</style></head><body><p>Hi &amp; bye</p><p>2</p></body></html>') })).text).toBe('Hi & bye\n2');
    expect((await T.extractText({ name: 'data', mime: 'application/json', buffer: Buffer.from('{"a":1}') })).text).toBe('{"a":1}');
  });

  it('a PDF, an image or an old binary format says so instead of guessing', async () => {
    const pdf = await T.extractText({ name: 'contract.pdf', buffer: Buffer.from('%PDF-1.4') });
    expect(pdf).toMatchObject({ kind: 'PDF', text: '' });
    expect(pdf.note).toMatch(/The text of a PDF in OneDrive or SharePoint can't be read yet/);
    expect((await T.extractText({ name: 'photo.png', mime: 'image/png', buffer: Buffer.alloc(4) })).note).toMatch(/image/);
    expect((await T.extractText({ name: 'old.doc', buffer: Buffer.alloc(4) })).note).toMatch(/old format/);
  });

  it('kinds by name or by type', () => {
    expect(T.fileKind('x.DOCX')).toBe('Word document');
    expect(T.fileKind('x', 'application/vnd.openxmlformats-officedocument.presentationml.presentation')).toBe('PowerPoint deck');
    expect(T.fileKind('notes.md')).toBe('text file');
    expect(T.fileKind('a.zip')).toBe('.zip file');
  });
});

describe('a file built to hurt it', () => {
  it('a part that inflates past the limit is refused, whatever size it declares', () => {
    const bomb = zip([{ name: 'word/document.xml', data: Buffer.alloc(T.MAX_ENTRY_BYTES + 1024), deflate: true, usize: 100 }]);
    expect(bomb.length).toBeLessThan(200000);
    expect(() => T.docxText(bomb)).toThrow();
  });

  it('a part that declares more than the limit is not inflated at all', () => {
    const big = zip([{ name: 'word/document.xml', data: 'x', usize: T.MAX_ENTRY_BYTES + 1 }]);
    expect(() => T.docxText(big)).toThrow(/too large/);
  });

  it('a file past the size limit is not read', async () => {
    const r = await T.extractText({ name: 'huge.docx', buffer: Buffer.alloc(T.MAX_FILE_BYTES + 1) });
    expect(r.note).toMatch(/too large/);
  });

  it('not a zip, or a Word file without its body, throws a plain error', () => {
    expect(() => T.docxText(Buffer.from('hello world, not a zip at all'))).toThrow(/not a zip/);
    expect(() => T.docxText(zip([{ name: 'other.xml', data: '<x/>' }]))).toThrow(/not a Word document/);
  });
});
