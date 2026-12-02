import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const WM = readFileSync(path.join(D, 'lib/windowManager.js'), 'utf8');


const SHOW = WM.slice(WM.indexOf('function _showAnchorOverlay'), WM.indexOf('function _hotAnchorOverlay'));

describe('the grid is raised when it is shown', () => {
  it('calls moveTop on the show path, not only on a later tick', () => {
    expect(SHOW).toMatch(/w\.moveTop\(\)/);
  });

  it('raises AFTER the Space calls, which reset window ordering', () => {
    const raise = SHOW.indexOf('w.moveTop()');
    const lastSpaceCall = SHOW.lastIndexOf('setVisibleOnAllWorkspaces');
    expect(raise).toBeGreaterThan(lastSpaceCall);
  });

  it('raises after the window is actually on screen', () => {
    expect(SHOW.indexOf('showInactive()')).toBeLessThan(SHOW.indexOf('w.moveTop()'));
  });

  it('paints the chips after raising, so nothing renders into a hidden window', () => {
    expect(SHOW.indexOf('w.moveTop()')).toBeLessThan(SHOW.indexOf('__qmSlots'));
  });
});

describe('the pill stays above its own grid', () => {
  it('raises the pill too', () => {
    expect(SHOW).toMatch(/state\.miniStripWindow;[\s\S]{0,220}?moveTop\(\)/);
  });

  it('never yanks a focused window', () => {
    expect(SHOW).toMatch(/!p\.isFocused\(\)/);
  });

  it('checks the window is alive and visible first', () => {
    expect(SHOW).toMatch(/!p\.isDestroyed\(\) && p\.isVisible\(\)/);
  });
});

describe('both drag paths get it, because both go through the show path', () => {
  it('the pill drag shows the grid there', () => {
    const drag = WM.slice(WM.indexOf('function startPillDrag'), WM.indexOf('const stopDrag ='));
    expect(drag).toMatch(/_showAnchorOverlay\(/);
  });

  it('the strip drag shows the grid AND re-asserts it, which it never used to', () => {
    const strip = WM.slice(WM.indexOf("win.on('move'"), WM.indexOf("win.on('move'") + 2600);
    expect(strip).toMatch(/_showAnchorOverlay\(/);
    expect(strip).toMatch(/_stripOvTick % 3/);
    expect(strip).toMatch(/ov\.moveTop\(\)/);
  });

  it('keeps the pill drag re-assert for mid-drag Space switches', () => {
    const drag = WM.slice(WM.indexOf('function startPillDrag'), WM.indexOf('const stopDrag ='));
    expect(drag).toMatch(/_ovTick % 3/);
    expect(drag).toMatch(/ov\.moveTop\(\)/);
  });
});

describe('the reveal does not wait for a frame that may never come', () => {
  const HTML = readFileSync(path.join(D, 'anchor-overlay.html'), 'utf8');

  it('adds the reveal class without a frame callback', () => {
    expect(HTML).not.toMatch(/requestAnimationFrame\s*\(/);
    expect(HTML).toMatch(/document\.body\.classList\.add\('on'\)/);
  });

  it('still forces the layout the transition needs to run from', () => {
    expect(HTML).toMatch(/void document\.body\.offsetHeight;/);
    expect(HTML.indexOf('offsetHeight')).toBeLessThan(HTML.indexOf("classList.add('on')"));
  });

  it('stops Chromium throttling the overlay renderer at all', () => {
    const create = WM.slice(WM.indexOf('function _ensureAnchorOverlay'), WM.indexOf('_hookAnchorOverlayDisplayEvents();\n  const d'));
    expect(WM).toMatch(/backgroundThrottling: false/);
    expect(create.length).toBeGreaterThan(0);
  });

  it('keeps the chips invisible until the class lands, so the reveal is real', () => {
    expect(HTML).toMatch(/\.slot \{[\s\S]*?opacity: 0;/);
    expect(HTML).toMatch(/body\.on \.slot \{ opacity: 1;/);
  });
});

describe('the chips read on any background, not just a dark wallpaper', () => {
  const HTML = readFileSync(path.join(D, 'anchor-overlay.html'), 'utf8');
  const slot = HTML.slice(HTML.indexOf('  .slot {'), HTML.indexOf('body.on .slot {'));
  const hot  = HTML.slice(HTML.indexOf('body.on .slot.hot {'), HTML.indexOf('</style>'));

  it('carries a dark contour so a white rim survives a white app', () => {
    expect(slot).toMatch(/0 0 0 1px rgba\(0, 0, 0/);
    expect(hot).toMatch(/0 0 0 1px rgba\(0, 0, 0/);
  });

  it('is a rim and a glow, never a fill', () => {
    expect(slot).toMatch(/background: transparent;/);
    expect(slot).toMatch(/border: none;/);
    expect(slot).toMatch(/inset 0 0 0 1\.5px rgba\(96, 165, 250/);
    expect(slot).toMatch(/0 0 16px rgba\(59, 130, 246/);
  });

  it('lights the chosen slot by brightening the outline, not by filling it', () => {
    expect(hot).toMatch(/inset 0 0 0 2px rgba\(96, 165, 250, 1\)/);
    expect(hot).toMatch(/0 0 26px rgba\(59, 130, 246/);
    expect(hot).not.toMatch(/background: rgba/);
  });

  it('uses COMMAND MODE\'s blue, read from the pill rather than copied by eye', () => {
    const PILL = readFileSync(path.join(D, 'css/collapsed-pill.css'), 'utf8');
    const cmd = PILL.slice(PILL.indexOf('.pill.mode-command.state-listening'), PILL.indexOf('.pill.mode-command.state-listening') + 260);
    const rim = cmd.match(/inset 0 0 0 1\.5px rgba\((\d+, \d+, \d+)/);
    const glow = cmd.match(/0 0 14px rgba\((\d+, \d+, \d+)/);
    expect(rim, 'command mode still has a rim to match').toBeTruthy();
    expect(glow, 'command mode still has a glow to match').toBeTruthy();
    expect(slot).toContain(`rgba(${rim[1]}`);
    expect(slot).toContain(`rgba(${glow[1]}`);
  });

  it('no longer washes a white app grey with the scrim', () => {
    const m = HTML.match(/#scrim \{[\s\S]*?background: rgba\(8, 8, 12, ([\d.]+)\)/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(0.05);
  });
});

describe('the grid is an NSPanel, like every overlay that works', () => {
  const create = WM.slice(WM.indexOf('function _ensureAnchorOverlay'), WM.indexOf("try { w.setIgnoreMouseEvents(true); } catch {}"));

  it("carries type: 'panel' on macOS", () => {
    expect(create).toMatch(/type: 'panel'/);
  });

  it('gates it to darwin — the option is meaningless elsewhere', () => {
    expect(create).toMatch(/process\.platform === 'darwin' \? \{ type: 'panel' \}/);
  });

  it('matches the pill on the buttons AppKit would otherwise build', () => {
    expect(create).toMatch(/minimizable: false/);
    expect(create).toMatch(/maximizable: false/);
  });

  it('is still click-through and unfocusable — a panel, not a participant', () => {
    expect(create).toMatch(/focusable: false/);
    expect(WM).toMatch(/w\.setIgnoreMouseEvents\(true\)/);
  });
});
