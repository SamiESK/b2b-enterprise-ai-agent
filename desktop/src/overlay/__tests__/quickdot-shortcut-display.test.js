import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('QuickDot custom-shortcut recorder never displays the raw accelerator token', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('badges and the plain input share ONE modifier-label mapping', () => {
    expect(S).toContain('functionshortcutPartLabel(p){');
    expect(S).toMatch(/functionshortcutPartLabel\(p\)\{[\s\S]{0,200}if\(p==='Meta'\)return_isMac\?'[^']+':'Win';/);
    expect(S).toMatch(/functionformatShortcutBadges\(shortcut\)\{[\s\S]{0,200}shortcutPartLabel\(p\)/);
    expect(S).toContain('functionformatShortcutPlain(shortcut){');
    expect(S).toMatch(/functionformatShortcutPlain\(shortcut\)\{[\s\S]{0,120}\.map\(shortcutPartLabel\)/);
  });

  it('capturing a new shortcut stores the raw accelerator separately from the displayed label', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    expect(fn).toContain('scInp.dataset.shortcut=shortcut;');
    expect(fn).toContain('scInp.value=formatShortcutPlain(shortcut);');
    expect(fn).not.toMatch(/scInp\.value=shortcut;(?!\/)/);
  });

  it('clearing the shortcut clears both the raw and displayed copies', () => {
    const clearBtn = S.slice(S.indexOf("$('qdShortcutClear')?.addEventListener"), S.indexOf("$('qdShortcutClear')?.addEventListener") + 150);
    expect(clearBtn).toContain('scInp.dataset.shortcut=\'\';');
    expect(clearBtn).toContain('scInp.value=\'\';');
  });

  it('reopening the modal to edit a preset re-derives the label instead of showing the stored token', () => {
    expect(S).toContain("scInp.dataset.shortcut=prompt?.shortcut||'';scInp.value=formatShortcutPlain(prompt?.shortcut||'');");
  });

  it('saveModal reads the accelerator from dataset, not the human-readable .value', () => {
    const fn = S.slice(S.indexOf('asyncfunctionsaveModal('), S.indexOf('asyncfunctiondeletePrompt('));
    expect(fn).toContain("$('qdInputShortcut')?.dataset.shortcut");
    expect(fn).not.toContain("$('qdInputShortcut')?.value");
  });
});

describe('QuickDot shortcut capture uses the physical key, not the Option-composed character', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('imports the shared physical-key table rather than keeping a second copy', () => {
    expect(S).toContain("import{SC_CODE_MAP}from'./shortcut-recorder.js';");
  });

  it('resolves the key through SC_CODE_MAP[e.code], falling back to e.key only for anything unmapped', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    expect(fn).toContain('constkey=SC_CODE_MAP[e.code]||e.key;');
    expect(fn).not.toMatch(/constkey=e\.key;/);
  });

  it('the bare-modifier branch still checks e.key (modifier keys are not Option-composed)', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    expect(fn).toContain("if(['Control','Alt','Shift','Meta'].includes(e.key)){");
  });
});

describe('QuickDot shortcut recorder shows a live preview while only modifiers are held', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('updates .value (not .dataset.shortcut) for a bare modifier keydown, using the same display formatter', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    const branch = fn.slice(fn.indexOf("if(['Control','Alt','Shift','Meta'].includes(e.key)){"));
    expect(branch).toContain('scInp.value=mods.length?formatShortcutPlain(mods.join(\'+\')):\'\';');
    expect(branch.slice(0, branch.indexOf('return;'))).not.toContain('scInp.dataset.shortcut=');
  });
});
