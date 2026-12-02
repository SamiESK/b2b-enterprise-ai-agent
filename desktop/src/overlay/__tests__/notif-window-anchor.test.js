import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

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
