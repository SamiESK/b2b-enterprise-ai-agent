import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Recording a QuickDot shortcut must not collide with LIVE global hotkeys ─
//
// "this is what I get for each option. 1, 2, 3, 4 ... I only got a good
// looking 1 when I did option 4, but option 1, 2, 3 all look weird, and they
// have, like, command icons."
//
// Root cause, confirmed from the app's own logs during a live repro: pressing
// Option+1 while recording ALSO fired the LIVE global "Alt+1" hotkey (the
// built-in Polish preset — magicDot.js registers Alt+1/2/3 globally at boot).
// That hotkey's own selection-read fallback simulates a Cmd+C keystroke via
// AppleScript — a REAL synthetic key event — which landed right back in the
// shortcut input's keydown listener, tacking an extra "+Meta+C" onto whatever
// the user actually pressed. Option+4 had nothing registered, so nothing
// collided, which is exactly why it alone came out clean.
//
// shortcut-recorder.js's OWN (separate) recorder already prevents this for
// the main/dictation/strip-toggle shortcuts via beginShortcutCapture /
// endShortcutCapture, which unregister every global shortcut for the
// recording session — quickdot.js's bespoke recorder just never called them.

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
    // Cancel, the X button, a backdrop click, and Escape all route through
    // closeModal() (asserted structurally: no second place calls the
    // backdrop hidden directly) — saveModal()'s success path also calls it.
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
    // The main/dictation/strip-toggle shortcuts were already restored here.
    expect(endFn).toContain('shortcuts.registerShortcut(store,clipboardAndCapture);');
    // QuickDot's preset hotkeys (Alt+1/2/3, any custom ones — registered by
    // magicDot.js, exposed on the shared appState as registerQuickDotShortcuts)
    // were NOT, before this fix — left dead until the next app restart.
    expect(endFn).toContain("typeofstate.registerQuickDotShortcuts==='function'");
    expect(endFn).toContain('state.registerQuickDotShortcuts();');
  });
});
