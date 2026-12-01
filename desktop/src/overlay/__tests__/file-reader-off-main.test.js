/** @vitest-environment node */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Picking a file in the strip brought up the beachball, and the cursor stalled
// (2026-10-22). parse-file read the file on the main process's thread: pdf.js's
// first load alone held it about 1.7 s, a small PDF another half second, and
// every window and the global input hook wait on that thread. Files are now
// read in their own utility process (lib/fileParseHost.js + fileParseWorker.js);
// the reading code itself (lib/fileParse.js) is unchanged.

const require = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const { parseFileAt } = require(path.join(DESKTOP, 'lib/fileParse.js'));
const { createFileParseHost, PARSE_TIMEOUT_MS } = require(path.join(DESKTOP, 'lib/fileParseHost.js'));

// A one-page PDF saying "Hello QuickMind", with a correct cross-reference table.
function tinyPdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const text = 'BT /F1 18 Tf 20 100 Td (Hello QuickMind) Tj ET';
  objs[3] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

describe('the reading code (lib/fileParse.js), unchanged by the move', () => {
  let dir;
  const file = (name, body) => { const p = path.join(dir, name); writeFileSync(p, body); return p; };
  beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'qm-parse-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads text and CSV as text, with a preview', async () => {
    const r = await parseFileAt(file('notes.txt', '  Ship the strip fix.  \n'));
    expect(r).toEqual({ type: 'text', name: 'notes.txt', content: 'Ship the strip fix.', preview: 'Ship the strip fix.' });
    expect((await parseFileAt(file('t.csv', 'a,b\n1,2'))).content).toBe('a,b\n1,2');
  });

  it('reads the text out of a PDF', async () => {
    const r = await parseFileAt(file('hello.pdf', tinyPdf()));
    expect(r.type).toBe('text');
    expect(r.content).toMatch(/Hello QuickMind/);
  }, 30000);

  it('refuses .xls and unknown types with a message for the user', async () => {
    await expect(parseFileAt(file('old.xls', 'x'))).rejects.toThrow(/re-save "old\.xls" as \.xlsx/);
    await expect(parseFileAt(file('a.zip', 'x'))).rejects.toThrow('Unsupported file type: .zip');
  });
});

// A stand-in for Electron's utility process: records what it is sent, and the
// test answers for it.
function fakeFork() {
  const children = [];
  const fork = (modulePath) => {
    const c = new EventEmitter();
    c.modulePath = modulePath;
    c.sent = [];
    c.killed = false;
    c.postMessage = (m) => c.sent.push(m);
    c.kill = () => { c.killed = true; c.emit('exit', null); };
    children.push(c);
    return c;
  };
  return { fork, children };
}
const quiet = { log() {}, warn() {} };

describe('the file reader process (lib/fileParseHost.js)', () => {
  it('sends the checked path, and each answer settles its own request', async () => {
    const { fork, children } = fakeFork();
    const host = createFileParseHost({ fork, workerPath: '/w.js', parseInProcess: () => { throw new Error('not used'); }, log: quiet });
    const a = host.parse('/u/a.pdf', '/real/a.pdf');
    const b = host.parse('/u/b.txt', '/real/b.txt');
    expect(children).toHaveLength(1);   // one process for both
    const [ma, mb] = children[0].sent;
    expect(ma).toMatchObject({ filePath: '/u/a.pdf', resolved: '/real/a.pdf' });
    children[0].emit('message', { id: mb.id, ok: true, result: { type: 'text', content: 'b' } });
    children[0].emit('message', { id: ma.id, ok: false, error: "Couldn't read this PDF" });
    await expect(b).resolves.toEqual({ type: 'text', content: 'b' });
    await expect(a).rejects.toThrow("Couldn't read this PDF");
  });

  it('warm() starts the process and has it load pdf.js', () => {
    const { fork, children } = fakeFork();
    const host = createFileParseHost({ fork, workerPath: '/w.js', parseInProcess: () => {}, log: quiet });
    host.warm();
    expect(children[0].sent).toEqual([{ type: 'warm' }]);
  });

  it('gives up on a file that takes too long, and restarts the process for the next', async () => {
    const { fork, children } = fakeFork();
    const timers = [];
    const host = createFileParseHost({
      fork, workerPath: '/w.js', parseInProcess: () => {}, log: quiet,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {},
    });
    const p = host.parse('/u/huge.pdf', '/real/huge.pdf');
    const t = timers.find((x) => x.ms === PARSE_TIMEOUT_MS);
    t.fn();
    await expect(p).rejects.toThrow(/took too long/);
    expect(children[0].killed).toBe(true);
    host.parse('/u/next.txt', '/real/next.txt');
    expect(children).toHaveLength(2);
  });

  it('a crash fails what was being read, and the next file starts a new process', async () => {
    const { fork, children } = fakeFork();
    const host = createFileParseHost({ fork, workerPath: '/w.js', parseInProcess: () => {}, log: quiet });
    const p = host.parse('/u/a.pdf', '/real/a.pdf');
    children[0].emit('exit', 11);
    await expect(p).rejects.toThrow(/file reader stopped/);
    host.parse('/u/b.pdf', '/real/b.pdf');
    expect(children).toHaveLength(2);
  });

  it('only when the process cannot start is the file read in-process, so attaching still works', async () => {
    const host = createFileParseHost({
      fork: () => { throw new Error('utility process unavailable'); },
      workerPath: '/w.js', log: quiet,
      parseInProcess: async (f, r) => ({ type: 'text', name: f, content: r }),
    });
    await expect(host.parse('/u/a.txt', '/real/a.txt')).resolves.toEqual({ type: 'text', name: '/u/a.txt', content: '/real/a.txt' });
  });
});

describe('wired: nothing reads a file on the main thread', () => {
  const files = read('ipc/files.js');

  it('ipc/files.js loads no parsing library, and parse-file hands over after its checks', () => {
    expect(files).not.toMatch(/pdfjs-dist|@napi-rs\/canvas|require\(["']mammoth["']\)|require\(["']exceljs["']\)|require\(["']pdf-parse["']\)/);
    const handler = files.slice(files.indexOf('ipcMain.handle("parse-file"'), files.indexOf('ipcMain.on("strip-file-attached"'));
    // The size check (100 MB since 2026-11-08, lib/attachLimits.js) still comes first.
    const checks = ['fs.realpathSync(filePath)', '_allowedPaths.has(resolved)', 'stat.size > ATTACH_MAX_BYTES'].map((c) => handler.indexOf(c));
    const handed = handler.indexOf('return fileParseHost.parse(filePath, resolved);');
    for (const c of checks) { expect(c).toBeGreaterThan(-1); expect(handed).toBeGreaterThan(c); }
  });

  it('the picker warms the reader before it opens', () => {
    const picker = files.slice(files.indexOf('ipcMain.handle("open-file-picker"'));
    expect(picker.indexOf('fileParseHost.warm();')).toBeGreaterThan(-1);
    expect(picker.indexOf('fileParseHost.warm();')).toBeLessThan(picker.indexOf('dialog.showOpenDialog('));
  });

  it('the reader is an Electron utility process running fileParseWorker.js', () => {
    const host = read('lib/fileParseHost.js');
    expect(host).toMatch(/utilityProcess\.fork\(modulePath, \[\], \{ serviceName: 'QuickMind File Reader', stdio: 'pipe' \}\)/);
    expect(host).toMatch(/workerPath: pathMod\.join\(__dirname, 'fileParseWorker\.js'\)/);
    const worker = read('lib/fileParseWorker.js');
    expect(worker).toMatch(/process\.parentPort\.on\('message'/);
    expect(worker).toMatch(/await parseFileAt\(filePath, resolved\)/);
  });
});
