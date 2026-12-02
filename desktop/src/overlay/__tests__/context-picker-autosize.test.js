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

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');

describe('the context picker sizes to its content', () => {
  const SRC = read('context-picker.js');
  const fn = cutBetween(SRC, 'function autosize()', 'function dedupeById(arr) {');

  it('measures the list’s real content height', () => {
    expect(fn).toMatch(/elList\.scrollHeight/);
    expect(fn).toMatch(/root\.scrollHeight - elList\.clientHeight/);
  });

  it('no longer asks the window how tall the window is', () => {
    const ask = fn.slice(fn.indexOf('const h ='));
    expect(ask, 'the reported value comes from `want`, not from the root')
      .toMatch(/Math\.max\(160, Math\.ceil\(want\)\)/);
    expect(ask).not.toMatch(/root\.scrollHeight/);
  });

  it('no longer sets the design ceiling here — main owns that now', () => {
    expect(fn).toMatch(/Math\.min\(2000,/);
    expect(fn).not.toMatch(/Math\.min\(520,/);
  });

  it('falls back to the root when there is no list yet', () => {
    expect(fn).toMatch(/let want = root\.scrollHeight/);
    expect(fn).toMatch(/if \(elList\)/);
  });

  it('the layout it assumes is the layout that ships', () => {
    const html = read('context-picker.html');
    expect(html, 'the root fills the window and clips').toMatch(/height:\s*100vh/);
    expect(html).toMatch(/#ctxRoot[^}]*overflow:\s*hidden|overflow:\s*hidden[^}]*}/);
    expect(html, 'and the list flexes inside it').toMatch(/#ctxRoot \.ctx-list \{ height: auto; flex: 1 1 auto; min-height: 0; \}/);
    expect(read('css', 'strip', '07-app-context.css'), 'the list is the scroller')
      .toMatch(/\.ctx-list \{[^}]*overflow-y:\s*auto/);
  });
});

describe('the picker anchor converts CSS pixels to DIPs', () => {
  const SRC = read('ipc', 'contextPicker.js');
  const fn = SRC.slice(SRC.indexOf('function _recomputeAnchor()'), SRC.indexOf('function _detachStripFollow'));

  it('reads the owner’s zoom factor', () => {
    expect(fn).toMatch(/sw\.webContents\.getZoomFactor\(\)/);
    expect(fn).toMatch(/Number\.isFinite\(v\) && v > 0/);
    expect(fn).toMatch(/let z = 1/);
  });

  it('scales every component of the rect, not just the origin', () => {
    for (const k of ['x', 'y', 'width', 'height']) {
      expect(fn, `${k} must be converted too`).toMatch(new RegExp(`_anchorRel\\.${k}\\s*\\*\\s*z`));
    }
  });

  it('adds the scaled value to the content bounds', () => {
    expect(fn.replace(/\s+/g, '')).toContain('x:sb.x+_anchorRel.x*z');
    expect(fn.replace(/\s+/g, '')).toContain('y:sb.y+_anchorRel.y*z');
    expect(fn, 'no raw addition left').not.toMatch(/sb\.x \+ _anchorRel\.x,/);
  });

  it('reports the conversion once per zoom change, not per move event', () => {
    expect(fn).toMatch(/_lastLoggedZoom/);
    expect(fn).toMatch(/zoom=\$\{z\}/);
  });
});
