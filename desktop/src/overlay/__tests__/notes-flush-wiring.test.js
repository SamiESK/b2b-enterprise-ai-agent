import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * The lifecycle audit found that nothing flushed a note on quit or sign-out,
 * that no window was told when the other saved, and that the two editors
 * rendered with different code. These pin the wiring; the behaviour is in
 * note-saver.test.js and notes-editor-lifecycle.test.js.
 */

describe('both editors run the same code', () => {
  for (const f of ['src/overlay/notes.js', 'src/strip/notes-panel.js']) {
    it(`${f} renders and serializes with shared/notes-md.js and saves with shared/note-saver.js`, () => {
      const src = read(f);
      expect(src).toMatch(/from '\.\.\/shared\/notes-md\.js'/);
      expect(src).toMatch(/from '\.\.\/shared\/note-saver\.js'/);
      expect(src).toMatch(/createNoteSaver\(\{/);
      // No private serializer left behind to drift.
      expect(src).not.toMatch(/function (htmlToMd|_htmlToMarkdown|mdToHtml|mdInline)\(/);
    });
  }

  it('the strip editor never fills the contenteditable from the chat renderer', () => {
    const src = read('src/strip/notes-panel.js');
    expect(src).not.toMatch(/bodyEditor\.innerHTML = [^;]*_renderMarkdown/);
    // The viewer still may — nothing serializes back from it.
    expect(src).toMatch(/note-viewer-content">\$\{_renderMarkdown/);
  });
});

describe('main asks the editors to flush before the process or the session goes', () => {
  it('before-quit cancels once, flushes both windows, then quits', () => {
    const src = read('main.js');
    const block = src.slice(src.indexOf('app.on("before-quit"'), src.indexOf('app.on("will-quit"'));
    expect(block).toMatch(/e\.preventDefault\(\)/);
    expect(block).toMatch(/flushNotesInWindows\(wins/);
    expect(block).toMatch(/state\.mainWindow, state\.miniStripWindow/);
    expect(block).toMatch(/\.then\(\(\) => \{[^}]*app\.quit\(\)/);
  });

  it('sign-out flushes BEFORE the auth token is cleared', () => {
    const src = read('ipc/auth.js');
    const fn = src.slice(src.indexOf('async function _teardownToOnboarding'), src.indexOf('ipcMain.handle("auth:logout"'));
    const flushAt = fn.indexOf('flushNotesInWindows');
    expect(flushAt).toBeGreaterThan(0);
    expect(flushAt).toBeLessThan(fn.indexOf('setAuthToken(null)'));
  });

  it('the flush is capped so a dead network cannot hold quit', () => {
    const src = read('lib/notesFlush.js');
    expect(src).toMatch(/setTimeout\(finish, timeoutMs\)/);
  });

  for (const f of ['preload.js', 'preload-strip.js']) {
    it(`${f} exposes the flush handshake and the change feed`, () => {
      const src = read(f);
      expect(src).toMatch(/onNotesFlush: \(cb\) => ipcRenderer\.on\("notes:flush"/);
      expect(src).toMatch(/notesFlushed: \(token\) => ipcRenderer\.send\("notes:flushed", token\)/);
      expect(src).toMatch(/onNotesUpdated: \(cb\) => ipcRenderer\.on\("notes-updated"/);
      expect(src).toMatch(/updateNote:\s*\(id, title, body, base\)/);
    });
  }
});

describe('every note change reaches both windows', () => {
  it('ipc/notes.js broadcasts to the main window AND the strip', () => {
    const src = read('ipc/notes.js');
    expect(src).toMatch(/sendToWindow\(state\.mainWindow, 'notes-updated', evt\)/);
    expect(src).toMatch(/sendToWindow\(state\.miniStripWindow, 'notes-updated', evt\)/);
    for (const type of ['create', 'update', 'delete']) expect(src).toMatch(new RegExp(`broadcastNotesUpdated\\(\\{ type: '${type}'`));
  });

  it('failure is reported as failure, with what kind', () => {
    const src = read('ipc/notes.js');
    expect(src).not.toMatch(/return null;/);
    expect(src).toMatch(/out\.offline = true/);
    expect(src).toMatch(/out\.conflict = true/);
    expect(src).toMatch(/out\.gone = true/);
  });

  it('wipe-all-data and the three AI note-action relays announce themselves', () => {
    const conv = read('ipc/conversations.js');
    expect(conv).toMatch(/broadcastNotesUpdated\(\{ type: 'wipe' \}\)/);
    expect(conv).toMatch(/broadcastNoteAction\(event\)/);
    expect(read('ipc/pill.js')).toMatch(/broadcastNoteAction\(event\)/);
    expect(read('ipc/strip.js')).toMatch(/broadcastNoteAction\(event\)/);
  });
});

describe('the strip does not collapse under an open editor', () => {
  it('startFadeTimer refuses while any panel is open', () => {
    const src = read('src/strip/fade.js');
    const fn = src.slice(src.indexOf('export function startFadeTimer'), src.indexOf('export function clearFadeTimer'));
    expect(fn).toMatch(/if \(_anyPanelOpen\(\)\) \{ _log\('not started: a panel is open'\); return; \}/);
  });
});
