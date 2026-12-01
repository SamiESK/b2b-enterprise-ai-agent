import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CP = readFileSync(path.join(D, 'ipc/contextPicker.js'), 'utf8');
const AC = readFileSync(path.join(D, 'src/strip/app-context.js'), 'utf8');

/**
 * THE MENU ESCAPED THE STRIP IT BELONGS TO.
 *
 * The height cap was `ownerH - OWNER_MARGIN`: a relationship between two SIZES,
 * which says nothing about where the menu ends up. The picker is bottom-anchored
 * to the "+" button, so its top edge is `anchorY - GAP - height` — and with the
 * "+" low in a short strip, that top runs clean past the strip's own top edge.
 * The menu floated over the desktop above the window it came from.
 *
 * As a POSITION the answer is obvious: stop just under the header row, so the
 * menu reads as filling the strip rather than escaping it.
 */
describe('picker height cap', () => {
  const fn = CP.slice(CP.indexOf('function _capHeight'), CP.indexOf('function _place'));

  it('is derived from the header position, not from the owner\'s height', () => {
    expect(fn).toMatch(/_anchor\.y - GAP\) - \(ob\.y \+ _headerBottomRel \+ HEADER_GAP\)/);
  });

  it('measures the header instead of hardcoding it', () => {
    // .strip-header is sized in clamp() against --qm-vwb — it scales with the
    // strip, so a constant would be right at exactly one size.
    expect(AC).toMatch(/querySelector\('\.strip-header'\)/);
    expect(AC).toMatch(/getBoundingClientRect\(\)\.bottom/);
    expect(AC).toMatch(/openContextPicker\(\{ anchorRel, headerBottomRel,/);
  });

  it('still works for an owner that has no strip header', () => {
    // The overlay can own this picker too. Without a reported header it must
    // fall back rather than cap to zero and collapse the menu.
    expect(fn).toMatch(/if \(!\(cap > 0\)\) \{/);
    expect(fn).toMatch(/ownerH - OWNER_MARGIN/);
  });

  /**
   * …AND THEN IT FILLED THE MAIN WINDOW INSTEAD.
   *
   * "As tall as the owner" is right for the strip, where the strip is the menu's
   * whole world. Against the main window it means "as tall as a full-screen
   * app": the ceiling became the display height and the only real limit was how
   * many apps happened to be running. Eighteen of them drew a ~730px column of
   * glass down the middle of the window.
   */
  it('does not let a headerless owner make the menu as tall as the app', () => {
    expect(fn).toMatch(/Math\.min\(ownerH - OWNER_MARGIN, OVERLAY_MAX_H\)/);
  });

  /**
   * THE MAIN WINDOW NEVER SENT ONE.
   *
   * The strip has reported its header since the menu started sailing past the
   * strip's top edge. The overlay opens the very same native picker window and
   * reported nothing, so it always landed in the size fallback — and there the
   * "owner" is a full-screen app.
   */
  it('has the overlay report its header too, not just the strip', () => {
    const ov = readFileSync(path.join(D, 'src/overlay/context-picker.js'), 'utf8');
    expect(ov).toMatch(/headerBottomRel/);
    expect(ov).toMatch(/querySelector\('\.chats-tab-bar'\)/);
    // Sent on the open call, or main never sees it.
    expect(ov).toMatch(/openContextPicker\(\{ anchorRel, headerBottomRel/);
  });

  it('measures the overlay header rather than hardcoding a number', () => {
    const ov = readFileSync(path.join(D, 'src/overlay/context-picker.js'), 'utf8');
    const block = ov.slice(ov.indexOf('let headerBottomRel'), ov.indexOf('openContextPicker({ anchorRel, headerBottomRel'));
    expect(block).toMatch(/getBoundingClientRect\(\)\.bottom/);
    // `= 0` is the legitimate initialiser; a non-zero literal is the mistake.
    expect(block).not.toMatch(/headerBottomRel = [1-9]\d*/);
  });

  it('lets the strip fill itself but not the app', () => {
    // The strip's whole point is that the menu fills it. The main window is a
    // different kind of owner and takes the menu-sized ceiling as well.
    expect(fn).toMatch(/_ownerWin === state\.mainWindow.*Math\.min\(cap, OVERLAY_MAX_H\)/s);
  });

  it('uses the same ceiling the in-window fallback already draws', () => {
    // The overlay renders this menu two ways — the native acrylic window, and
    // `.ctx-picker-popover` when that is unavailable. Two numbers for one menu
    // is how they drift, so the constant is pinned to the stylesheet's value.
    const css = readFileSync(path.join(D, 'css/overlay/17-context-picker.css'), 'utf8');
    const popover = css.slice(css.indexOf('.ctx-picker-popover {'));
    const cssMax = popover.slice(0, popover.indexOf('}')).match(/max-height:\s*(\d+)px/);
    expect(cssMax, 'the fallback popover still declares a max-height').toBeTruthy();
    const jsMax = CP.match(/const OVERLAY_MAX_H = (\d+);/);
    expect(jsMax, 'the native window names its ceiling').toBeTruthy();
    expect(Number(jsMax[1])).toBe(Number(cssMax[1]));
  });

  it('keeps the floors, so a tall header cannot squeeze it to nothing', () => {
    expect(fn).toMatch(/Math\.max\(MIN_USABLE_H/);
    expect(fn).toMatch(/Math\.max\(MIN_H/);
  });

  it('clears the reported header with the rest of the per-open anchor state', () => {
    expect(CP).toMatch(/_headerBottomRel = 0; _bottomY = null/);
  });
});
