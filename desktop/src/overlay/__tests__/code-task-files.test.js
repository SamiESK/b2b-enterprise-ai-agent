import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { cardFor, slotFor, filesReady } from '../../shared/file-cards.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const req = createRequire(import.meta.url);
const L = req(path.join(D, 'lib', 'attachLimits.js'));
const FP = req(path.join(D, 'lib', 'fileParse.js'));
const AP = req(path.join(D, 'lib', 'attachPayload.js'));
const ExcelJS = req(req.resolve('exceljs', { paths: [D] }));
let dir;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'qm-code-task-')); });

const made = (filename, source = 'code_task') => ({ filename, base64: 'QUJD', size: 3, spec: { type: 'pdf', filename, source } });
const ready = (file) => ({ _file: file, _driveFile: file });
const overlayReady = (file) => ({ _driveFile: file });
const pending = (filename) => ({ _driveFile: { spec: { type: 'pdf', filename } } });

describe('one card for each file of an answer', () => {
  it('a second and a third file each get their own card and their own place', () => {
    const cards = [];
    const places = [];
    for (const name of ['part-1.pdf', 'part-2.pdf', 'cover.png']) {
      const file = made(name);
      expect(cardFor(cards, file)).toBe(null);
      places.push(slotFor(cards.length));
      cards.push(ready(file));
    }
    expect(places).toEqual(['w3', 'w3.1', 'w3.2']);
    expect(cards.map((c) => c._file.filename)).toEqual(['part-1.pdf', 'part-2.pdf', 'cover.png']);
  });

  it('the same file sent again goes to its own card, not to a new one', () => {
    const cards = [ready(made('part-1.pdf')), overlayReady(made('part-2.pdf'))];
    expect(cardFor(cards, made('part-2.pdf'))).toBe(cards[1]);
    expect(cardFor(cards, made('part-1.pdf'))).toBe(cards[0]);
  });

  it('a file written from a [FILE] block still fills the card that was waiting for it', () => {
    const waiting = pending('report.pdf');
    const doc = { filename: 'report.pdf', base64: 'QUJD', size: 3, spec: { type: 'pdf', filename: 'report' } };
    expect(cardFor([waiting], doc)).toBe(waiting);
    expect(cardFor([waiting], { filename: 'charts.pdf', base64: 'QUJD', size: 3 })).toBe(waiting);
  });

  it('a file made by a program never takes the card of another file', () => {
    const waiting = pending('report.pdf');
    const full = ready({ filename: 'report.pdf', base64: 'QUJD', spec: { type: 'pdf' } });
    expect(cardFor([waiting], made('qr.png'))).toBe(null);
    expect(cardFor([full], made('qr.png'))).toBe(null);
    expect(cardFor([full], { filename: 'other.pdf', base64: 'QUJD', spec: { type: 'pdf' } })).toBe(null);
  });

  it('counts a card once when it is found twice, and takes nothing for no file', () => {
    const card = ready(made('a.pdf'));
    expect(cardFor([card, card], made('a.pdf'))).toBe(card);
    expect(cardFor([card], null)).toBe(null);
    expect(cardFor(null, made('a.pdf'))).toBe(null);
  });

  it('the files that came while the answer was still streaming are all placed when it ends', () => {
    const a = made('a.pdf');
    const b = made('b.pdf');
    const again = { ...made('a.pdf'), size: 9 };
    expect(filesReady([a, b], b)).toEqual([a, b]);
    expect(filesReady([a, b, again], again)).toEqual([again, b]);
    expect(filesReady(null, a)).toEqual([a]);
    expect(filesReady([], null)).toEqual([]);
    expect(filesReady([{}, null], undefined)).toEqual([]);
  });

  it('both windows place the cards that way', () => {
    const overlay = read('src/overlay/ipc-handlers.js');
    expect(overlay).toContain("import { cardFor, slotFor } from '../shared/file-cards.js';");
    expect(overlay).toContain('const existing = cardFor(cards, file);');
    expect(overlay).toContain('_ovRun.attach(slotFor(cards.length), card);');
    expect(overlay).toContain('else if (_lastCard && _lastCard.parentElement) _lastCard.after(card);');
    expect(overlay).not.toContain("const existing = lastAi.querySelector('[data-file-card]')");
    const strip = read('src/strip/ipc-handlers.js');
    expect(strip).toContain('window._qm_filesReady = [...(window._qm_filesReady || []), file];');
    expect(strip).toContain("const existing = cardFor(lastBubble.querySelectorAll('[data-file-card]'), file);");
    const conv = read('src/strip/conv-renderer.js');
    expect(conv).toContain('const _ready = filesReady(window._qm_filesReady, window._qm_lastFileReady);');
    expect(conv).toContain('_ready.forEach((f, i) => _place(slotFor(i), buildFileCard(f)));');
    expect(conv).toContain('run.attach(slotFor(cards.length), buildFileCard(file));');
    expect(conv.match(/window\._qm_filesReady = null;/g).length).toBe(3);
  });

  it('the app tells the server it shows a card for each file, on every way a question is sent', () => {
    for (const f of ['ipc/conversations.js', 'ipc/strip.js', 'ipc/pill.js']) expect(read(f)).toMatch(/sourceChips:\s+true,\n\s+fileCards:\s+true,/);
  });
});

describe('the attached file itself goes to the server, beside its text', () => {
  it('the limits: 5 MB for one file, 12 MB for one message', () => {
    expect(L.ATTACH_ORIGINAL_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(L.ATTACH_ORIGINALS_TOTAL_BYTES).toBe(12 * 1024 * 1024);
  });

  it('an Excel file is read as text and kept whole', async () => {
    const f = path.join(dir, 'book.xlsx');
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Sales').addRows([['region', 'total'], ['north', 5]]);
    await wb.xlsx.writeFile(f);
    const r = await FP.parseFileAt(f);
    expect(r.type).toBe('text');
    expect(r.content).toContain('--- Sheet: Sales ---\nregion,total\nnorth,5');
    expect(Buffer.from(r.originalBase64, 'base64').equals(readFileSync(f))).toBe(true);
    expect(r.originalLeftOut).toBeUndefined();
  });

  it('a file over the limit is not kept whole, and says so', () => {
    const f = path.join(dir, 'big.bin');
    writeFileSync(f, Buffer.alloc(16, 1));
    expect(FP._original(f, 16)).toEqual({ originalBase64: Buffer.alloc(16, 1).toString('base64') });
    expect(FP._original(f, 16, Buffer.from('given'))).toEqual({ originalBase64: Buffer.from('given').toString('base64') });
    expect(FP._original(f, L.ATTACH_ORIGINAL_MAX_BYTES + 1)).toEqual({ originalLeftOut: 'too_large' });
    expect(FP._original(path.join(dir, 'gone.pdf'), 16)).toEqual({});
  });

  it('PDF, Word and Excel are the types kept whole; a text file and a picture are sent as before', async () => {
    const src = read('lib/fileParse.js');
    expect(src.match(/\.\.\._original\(/g).length).toBe(4);
    expect(src).toContain('..._original(filePath, stat.size, buf) };');
    const f = path.join(dir, 'notes.txt');
    writeFileSync(f, 'plain');
    expect(await FP.parseFileAt(f)).toEqual({ type: 'text', name: 'notes.txt', content: 'plain', preview: 'plain' });
  });

  it('the file goes as data on its entry in files, and a document without it is sent exactly as before', () => {
    const whole = Buffer.from('%PDF-1.4 the file').toString('base64');
    const built = AP.build({ attachments: [
      { type: 'text', name: 'a.pdf', content: 'text of a', originalBase64: whole },
      { type: 'text', name: 'notes.txt', content: 'text of notes' },
      { type: 'text', name: 'huge.pdf', content: 'text of huge', originalLeftOut: 'too_large' },
    ] });
    const payload = AP.applyToPayload({}, built);
    expect(payload.files).toEqual([
      { name: 'a.pdf', content: 'text of a', data: whole },
      { name: 'notes.txt', content: 'text of notes' },
      { name: 'huge.pdf', content: 'text of huge', dataLeftOut: 'too_large' },
    ]);
    expect(payload).not.toHaveProperty('fileText');
    const one = AP.applyToPayload({}, AP.build({ attachments: [{ type: 'text', name: 'a.pdf', content: 'text of a', originalBase64: whole }] }));
    expect(one).toEqual({ files: [{ name: 'a.pdf', content: 'text of a', data: whole }], fileText: 'text of a', fileName: 'a.pdf' });
  });

  it('files past the total for one message keep their text and say the file was left out', () => {
    const b64 = (n) => Buffer.alloc(n, 7).toString('base64');
    const docs = [1, 2, 3].map((n) => ({ name: `f${n}.pdf`, content: `t${n}`, originalBase64: b64(300) }));
    const sent = AP.docsForSending([...docs, { name: 'small.pdf', content: 't4', originalBase64: b64(90) }], 700);
    expect(sent.map((d) => [d.name, d.content, d.data ? 'data' : d.dataLeftOut])).toEqual([
      ['f1.pdf', 't1', 'data'], ['f2.pdf', 't2', 'data'], ['f3.pdf', 't3', 'too_large'], ['small.pdf', 't4', 'data'],
    ]);
    expect(AP.docsForSending(null)).toEqual([]);
  });

  it('the strip and the voice path send it the same way', () => {
    expect(read('src/strip/run-command.js')).toContain('content: f.content, originalBase64: f.originalBase64, originalLeftOut: f.originalLeftOut }))');
    const strip = read('ipc/strip.js');
    expect(strip).toContain("textCmdPayload.files = require('../lib/attachPayload').docsForSending(_docs);");
    expect(strip).toContain('if (_whole[0].data || _whole[0].dataLeftOut) textCmdPayload.files = _whole;');
    expect(read('ipc/pill.js')).toContain('if (_whole[0].data || _whole[0].dataLeftOut) aiPayload.files = _whole;');
  });
});

describe('the whole files fit the request, and go only where code tasks are on', () => {
  const SF = req(path.join(D, 'lib', 'serverFeatures.js'));
  const store = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) }; };
  const b64 = (n) => Buffer.alloc(n, 7).toString('base64');
  const payload = () => ({
    command: 'merge these',
    attachImages: [{ data: b64(3000), mimeType: 'image/png' }],
    files: [{ name: 'a.pdf', content: 'text a', data: b64(600) }, { name: 'b.pdf', content: 'text b', data: b64(600) }, { name: 'c.pdf', content: 'text c', dataLeftOut: 'too_large' }],
  });

  it('with code tasks off, no whole file is sent and the documents go exactly as before', () => {
    const p = payload();
    expect(AP.fitOriginals(p, { originals: false })).toEqual({ sent: 0, leftOut: 0, dropped: 2 });
    expect(p.files).toEqual([{ name: 'a.pdf', content: 'text a' }, { name: 'b.pdf', content: 'text b' }, { name: 'c.pdf', content: 'text c' }]);
  });

  it('the pictures and the whole files share one budget for the request', () => {
    const p = payload();
    const base = AP.sizeOf({ ...p, files: p.files.map(({ name, content, dataLeftOut }) => ({ name, content, ...(dataLeftOut ? { dataLeftOut } : {}) })) });
    const r = AP.fitOriginals(p, { originals: true, budget: base + 900 });
    expect(r).toEqual({ sent: 1, leftOut: 1, dropped: 0 });
    expect(p.files.map((f) => (f.data ? 'data' : f.dataLeftOut))).toEqual(['data', 'too_large', 'too_large']);
    const all = payload();
    expect(AP.fitOriginals(all, { originals: true, budget: base + 5000 })).toEqual({ sent: 2, leftOut: 0, dropped: 0 });
    const pics = payload();
    pics.attachImages.push({ data: b64(20000), mimeType: 'image/png' });
    expect(AP.fitOriginals(pics, { originals: true, budget: base + 5000 })).toEqual({ sent: 0, leftOut: 2, dropped: 0 });
  });

  it('the budget is 20 MB, under the server\'s 25 MB body limit, and counts a screen capture buffer as base64', () => {
    expect(L.REQUEST_BODY_BUDGET_BYTES).toBe(20 * 1024 * 1024);
    expect(AP.sizeOf(Buffer.alloc(300))).toBe(402);
    expect(AP.sizeOf({ a: 'xy' })).toBe(2 + 1 + 4 + 4);
    expect(AP.fitOriginals({ files: [{ name: 'n', content: 't' }] })).toEqual({ sent: 0, leftOut: 0, dropped: 0 });
    expect(AP.fitOriginals({})).toEqual({ sent: 0, leftOut: 0, dropped: 0 });
  });

  it('code tasks count as on only when the server said so, and a switch for other features keeps it', () => {
    SF._reset();
    expect(SF.isSet('codeTasks')).toBe(false);
    SF.init({ store: store() });
    expect(SF.isSet('codeTasks')).toBe(false);
    SF.apply({ voice: { on: true }, dailyBrief: { on: true } });
    expect(SF.isSet('codeTasks')).toBe(false);
    SF.apply({ voice: { on: true }, codeTasks: { on: true } });
    expect(SF.isSet('codeTasks')).toBe(true);
    SF.refused('voice');
    expect(SF.isSet('codeTasks')).toBe(true);
    expect(SF.isOn('voice')).toBe(false);
    SF.apply({ voice: { on: true }, codeTasks: { on: false } });
    expect(SF.isSet('codeTasks')).toBe(false);
    expect(SF.isSet('voice')).toBe(false);
    SF._reset();
  });

  it('each send path fits the files just before the request goes out', () => {
    expect(read('ipc/strip.js')).toContain("require('../lib/attachPayload').fitOriginals(textCmdPayload);\n      require('./assistant').logRequest(textCmdPayload);");
    expect(read('ipc/pill.js')).toContain("require('../lib/attachPayload').fitOriginals(aiPayload);\n        require('./assistant').logRequest(aiPayload);");
    expect(read('ipc/conversations.js')).toContain("require('../lib/attachPayload').fitOriginals(payload);\n      require('./assistant').logRequest(payload);");
  });
});
