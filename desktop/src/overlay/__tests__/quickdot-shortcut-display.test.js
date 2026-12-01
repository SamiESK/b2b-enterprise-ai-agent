import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── The "Create your own QuickDot" shortcut field must not show raw "Meta" ──
//
// "when I create a new quick dot, and I hit command 1 or 3 or whatever, it's
// writing it as meta. I don't know what that is."
//
// 'Meta' IS the correct STORED value — it's Electron's cross-platform
// accelerator modifier (Cmd on macOS, the Windows key elsewhere), and it has
// to stay that way: 'Command' is Mac-only and would silently fail to
// register on Windows. The bug was that the recorder input's .value (what
// the user actually sees) was set directly to that raw token, instead of a
// translated label — exactly the translation formatShortcutBadges already
// applies for the read-only preset-card badges elsewhere on this same page.
//
// Fix: the input keeps the raw accelerator in .dataset.shortcut (read by
// saveModal, and by openModal when re-editing) and shows a human label
// (⌘ on macOS, Win elsewhere) in .value via a new formatShortcutPlain, which
// shares its modifier-label mapping with formatShortcutBadges so the two can
// never drift apart again.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('QuickDot custom-shortcut recorder never displays the raw accelerator token', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('badges and the plain input share ONE modifier-label mapping', () => {
    expect(S).toContain('functionshortcutPartLabel(p){');
    // 'Meta' is translated to a real label, never returned as-is.
    expect(S).toMatch(/functionshortcutPartLabel\(p\)\{[\s\S]{0,200}if\(p==='Meta'\)return_isMac\?'[^']+':'Win';/);
    // Both formatters route through it — no second copy of the mapping to drift.
    expect(S).toMatch(/functionformatShortcutBadges\(shortcut\)\{[\s\S]{0,200}shortcutPartLabel\(p\)/);
    expect(S).toContain('functionformatShortcutPlain(shortcut){');
    expect(S).toMatch(/functionformatShortcutPlain\(shortcut\)\{[\s\S]{0,120}\.map\(shortcutPartLabel\)/);
  });

  it('capturing a new shortcut stores the raw accelerator separately from the displayed label', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    expect(fn).toContain('scInp.dataset.shortcut=shortcut;');
    expect(fn).toContain('scInp.value=formatShortcutPlain(shortcut);');
    // The raw string is never assigned straight to .value any more.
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

// ── The captured key must be the PHYSICAL key, not the Option-composed one ──
//
// "this is what I get for each option. 1, 2, 3, 4. It just looks so ugly and
// weird. It looks malformed data." — a captured "Option+4" rendered as
// "⌥Opt+¢", because macOS's Option key COMPOSES an alternate character for
// digit/letter keys (Option+4 → '¢', Option+C → 'ç', …) and e.key reports
// that composed result, not the key physically pressed. shortcut-recorder.js
// already solved this the correct way for its own (separate) recorder — it
// reads e.code, the physical key position, through SC_CODE_MAP. This pins
// that quickdot.js's recorder reuses that exact table instead of e.key.
describe('QuickDot shortcut capture uses the physical key, not the Option-composed character', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('imports the shared physical-key table rather than keeping a second copy', () => {
    expect(S).toContain("import{SC_CODE_MAP}from'./shortcut-recorder.js';");
  });

  it('resolves the key through SC_CODE_MAP[e.code], falling back to e.key only for anything unmapped', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    expect(fn).toContain('constkey=SC_CODE_MAP[e.code]||e.key;');
    // Not resolved from the raw (possibly Option-composed) e.key any more.
    expect(fn).not.toMatch(/constkey=e\.key;/);
  });

  it('the bare-modifier branch still checks e.key (modifier keys are not Option-composed)', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    expect(fn).toContain("if(['Control','Alt','Shift','Meta'].includes(e.key)){");
  });
});

// ── Holding just a modifier gives live feedback, same as the shared recorder ─
//
// "The control and alt button and Windows doesn't get detected. It works on
// the settings for... dictation command mode and the mini strip shortcut,
// but it doesn't work on the quickdot hotkeys."
//
// Not a capture bug — ctrlKey/altKey/metaKey were always read correctly.
// shortcut-recorder.js's shared recorder (main/dictation/strip-toggle) shows
// each modifier in its display THE INSTANT it's held, before a real key
// completes the combo. quickdot.js's own recorder returned early on a bare
// modifier keydown WITHOUT ever touching .value, so holding Ctrl/Alt/Win
// alone showed nothing at all — reading as "isn't detected" even though the
// modifier state was captured correctly the moment a real key followed it.
describe('QuickDot shortcut recorder shows a live preview while only modifiers are held', () => {
  const QD = read('src', 'overlay', 'quickdot.js');
  const S = squeeze(QD);

  it('updates .value (not .dataset.shortcut) for a bare modifier keydown, using the same display formatter', () => {
    const fn = S.slice(S.indexOf('functionsetupShortcutInput('), S.indexOf('$(\'qdShortcutClear\')'));
    const branch = fn.slice(fn.indexOf("if(['Control','Alt','Shift','Meta'].includes(e.key)){"));
    expect(branch).toContain('scInp.value=mods.length?formatShortcutPlain(mods.join(\'+\')):\'\';');
    // A partial (modifiers-only) state is never what gets saved.
    expect(branch.slice(0, branch.indexOf('return;'))).not.toContain('scInp.dataset.shortcut=');
  });
});
