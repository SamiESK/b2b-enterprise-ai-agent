import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const IPC = path.join(D, 'ipc');
const FILES_JS = path.join(IPC, 'files.js');
const require_ = createRequire(import.meta.url);

/**
 * THE FILE PICKER MUST NOT BE ATTACHED TO ANYTHING.
 *
 * On macOS a dialog given a parent window is a SHEET: it attaches to that
 * window's frame, is laid out by it, and follows it to whatever Space it lives
 * on. Both of this app's windows are the wrong parent for THIS picker, in
 * opposite directions.
 *
 *   THE STRIP — where it started — is a 300x300 always-on-top panel docked to a
 *   screen edge and setFocusable(false) while collapsed. The picker came out
 *   pinned into whichever corner the pill was in, clamped and half off-screen.
 *
 *   THE MAIN WINDOW — the obvious correction, and also wrong — drags the picker
 *   onto the main app. Attaching it there means that to pick a file from the
 *   always-available overlay you must first go and open the app the overlay
 *   exists to save you opening.
 *
 * Parentless is the only option that opens on whichever Space the user is
 * already on. The app's other showOpenDialog calls parent to mainWindow
 * correctly — they are all invoked FROM the main window. This one is not, and
 * that difference is the rule these tests encode.
 */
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
    // The single-argument form IS the "no parent" call. Anything between the
    // paren and the options object is a window, and there is no window that
    // belongs here.
    expect(h).toMatch(/dialog\.showOpenDialog\(\{/);
  });

  it('activates the app before the parentless panel, or it opens behind everything', () => {
    // The strip is a non-activating panel, so QuickMind is a BACKGROUND app
    // when Upload File is pressed there — and macOS shows a background app's
    // parentless NSOpenPanel behind the frontmost app. It came forward only
    // when the user opened the overlay, which activated the app. Take
    // activation for the dialog, and only when nothing of ours has focus.
    const src = readFileSync(path.join(IPC, 'files.js'), 'utf8');
    const h = src.slice(src.indexOf('ipcMain.handle("open-file-picker"'));
    const focusAt = h.indexOf('app.focus({ steal: true })');
    expect(focusAt).toBeGreaterThan(0);
    expect(focusAt).toBeLessThan(h.indexOf('dialog.showOpenDialog('));
    expect(h).toMatch(/if \(process\.platform === 'darwin' && !_appActive\) \{/);
  });

  it('does not reach for the main window as a substitute parent', () => {
    // The tempting wrong fix: it looks like the house style, and it silently
    // couples the overlay to the app being open.
    const src = readFileSync(path.join(IPC, 'files.js'), 'utf8');
    const h = src.slice(src.indexOf('ipcMain.handle("open-file-picker"'));
    const body = h.slice(0, h.indexOf('dialog.showOpenDialog('));
    const code = body.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toMatch(/state\.mainWindow/);
  });
});

/**
 * …AND "ACTIVE" MEANS THE APP, NOT A WINDOW OF OURS.
 *
 * The first fix activated only when BrowserWindow.getFocusedWindow() was empty.
 * But the open strip is a focusable NON-ACTIVATING panel: a click on it (its
 * "+", on the way to Upload File) makes it the key window while another app
 * stays frontmost. The guard read that as "QuickMind already has focus",
 * skipped the activation, and the panel opened behind the front app again: the
 * same report, a second time.
 *
 * Driven for real: files.js registers against a stand-in Electron that records
 * what the handler does, in order, with the strip focused the whole time.
 */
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
      // The bug's precondition, and nothing should consult it: a window of
      // ours IS focused — the strip.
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
    emit('did-resign-active');   // the user went back to Chrome
    await handlers['open-file-picker']();
    expect(calls).toEqual(['focus {"steal":true}', 'dialog']);
  });

  it('activates when nothing has been heard yet: unknown counts as inactive', async () => {
    await handlers['open-file-picker']();
    expect(calls).toEqual(['focus {"steal":true}', 'dialog']);
  });

  it('leaves an app that is already active alone', async () => {
    emit('did-resign-active');
    emit('did-become-active');   // the main window was clicked, say
    await handlers['open-file-picker']();
    expect(calls).toEqual(['dialog']);
  });
});
