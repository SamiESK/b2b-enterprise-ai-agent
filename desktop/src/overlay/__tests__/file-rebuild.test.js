import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FILES_JS = path.join(D, 'ipc', 'files.js');
const require_ = createRequire(import.meta.url);
const SPEC = { type: 'md', filename: 'Notes.md', content: '# Notes' };

describe('a file downloaded again from history is built by the server, with the brand (#223)', () => {
  let origLoad, handlers, api, asked;

  const load = (deps) => {
    delete require_.cache[require_.resolve(FILES_JS)];
    require_(FILES_JS).register(deps);
  };

  beforeEach(() => {
    handlers = {};
    asked = [];
    api = { rebuildFile: async (spec) => { asked.push(spec); return { filename: 'Notes.md', mime: 'text/markdown', base64: Buffer.from('# branded').toString('base64'), size: 9 }; } };
    const fakeElectron = {
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: () => {} },
      dialog: {},
      app: { on: () => {}, isPackaged: false },
    };
    origLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') return fakeElectron;
      return origLoad.call(this, request, ...rest);
    };
  });

  afterEach(() => {
    Module._load = origLoad;
    delete require_.cache[require_.resolve(FILES_JS)];
  });

  it('asks the server first', async () => {
    load({ api: () => api });
    const r = await handlers['file:regen-from-spec'](null, SPEC, { server: true });
    expect(asked).toEqual([SPEC]);
    expect(r.success).toBe(true);
    expect(Buffer.from(r.base64, 'base64').toString()).toBe('# branded');
    expect(r.note).toBeUndefined();
  });

  it('passes on the server note when the brand could not be loaded', async () => {
    api.rebuildFile = async () => ({ filename: 'Notes.md', mime: 'text/markdown', base64: 'eA==', size: 1, note: 'The company brand could not be loaded just now.' });
    load({ api: () => api });
    const r = await handlers['file:regen-from-spec'](null, SPEC, { server: true });
    expect(r.note).toBe('The company brand could not be loaded just now.');
  });

  it('with no server it builds here and says the copy may lack the brand', async () => {
    api.rebuildFile = async () => { throw new Error('offline'); };
    load({ api: () => api });
    const r = await handlers['file:regen-from-spec'](null, SPEC, { server: true });
    expect(r.success).toBe(true);
    expect(Buffer.from(r.base64, 'base64').toString()).toContain('# Notes');
    expect(r.note).toMatch(/without the company brand/);
  });

  it('a file made on this computer for its own use (a meeting PDF) stays local, with no note', async () => {
    load({ api: () => api });
    const r = await handlers['file:regen-from-spec'](null, SPEC);
    expect(asked).toEqual([]);
    expect(r.success).toBe(true);
    expect(r.note).toBeUndefined();
  });

  it('the chat file cards and both preloads ask for the server build', () => {
    const src = (p) => readFileSync(path.join(D, p), 'utf8');
    for (const p of ['preload.js', 'preload-strip.js']) expect(src(p)).toMatch(/regenFile:\s*\(spec, opts\)\s*=> ipcRenderer\.invoke\('file:regen-from-spec', spec, opts\)/);
    expect(src('src/overlay/ipc-handlers.js').match(/regenFile\(fSpec, \{ server: true \}\)/g)).toHaveLength(2);
    expect(src('src/strip/conv-renderer.js')).toContain('regenFile(f.spec, { server: true })');
    expect(src('../server/apiClient.js')).toContain("request('POST', '/api/ai/files/rebuild', { spec }");
    expect(src('main.js')).toContain("ipcFiles.register({ api: () => require(path.join(serverPath, 'apiClient')) });");
  });
});
