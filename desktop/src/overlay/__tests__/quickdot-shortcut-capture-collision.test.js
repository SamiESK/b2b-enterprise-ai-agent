import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('the "Create your own" / "Edit QuickDot" modal suspends global shortcuts while open', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('begins capture (unregisters every global shortcut) when the modal opens', () => {
    const fn = S.slice(S.indexOf('functionopenModal(prompt){'), S.indexOf('functioncloseModal(){'));
    expect(fn).toContain('window.electronAPI.beginShortcutCapture();');
  });

  it('ends capture (re-registers them) when the modal closes, on every close path', () => {
    const fn = S.slice(S.indexOf('functioncloseModal(){'), S.indexOf('asyncfunctionsaveModal('));
    expect(fn).toContain('window.electronAPI.endShortcutCapture();');
    const save = S.slice(S.indexOf('asyncfunctionsaveModal('), S.indexOf('asyncfunctiondeletePrompt('));
    expect(save).toContain('closeModal();');
  });
});

describe("ending capture also resumes QuickDot's OWN global hotkeys, not just the app's", () => {
  const SET = read('ipc', 'settings.js');
  const S = squeeze(SET);

  it('globalShortcut.unregisterAll() wipes everything, so shortcut-capture-end must restore both halves', () => {
    const beginFn = S.slice(S.indexOf('ipcMain.on("shortcut-capture-begin"'), S.indexOf('ipcMain.on("shortcut-capture-end"'));
    expect(beginFn).toContain('globalShortcut.unregisterAll();');
    const endFn = S.slice(S.indexOf('ipcMain.on("shortcut-capture-end"'), S.indexOf('ipcMain.on("push-theme-to-strip"'));
    expect(endFn).toContain('shortcuts.registerShortcut(store,clipboardAndCapture);');
    expect(endFn).toContain("typeofstate.registerQuickDotShortcuts==='function'");
    expect(endFn).toContain('state.registerQuickDotShortcuts();');
  });
});
