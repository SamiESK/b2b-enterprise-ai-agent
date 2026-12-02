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
const CSS = readFileSync(path.join(D, 'css', 'overlay', '17-context-picker.css'), 'utf8');
const JS = readFileSync(path.join(D, 'src', 'overlay', 'context-picker.js'), 'utf8');

const rule = (sel) => {
  const i = CSS.indexOf(`\n${sel} {`);
  expect(i, `${sel} must be styled`).toBeGreaterThan(-1);
  return CSS.slice(i, CSS.indexOf('}', i));
};

describe('a long chip title ends in an ellipsis and never pushes the × out', () => {
  it('the LABEL shrinks and ellipsises, inside the chip\'s cap', () => {
    const label = rule('.ctx-chip-label');
    expect(label).toMatch(/min-width: 0;/);
    expect(label).toMatch(/overflow: hidden;/);
    expect(label).toMatch(/text-overflow: ellipsis;/);
    expect(label).toMatch(/white-space: nowrap;/);
    expect(label).toMatch(/flex: 0 1 auto;/);
    const chip = rule('.ctx-chip');
    expect(chip).toMatch(/max-width: 200px;/);
    expect(chip).toMatch(/overflow: hidden;/);
    expect(chip).not.toMatch(/text-overflow/);
    expect(rule('.ctx-chip-close')).toMatch(/flex-shrink: 0;/);
  });

  it('every chip _makeChip builds wears the label class and the full title', () => {
    const fn = cutBetween(JS, 'function _makeChip(', 'export function togglePicker() {');
    expect(fn).toMatch(/span\.className = 'ctx-chip-label';/);
    expect(fn).toMatch(/span\.textContent = label;/);
    expect(fn).toMatch(/if \(!imageData && label\) chip\.title = label;/);
    expect(JS).toMatch(/<span class="ctx-chip-label"><\/span>/);
    expect(JS).toMatch(/chip\.querySelector\('\.ctx-chip-label'\)\.textContent = _policy\.active \? companyChipLabel\(\{ on: screenCtxEnabled, locked: _locked \}\) : 'Screen Context';/);
  });

  it('the image chip still hides its label rather than ellipsising it', () => {
    expect(rule('.ctx-chip--image > span')).toMatch(/display: none;/);
  });
});
