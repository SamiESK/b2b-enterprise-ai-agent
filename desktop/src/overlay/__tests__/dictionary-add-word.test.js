import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * THE ADD WORD WINDOW, MADE TO MAKE SENSE. It opened on a switch, "Correct a
 * misspelling", with an info icon floating in the middle of its row, and the
 * misspelling's field appeared ABOVE the word it corrects. Now: what the
 * window does, the word, then — optional and always in view — what it keeps
 * coming out as, and what QuickMind does with that.
 */
const html = read('overlay.html');
const modal = html.slice(html.indexOf('<div id="dvModal"'), html.indexOf('<!-- ══════ QUICKDOT MODAL'));
const js = read('src/overlay/dictionary.js');

describe('the Add word window', () => {
  it('says what it does', () => {
    expect(modal).toContain('<span class="dv-modal-title" id="dvModalTitle">Add a word</span>');
    expect(modal).toContain('QuickMind will spell it your way in everything you dictate.');
    expect(modal).toContain('aria-labelledby="dvModalTitle"');
  });

  it('the word first, then the misspelling, each with its label', () => {
    expect(modal).toContain('<label class="dv-modal-label" for="dvWordInput">Word or name</label>');
    expect(modal).toContain('It keeps coming out as <span class="dv-modal-optional">Optional</span>');
    expect(modal.indexOf('id="dvWordInput"')).toBeLessThan(modal.indexOf('id="dvSoundsLikeInput"'));
    expect(modal).toContain('When QuickMind writes this, it writes your word instead.');
  });

  it('no switch and no floating info icon', () => {
    expect(modal).not.toMatch(/dvMisspellingToggle|dv-toggle|dv-modal-toggle|cursor:help/);
    expect(js).not.toMatch(/dvMisspellingToggle|dvSoundsLikeWrap/);
    expect(read('css/overlay/20-dictionary.css')).not.toMatch(/\.dv-toggle|\.dv-modal-toggle/);
  });

  it('the rule is whatever is typed in its field, and one that only repeats the word is none', () => {
    expect(js).toContain("const typed      = soundsIn?.value.trim() || '';");
    expect(js).toContain("const soundsLike = typed.toLowerCase() === word.toLowerCase() ? '' : typed;");
    // Editing a word with a rule opens with the rule in its field.
    expect(js).toContain("if (soundsIn)    soundsIn.value = (opts.from && String(opts.from).trim()) || '';");
    expect(js).toContain("titleEl.textContent = isEdit ? 'Edit word' : 'Add a word';");
  });

  it('inputs look focused only when they are', () => {
    const css = read('css/overlay/20-dictionary.css');
    expect(css).toMatch(/\.dv-modal-input \{[^}]*border:1px solid rgba\(255,255,255,0\.12\);/);
    expect(css).toContain('.dv-modal-input:focus { border-color:rgba(165,180,252,0.55); }');
  });
});
