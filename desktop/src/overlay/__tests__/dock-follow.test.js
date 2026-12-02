import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const probe = require_(path.resolve(D, 'lib/macDockProbe.js'));
const WM = read('lib', 'windowManager.js');

const display = (waBottom) => ({ bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: waBottom - 38 } });

describe('where the Dock is', () => {
  it('reads the probe lines', () => {
    expect(probe.parseDockLine('frame 380 910 752 72')).toEqual({ x: 380, y: 910, w: 752, h: 72 });
    expect(probe.parseDockLine('none')).toBeNull();
    expect(probe.parseDockLine('garbage')).toBeUndefined();
  });

  it('a visible bottom Dock keeps the room it always had (never less than the work area)', () => {
    expect(probe.dockBottomInset(display(904), { x: 380, y: 910, w: 752, h: 72 })).toBe(Math.max(982 - 904, 72 + probe.DOCK_GAP));
  });

  it('auto-hidden Dock or a fullscreen app: the bottom edge is free', () => {
    expect(probe.dockBottomInset(display(978), { x: 380, y: 982, w: 752, h: 72 })).toBe(0);
    expect(probe.dockBottomInset(display(904), { x: 380, y: 990, w: 752, h: 72 })).toBe(0);
  });

  it('an auto-hide Dock sliding up makes room again', () => {
    expect(probe.dockBottomInset(display(978), { x: 380, y: 910, w: 752, h: 72 })).toBe(72 + probe.DOCK_GAP);
  });

  it('a Dock on another display or on a side leaves this bottom alone; no data changes nothing', () => {
    expect(probe.dockBottomInset(display(978), { x: 2000, y: 910, w: 752, h: 72 })).toBe(0);
    expect(probe.dockBottomInset(display(978), { x: 0, y: 200, w: 72, h: 600 })).toBeNull();
    expect(probe.dockBottomInset(display(978), undefined)).toBeNull();
  });
});

describe('the pill and strip follow it', () => {
  it('every bottom placement uses the live Dock, not the work area', () => {
    expect(WM).toMatch(/function pillPositionFor\(display, w\) \{\n\s*const \{ x: dx, y: dy, width: dw, height: dh \} = _placementArea\(display\);/);
    expect(WM).toMatch(/const wa = _placementArea\(_pillDisplay\(\)\);/);
    expect(WM).toMatch(/const wa = _placementArea\(display, \{ h, v \}\);/);
    expect(WM).toMatch(/workArea = _placementArea\(_pillDisplay\(\)\);/);
    const fn = WM.slice(WM.indexOf('function _placementArea('), WM.indexOf('let _dockGlide'));
    expect(fn).toMatch(/process\.platform !== 'darwin' \|\| !a \|\| a\.v !== 'bottom'\) return wa;/);
    expect(fn).toMatch(/if \(inset == null\) return wa;/);
  });

  it('slides, and never fights a morph, a drag, a resize or the notification lift', () => {
    const fn = WM.slice(WM.indexOf('function _followDock('), WM.indexOf('function _startDockFollow('));
    expect(fn).toMatch(/state\.stripMorphing \|\| state\.pillDragging \|\| state\._stripDragLive \|\| state\._stripResizing \|\| state\._budLifting/);
    expect(fn).toMatch(/setInterval\(/);
    expect(fn).toMatch(/1 - Math\.pow\(1 - i \/ steps, 3\)/);
    expect(WM).toMatch(/state\._budLifting \|\| state\._dockFollowing\) return;/);
  });

  it('the probe is started with the tracker, and only after the System Events grant', () => {
    expect(WM).toMatch(/function startFloatingPillDisplayTracking\(\) \{\n\s*if \(state\.floatingPillTrackInterval\) return;\n\s*_startDockFollow\(\);/);
    const src = read('lib', 'macDockProbe.js');
    expect(src).toMatch(/m\.systemEvents === 'granted'\) _start\(\)/);
    expect(src).toMatch(/if \(_stopped \|\| \+\+_restarts > 5\) return;/);
    expect(WM).toMatch(/app\.on\('will-quit', \(\) => probe\.stop\(\)\)/);
  });
});
