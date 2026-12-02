import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const IPC = path.join(D, 'ipc');
const FILES_JS = path.join(IPC, 'files.js');
const require_ = createRequire(import.meta.url);

describe('native file dialogs', () => {
  const files = readdirSync(IPC).filter((f) => f.endsWith('.js'));

  it('never hang a dialog off the mini strip', () => {
    for (const f of files) {
      const src = readFileSync(path.join(IPC, f), 'utf8');
      for (const m of src.matchAll(/showOpenDialog\(([^,)]*)/g)) {
        expect(m[1], `${f} parents a dialog to the strip`).not.toMatch(/miniStripWindow/);
      }
    }
  });

  it('opens the strip\'s picker with no parent at all', () => {
    const src = readFileSync(path.join(IPC, 'files.js'), 'utf8');
    const h = src.slice(src.indexOf('ipcMain.handle("open-file-picker"'));
    expect(h).toMatch(/dialog\.showOpenDialog\(\{/);
  });

  it('activates the app before the parentless panel, or it opens behind everything', () => {
    const src = readFileSync(path.join(IPC, 'files.js'), 'utf8');
    const h = src.slice(src.indexOf('ipcMain.handle("open-file-picker"'));
    const focusAt = h.indexOf('app.focus({ steal: true })');
    expect(focusAt).toBeGreaterThan(0);
    expect(focusAt).toBeLessThan(h.indexOf('dialog.showOpenDialog('));
    expect(h).toMatch(/if \(process\.platform === 'darwin' && !_appActive\) \{/);
  });

  it('does not reach for the main window as a substitute parent', () => {
    const src = readFileSync(path.join(IPC, 'files.js'), 'utf8');
    const h = src.slice(src.indexOf('ipcMain.handle("open-file-picker"'));
    const body = h.slice(0, h.indexOf('dialog.showOpenDialog('));
    const code = body.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toMatch(/state\.mainWindow/);
  });
});

describe('Upload File from the strip with another app in front (macOS)', () => {
  let origLoad, origPlatform, calls, handlers, appListeners;

  beforeEach(() => {
    calls = []; handlers = {}; appListeners = {};
    const strip = { id: 'strip' };
    const fakeElectron = {
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: () => {} },
      dialog: { showOpenDialog: async () => { calls.push('dialog'); return { canceled: true, filePaths: [] }; } },
      app: {
        on: (ev, fn) => { (appListeners[ev] ||= []).push(fn); },
        focus: (opts) => { calls.push(`focus ${JSON.stringify(opts)}`); },
      },
      BrowserWindow: { getFocusedWindow: () => strip },
    };
    origLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') return fakeElectron;
      return origLoad.call(this, request, ...rest);
    };
    origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    delete require_.cache[require_.resolve(FILES_JS)];
    require_(FILES_JS).register({});
  });

  afterEach(() => {
    Module._load = origLoad;
    Object.defineProperty(process, 'platform', origPlatform);
    delete require_.cache[require_.resolve(FILES_JS)];
  });

  const emit = (ev) => (appListeners[ev] || []).forEach((fn) => fn());

  it('activates QuickMind before the panel even though the strip has focus', async () => {
    emit('did-resign-active');
    await handlers['open-file-picker']();
    expect(calls).toEqual(['focus {"steal":true}', 'dialog']);
  });

  it('activates when nothing has been heard yet: unknown counts as inactive', async () => {
    await handlers['open-file-picker']();
    expect(calls).toEqual(['focus {"steal":true}', 'dialog']);
  });

  it('leaves an app that is already active alone', async () => {
    emit('did-resign-active');
    emit('did-become-active');
    await handlers['open-file-picker']();
    expect(calls).toEqual(['dialog']);
  });
});
