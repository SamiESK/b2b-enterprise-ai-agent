/**
 * The main window's context chips with a long title (2026-10-25: a Gmail tab
 * chip, "Urgent: Resolution Needed fo…" — "the text is way too long so the ×
 * button is not accessible").
 *
 * Measured on the real stylesheet: the label ran 515px past its chip and the
 * × after it was clipped away. `text-overflow: ellipsis` was on the CHIP — a
 * flex container, where it does nothing — and the label span had no
 * `min-width: 0`, so it never shrank below its text. The label is now the
 * thing that ellipsises, inside the chip's 200px, and the chip carries the
 * whole title for a hover. Source assertions: layout needs a browser.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CSS = readFileSync(path.join(D, 'css', 'overlay', '17-context-picker.css'), 'utf8');
const JS = readFileSync(path.join(D, 'src', 'overlay', 'context-picker.js'), 'utf8');

// The rule whose selector is exactly `sel` (at a line start — `.ctx-chip-close`
// also ends the image chip's longer selector).
const rule = (sel) => {
  const i = CSS.indexOf(`\n${sel} {`);
  expect(i, `${sel} must be styled`).toBeGreaterThan(-1);
  return CSS.slice(i, CSS.indexOf('}', i));
};

describe('a long chip title ends in an ellipsis and never pushes the × out', () => {
  it('the LABEL shrinks and ellipsises, inside the chip\'s cap', () => {
    const label = rule('.ctx-chip-label');
    expect(label).toMatch(/min-width: 0;/);          // a flex item's automatic minimum would keep it as wide as its text
    expect(label).toMatch(/overflow: hidden;/);
    expect(label).toMatch(/text-overflow: ellipsis;/);
    expect(label).toMatch(/white-space: nowrap;/);
    expect(label).toMatch(/flex: 0 1 auto;/);
    const chip = rule('.ctx-chip');
    expect(chip).toMatch(/max-width: 200px;/);
    expect(chip).toMatch(/overflow: hidden;/);
    // …and the no-op that hid the bug is gone: on a flex container it does nothing.
    expect(chip).not.toMatch(/text-overflow/);
    // The × keeps its size whatever the label does.
    expect(rule('.ctx-chip-close')).toMatch(/flex-shrink: 0;/);
  });

  it('every chip _makeChip builds wears the label class and the full title', () => {
    const fn = JS.slice(JS.indexOf('function _makeChip('), JS.indexOf('// ── Picker open/close ──'));
    expect(fn).toMatch(/span\.className = 'ctx-chip-label';/);
    expect(fn).toMatch(/span\.textContent = label;/);
    expect(fn).toMatch(/if \(!imageData && label\) chip\.title = label;/);
    // The Screen Context chip already used the class; the two now share one rule.
    // (Its words are set as text: a company's app says "Screen Context · Off".)
    expect(JS).toMatch(/<span class="ctx-chip-label"><\/span>/);
    expect(JS).toMatch(/chip\.querySelector\('\.ctx-chip-label'\)\.textContent = _policy\.active \? companyChipLabel\(\{ on: screenCtxEnabled, locked: _locked \}\) : 'Screen Context';/);
  });

  it('the image chip still hides its label rather than ellipsising it', () => {
    expect(rule('.ctx-chip--image > span')).toMatch(/display: none;/);
  });
});
