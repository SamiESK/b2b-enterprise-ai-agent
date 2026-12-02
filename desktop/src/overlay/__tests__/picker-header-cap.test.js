import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CP = readFileSync(path.join(D, 'ipc/contextPicker.js'), 'utf8');
const AC = readFileSync(path.join(D, 'src/strip/app-context.js'), 'utf8');

describe('picker height cap', () => {
  const fn = CP.slice(CP.indexOf('function _capHeight'), CP.indexOf('function _place'));

  it('is derived from the header position, not from the owner\'s height', () => {
    expect(fn).toMatch(/_anchor\.y - GAP\) - \(ob\.y \+ _headerBottomRel \+ HEADER_GAP\)/);
  });

  it('measures the header instead of hardcoding it', () => {
    expect(AC).toMatch(/querySelector\('\.strip-header'\)/);
    expect(AC).toMatch(/getBoundingClientRect\(\)\.bottom/);
    expect(AC).toMatch(/openContextPicker\(\{ anchorRel, headerBottomRel,/);
  });

  it('still works for an owner that has no strip header', () => {
    expect(fn).toMatch(/if \(!\(cap > 0\)\) \{/);
    expect(fn).toMatch(/ownerH - OWNER_MARGIN/);
  });

  it('does not let a headerless owner make the menu as tall as the app', () => {
    expect(fn).toMatch(/Math\.min\(ownerH - OWNER_MARGIN, OVERLAY_MAX_H\)/);
  });

  it('has the overlay report its header too, not just the strip', () => {
    const ov = readFileSync(path.join(D, 'src/overlay/context-picker.js'), 'utf8');
    expect(ov).toMatch(/headerBottomRel/);
    expect(ov).toMatch(/querySelector\('\.chats-tab-bar'\)/);
    expect(ov).toMatch(/openContextPicker\(\{ anchorRel, headerBottomRel/);
  });

  it('measures the overlay header rather than hardcoding a number', () => {
    const ov = readFileSync(path.join(D, 'src/overlay/context-picker.js'), 'utf8');
    const block = ov.slice(ov.indexOf('let headerBottomRel'), ov.indexOf('openContextPicker({ anchorRel, headerBottomRel'));
    expect(block).toMatch(/getBoundingClientRect\(\)\.bottom/);
    expect(block).not.toMatch(/headerBottomRel = [1-9]\d*/);
  });

  it('lets the strip fill itself but not the app', () => {
    expect(fn).toMatch(/_ownerWin === state\.mainWindow.*Math\.min\(cap, OVERLAY_MAX_H\)/s);
  });

  it('uses the same ceiling the in-window fallback already draws', () => {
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
