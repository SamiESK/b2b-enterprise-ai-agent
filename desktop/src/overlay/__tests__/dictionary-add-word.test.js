import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const html = read('overlay.html');
const modal = cutBetween(html, '<div id="dvModal"', '<div class="qd-modal-backdrop" id="qdModalBackdrop"');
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
    expect(js).toContain("if (soundsIn)    soundsIn.value = (opts.from && String(opts.from).trim()) || '';");
    expect(js).toContain("titleEl.textContent = isEdit ? 'Edit word' : 'Add a word';");
  });

  it('inputs look focused only when they are', () => {
    const css = read('css/overlay/20-dictionary.css');
    expect(css).toMatch(/\.dv-modal-input \{[^}]*border:1px solid rgba\(255,255,255,0\.12\);/);
    expect(css).toContain('.dv-modal-input:focus { border-color:rgba(165,180,252,0.55); }');
  });
});
