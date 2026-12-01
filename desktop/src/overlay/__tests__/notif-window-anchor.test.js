import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * The bell's popover is a native window placed from the bell's
 * getBoundingClientRect() — CSS pixels inside a page that UI scale zooms.
 * Added raw to the window's DIP bounds, that is only right at zoom 1; on a
 * large display the popup opened well short of the bell. The context picker
 * had the identical bug and the identical fix; this pins the popover
 * controller (ipc/popoverWindow.js — shared by the bell popup and the Notes
 * Transforms menu) to the same arithmetic so they cannot diverge again.
 */
describe('the notification popover anchors in DIPs, not CSS pixels', () => {
  const fn = (src) => src.slice(src.indexOf('function _recomputeAnchor'), src.indexOf('function _place'));

  it('scales the bell rect by the overlay zoom factor', () => {
    const src = fn(read('ipc/popoverWindow.js'));
    expect(src).toMatch(/w\.webContents\.getZoomFactor\(\)/);
    expect(src).toMatch(/x: cb\.x \+ _anchorRel\.x \* z,/);
    expect(src).toMatch(/y: cb\.y \+ _anchorRel\.y \* z,/);
    expect(src).toMatch(/width:\s+_anchorRel\.width\s+\* z,/);
    expect(src).toMatch(/height: _anchorRel\.height \* z,/);
    expect(src).not.toMatch(/cb\.x \+ _anchorRel\.x,/);
  });

  it('is the same rule the context picker uses', () => {
    const picker = read('ipc/contextPicker.js');
    expect(picker).toMatch(/x: sb\.x \+ _anchorRel\.x \* z,/);
    expect(picker).toMatch(/getZoomFactor\(\)/);
  });
});
