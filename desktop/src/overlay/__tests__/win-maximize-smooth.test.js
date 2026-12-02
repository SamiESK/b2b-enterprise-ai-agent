import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const WM = read('lib/windowManager.js');
const SETTINGS = read('ipc/settings.js');

describe('Windows maximize / restore: no mid-animation flash or hitch', () => {
  it('the maximize button paints the solid ground BEFORE the window moves, like minimize', () => {
    const h = SETTINGS.slice(SETTINGS.indexOf('ipcMain.handle("maximize-window"'));
    const body = h.slice(0, h.indexOf('});') + 3);
    expect(body).toMatch(/async \(\) =>/);
    const shield = body.indexOf('await state._shieldMainWindowSolid()');
    expect(shield).toBeGreaterThan(-1);
    expect(shield).toBeLessThan(body.indexOf('.maximize()'));
    expect(shield).toBeLessThan(body.indexOf('.unmaximize()'));
    expect(SETTINGS).toMatch(/await state\._shieldMainWindowSolid\(\); \} catch \{\}\s*\n\s*if \(state\.mainWindow && !state\.mainWindow\.isDestroyed\(\)\) state\.mainWindow\.minimize\(\);/);
  });

  it('a state change re-applies the glass only after the animation, never 60ms into it', () => {
    expect(WM).toMatch(/const _onStateChange = \(\) => \{ _shieldTransition\(\); _reapplyGlassAfterAnim\(\); \};/);
    const fn = WM.slice(WM.indexOf('const _reapplyGlassAfterAnim'), WM.indexOf('};', WM.indexOf('const _reapplyGlassAfterAnim')));
    expect(fn).toMatch(/setTimeout\(_applyGlass, MAX_ANIM_MS \+ 20\)/);
    expect(fn).not.toMatch(/setTimeout\(_applyGlass, 60\)/);
    expect(WM).toMatch(/const MAX_ANIM_MS = 300;/);
    expect(WM).toMatch(/webContents\.on\('did-finish-load', _reapplyGlass\)/);
  });

  it('the glass fades back right after the animation, on an even curve', () => {
    expect(WM).toMatch(/const SHIELD_HOLD_MS = MAX_ANIM_MS \+ 80;/);
    const fn = WM.slice(WM.indexOf('const _shieldTransition'), WM.indexOf('state._shieldMainWindowSolid = () =>'));
    expect(fn).toMatch(/\}, SHIELD_HOLD_MS\);/);
    expect(fn).not.toMatch(/\}, 550\);/);
    expect(WM).toMatch(/'background 240ms cubic-bezier\(0\.4, 0, 0\.2, 1\)'/);
    expect(WM).not.toMatch(/'background 160ms ease'/);
  });

  it('every state change still shields: maximize, unmaximize, restore', () => {
    for (const ev of ['maximize', 'unmaximize', 'restore']) {
      expect(WM).toMatch(new RegExp(`state\\.mainWindow\\.on\\('${ev}',\\s*_onStateChange\\);`));
    }
  });
});

describe('macOS un-minimize: one vibrancy rebuild, covered, then a fade', () => {
  const hr = WM.slice(WM.indexOf('const _hardResetVibrancy = '), WM.indexOf("state.mainWindow.on('restore', _hardResetVibrancy)"));

  it('coalesces the restore + show burst into one rebuild', () => {
    expect(hr).toMatch(/if \(_rebuildQueued\) return;/);
    expect(hr).toMatch(/_rebuildQueued = true;/);
    expect((hr.match(/_rebuildMainGlass\(win\)/g) || []).length).toBe(1);
  });

  it('paints the ground solid and waits for it BEFORE tearing the view down, then fades it back', () => {
    const ground = hr.indexOf("await _paintGround('rgb(18,18,18)', 0)");
    expect(ground).toBeGreaterThan(-1);
    expect(ground).toBeLessThan(hr.indexOf('_rebuildMainGlass(win)'));
    expect(hr).toMatch(/_paintGround\('transparent', 240\)/);
    expect(hr).toMatch(/if \(tok !== _rebuildTok \|\| _fsShieldUp\) return;/);
    expect(WM).toMatch(/const _paintGround = [\s\S]{0,700}requestAnimationFrame\(\(\) => requestAnimationFrame\(\(\) => resolve\(\)\)\)/);
  });

  it('still defers to the fullscreen shield, and still rebuilds on restore, show, wake and unlock', () => {
    expect(hr.indexOf('_vibrancyResetPending = true')).toBeLessThan(hr.indexOf('_rebuildMainGlass(win)'));
    for (const hook of ["state.mainWindow.on('restore', _hardResetVibrancy)", "state.mainWindow.on('show',    _hardResetVibrancy)",
      "powerMonitor.on('resume',        _hardResetVibrancy)", "powerMonitor.on('unlock-screen', _hardResetVibrancy)"]) {
      expect(WM).toContain(hook);
    }
  });
});

describe('macOS Liquid Glass: no solid flash on launch or un-minimize', () => {
  const hr = WM.slice(WM.indexOf('const _hardResetVibrancy = '), WM.indexOf("state.mainWindow.on('restore', _hardResetVibrancy)"));
  it('the show/restore rebuild is skipped entirely on a Liquid Glass window, before any ground is painted', () => {
    const skip = hr.indexOf('if (state.mainWindowLiquidGlass) return;');
    expect(skip).toBeGreaterThan(-1);
    expect(skip).toBeLessThan(hr.indexOf("_paintGround('rgb(18,18,18)', 0)"));
    expect(skip).toBeLessThan(hr.indexOf('_rebuildMainGlass(win)'));
  });
  it('fullscreen still re-adds the glass for its corners, under its own shield', () => {
    expect(WM).toMatch(/\} else if \(state\.mainWindowLiquidGlass\) \{[\s\S]{0,300}_rebuildMainGlass\(state\.mainWindow\);/);
  });
});

describe('macOS Liquid Glass: the first frame on screen is the finished one', () => {
  it('the window is created hidden and shown at ready-to-show, with a failsafe', () => {
    expect(WM).toMatch(/const _revealAtReady = isMac && useLiquidGlass;/);
    expect(WM).toMatch(/show: !isWin11 && !_revealAtReady,/);
    const r = WM.slice(WM.indexOf('if (_revealAtReady) {'), WM.indexOf('setTimeout(_reveal, 1500);') + 30);
    expect(r).toMatch(/_mw\.once\('ready-to-show', _reveal\);/);
    expect(r).toMatch(/if \(!_mw\.isDestroyed\(\) && !_mw\.isVisible\(\)\) _mw\.show\(\);/);
  });
});
