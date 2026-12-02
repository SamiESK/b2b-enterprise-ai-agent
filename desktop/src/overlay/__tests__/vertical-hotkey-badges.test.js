import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CSS = readFileSync(path.join(D, 'css/collapsed-pill.css'), 'utf8');
const MORPH = readFileSync(path.join(D, 'css/surface-morph.css'), 'utf8');
const JS = readFileSync(path.join(D, 'floating-btn.js'), 'utf8');

describe('hotkey badges at the side anchors', () => {
  it('are not hidden any more', () => {
    expect(CSS).not.toMatch(/body\.qm-vertical\s+\.hotkey-badge\s*\{[^}]*display:\s*none/);
  });

  it('are repositioned rather than left on their bottom-anchor offsets', () => {
    const block = CSS.slice(CSS.indexOf('body.qm-vertical .hotkey-badge {'));
    const body = block.slice(0, block.indexOf('}'));
    expect(body).toMatch(/bottom:\s*calc\(50% \+ \d+px\)/);
    expect(body).toMatch(/left:\s*auto/);
    expect(body).toMatch(/right:\s*auto/);
  });

  it('hug the same edge the pill hugs, so they open inward and cannot clip', () => {
    expect(CSS).toMatch(/body\.qm-vertical\.qm-anch-h-right\s+\.hotkey-badge\s*\{[^}]*right:/);
    expect(CSS).toMatch(/body\.qm-vertical\.qm-anch-h-left\s+\.hotkey-badge\s*\{[^}]*left:/);
  });

  it('clears the centre badge\'s horizontal centring without killing its rise', () => {
    expect(CSS).toMatch(/body\.qm-vertical \.badge-center\s*\{\s*transform: translateY\(6px\)/);
    expect(CSS).toMatch(/body\.qm-vertical \.badge-center\.visible\s*\{\s*transform: translateY\(0\)/);
  });

  it('is safe to share one slot, because only one badge is ever visible', () => {
    const fn = JS.slice(JS.indexOf('function _showBadge'), JS.indexOf('function _showBadge') + 700);
    expect(fn).toMatch(/classList\.toggle\('visible', k === which\)/);
  });

  it('offsets the slot by the real pill height, not a guessed one', () => {
    expect(MORPH).toMatch(/\.surface\.is-pill\s*\{[^}]*height:\s*46px/);
    expect(CSS).toMatch(/bottom:\s*calc\(50% \+ 33px\)/);
  });
});
