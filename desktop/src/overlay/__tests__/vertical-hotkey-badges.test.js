import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CSS = readFileSync(path.join(D, 'css/collapsed-pill.css'), 'utf8');
const MORPH = readFileSync(path.join(D, 'css/surface-morph.css'), 'utf8');
const JS = readFileSync(path.join(D, 'floating-btn.js'), 'utf8');

/**
 * THE HOTKEYS BECAME UNDISCOVERABLE WHEN YOU DOCKED THE PILL TO A SIDE.
 *
 * `body.qm-vertical .hotkey-badge { display: none !important }` was written for
 * a hovered pill that stood ON END, where a left/right badge layout genuinely
 * had nowhere to go. The pill stopped standing on end — it opens horizontally at
 * every anchor now — and the rule stayed. The only symptom was silence: nothing
 * logged, nothing broke, the hotkeys just stopped being shown at two of the
 * eight anchors.
 *
 * The badges also cannot simply be un-hidden: their bottom-anchor offsets are
 * measured against the whole window and assume a pill at the bottom centre.
 */
describe('hotkey badges at the side anchors', () => {
  it('are not hidden any more', () => {
    expect(CSS).not.toMatch(/body\.qm-vertical\s+\.hotkey-badge\s*\{[^}]*display:\s*none/);
  });

  it('are repositioned rather than left on their bottom-anchor offsets', () => {
    const block = CSS.slice(CSS.indexOf('body.qm-vertical .hotkey-badge {'));
    const body = block.slice(0, block.indexOf('}'));
    // The pill is vertically centred at these anchors, so the slot must be too.
    expect(body).toMatch(/bottom:\s*calc\(50% \+ \d+px\)/);
    // …and the bottom-anchor left/right must be cleared, not inherited.
    expect(body).toMatch(/left:\s*auto/);
    expect(body).toMatch(/right:\s*auto/);
  });

  it('hug the same edge the pill hugs, so they open inward and cannot clip', () => {
    expect(CSS).toMatch(/body\.qm-vertical\.qm-anch-h-right\s+\.hotkey-badge\s*\{[^}]*right:/);
    expect(CSS).toMatch(/body\.qm-vertical\.qm-anch-h-left\s+\.hotkey-badge\s*\{[^}]*left:/);
  });

  it('clears the centre badge\'s horizontal centring without killing its rise', () => {
    // `.badge-center` centres on a pill that is not centred here. Both overrides
    // must exist, or the badge either sits off-pill or stops animating.
    expect(CSS).toMatch(/body\.qm-vertical \.badge-center\s*\{\s*transform: translateY\(6px\)/);
    expect(CSS).toMatch(/body\.qm-vertical \.badge-center\.visible\s*\{\s*transform: translateY\(0\)/);
  });

  it('is safe to share one slot, because only one badge is ever visible', () => {
    // The whole approach rests on this: _showBadge sets `visible` on exactly one
    // and clears the rest in the same pass.
    const fn = JS.slice(JS.indexOf('function _showBadge'), JS.indexOf('function _showBadge') + 700);
    expect(fn).toMatch(/classList\.toggle\('visible', k === which\)/);
  });

  it('offsets the slot by the real pill height, not a guessed one', () => {
    // 33px = half of is-pill's 46px height + a 10px gap. If the rung is resized,
    // this is the number that has to move with it.
    expect(MORPH).toMatch(/\.surface\.is-pill\s*\{[^}]*height:\s*46px/);
    expect(CSS).toMatch(/bottom:\s*calc\(50% \+ 33px\)/);
  });
});
