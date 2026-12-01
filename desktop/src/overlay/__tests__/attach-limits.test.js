import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// "So what if someone wants to send a file that is greater than 25mb?"
// (2026-11-08). A file over 20 MB was refused, Word and Excel over 5 MB, and
// only the first 60,000 characters of a file's text went, without saying so.
// Now: 100 MB for any file; its text whole up to 200,000 characters (the
// screen's budget), cut with a note past that; a big workbook read as a
// stream and a big text file only as far as it is sent.
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const req = createRequire(import.meta.url);
const L = req(path.join(D, 'lib', 'attachLimits.js'));
const FP = req(path.join(D, 'lib', 'fileParse.js'));
const ExcelJS = req(req.resolve('exceljs', { paths: [D] }));
let dir;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'qm-attach-')); });

describe('the limits', () => {
  it('100 MB for any file; the text is the screen\'s 200,000-character budget', () => {
    expect(L.ATTACH_MAX_BYTES).toBe(100 * 1024 * 1024);
    expect(L.ATTACH_TEXT_MAX).toBe(req(path.join(D, 'lib', 'contextBudget.js')).SCREEN_TEXT_MAX);
    expect(L.ATTACH_TEXT_MAX).toBe(200000);
    expect(L.megabytes(L.ATTACH_MAX_BYTES)).toBe('100 MB');
  });

  it('the picker checks that limit, and Word and Excel have no smaller one', () => {
    const files = read('ipc/files.js');
    expect(files).toContain('if (stat.size > ATTACH_MAX_BYTES) {');
    expect(files).toContain('throw new Error(`File too large (max ${megabytes(ATTACH_MAX_BYTES)}): ${name}`);');
    expect(files).not.toMatch(/20 \* 1024 \* 1024|max 20 MB/);
    expect(FP.ARCHIVE_MAX_SIZE).toBe(L.ATTACH_MAX_BYTES);
    expect(read('lib/fileParse.js')).not.toMatch(/max 5 MB|slice\(0, 60000\)/);
  });
});

describe('a file\'s text goes whole up to the budget, and a cut says so', () => {
  it('a text file under the budget: whole', async () => {
    const f = path.join(dir, 'notes.md');
    writeFileSync(f, '# Plan\n\n- one\n- two\n');
    expect((await FP.parseFileAt(f)).content).toBe('# Plan\n\n- one\n- two');
  });

  it('over the budget: cut there, with how much was left', async () => {
    const f = path.join(dir, 'big.csv');
    writeFileSync(f, 'id,name\n'.concat('1,Ana\n'.repeat(50000)));   // 300,008 characters
    const c = (await FP.parseFileAt(f)).content;
    expect(c.length).toBeLessThan(200100);
    expect(c).toMatch(/\[… context truncated: [\d,]+ more characters were not included\]$/);
  });

  it('a text file far over it is read only as far as it is sent', async () => {
    const f = path.join(dir, 'huge.log');
    writeFileSync(f, 'a line of the log\n'.repeat(120000));   // 2.16 MB
    const t0 = Date.now();
    const c = FP._textFileHead(f, 2160000);
    expect(c.length).toBeLessThan(200100);
    expect(c.endsWith('[… context truncated: the rest of the file was not included]')).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('a big workbook is read as a stream', () => {
  it('as the in-memory reader writes it: every sheet as CSV', async () => {
    const f = path.join(dir, 'book.xlsx');
    const wb = new ExcelJS.Workbook();
    const a = wb.addWorksheet('Budget'); a.addRow(['Item', 'Cost', 'Note']); a.addRow(['Flights', 7200, 'with "quotes", commas']); a.addRow(['Hotel', 6400]);
    const b = wb.addWorksheet('People'); b.addRow(['Name']); b.addRow(['Ana']);
    await wb.xlsx.writeFile(f);
    const inMemory = (await FP.parseFileAt(f)).content;
    expect(await FP._xlsxTextStreaming(ExcelJS, f)).toBe(inMemory);
  });

  it('it stops at the budget and says the rest was not included', async () => {
    const f = path.join(dir, 'rows.xlsx');
    const wb = new ExcelJS.Workbook();
    const s = wb.addWorksheet('Rows');
    for (let i = 0; i < 12000; i++) s.addRow([i, `name ${i}`, 'x'.repeat(20)]);
    await wb.xlsx.writeFile(f);
    const c = await FP._xlsxTextStreaming(ExcelJS, f);
    expect(c.length).toBeLessThan(200100);
    expect(c.endsWith('[… context truncated: the rest of the workbook was not included]')).toBe(true);
  });

  it('a workbook over 5 MB takes that path', () => {
    expect(L.XLSX_STREAM_ABOVE).toBe(5 * 1024 * 1024);
    expect(read('lib/fileParse.js')).toContain('if (stat.size > XLSX_STREAM_ABOVE) {\n      const content = await _xlsxTextStreaming(ExcelJS, resolved);');
  });
});
