import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FILES_JS = path.join(D, 'ipc', 'files.js');
const require_ = createRequire(import.meta.url);
const read = (p) => readFileSync(path.join(D, p), 'utf8');

describe('Download on a file card saves the file and does not open it', () => {
  let origLoad, handlers, opened, shown, dir;

  beforeEach(() => {
    handlers = {};
    opened = [];
    shown = [];
    dir = mkdtempSync(path.join(tmpdir(), 'dl-'));
    const fakeElectron = {
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: () => {} },
      dialog: {},
      shell: { openPath: async (p) => { opened.push(p); return ''; }, showItemInFolder: (p) => { shown.push(p); } },
      app: { on: () => {}, isPackaged: false, getPath: () => dir },
    };
    origLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') return fakeElectron;
      return origLoad.call(this, request, ...rest);
    };
    delete require_.cache[require_.resolve(FILES_JS)];
    require_(FILES_JS).register({});
  });

  afterEach(() => {
    Module._load = origLoad;
    delete require_.cache[require_.resolve(FILES_JS)];
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves to Downloads and opens nothing', async () => {
    const r = await handlers['file:download'](null, { filename: 'Deck.pptx', base64: Buffer.from('x').toString('base64') });
    expect(r.success).toBe(true);
    expect(r.path).toBe(path.join(dir, 'Deck.pptx'));
    expect(existsSync(r.path)).toBe(true);
    await new Promise((res) => setTimeout(res, 0));
    expect(opened).toEqual([]);
    expect(shown).toEqual([]);
  });

  it('opens it only when the caller asks', async () => {
    const r = await handlers['file:download'](null, { filename: 'Notes.pdf', base64: 'eA==', open: true });
    await new Promise((res) => setTimeout(res, 0));
    expect(opened).toEqual([r.path]);
  });

  it('the cards ask for a plain save; the preloads pass open only when asked', () => {
    for (const p of ['preload.js', 'preload-strip.js']) {
      expect(read(p), p).toContain("ipcRenderer.invoke('file:download', { filename, base64, silent: !!(opts && opts.silent), open: !!(opts && opts.open) })");
    }
    expect(read('src/overlay/ipc-handlers.js')).not.toMatch(/downloadFile\([^)]*open: true/);
    expect(read('src/strip/conv-renderer.js')).not.toMatch(/downloadFile\([^)]*open: true/);
  });
});
