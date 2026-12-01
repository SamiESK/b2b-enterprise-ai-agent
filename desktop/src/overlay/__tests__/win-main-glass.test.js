/**
 * THE WINDOWS MAIN WINDOW WAS BLACK UNDER ELECTRON 43: black while focused,
 * grey when clicked away, at every Glass tint position, while the strip was
 * fine. It was created with backgroundMaterial: 'acrylic' and then overrode
 * it (DWMSBT_NONE + WCA acrylic), a workaround for Electron 33's backdrop bugs
 * that Electron has since fixed; under Electron 43 the override left only the
 * DWM frame showing. Electron's own acrylic is the default now
 * (lib/winMainGlass.js).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const D = resolve(__dirname, '../../..');
const read = (p) => readFileSync(join(D, p), 'utf8');
const { winMainGlassMode, MODES, DEFAULT_MODE } = require_(join(D, 'lib/winMainGlass.js'));

describe('the mode', () => {
  it("defaults to the strip's engine (\"just like the mini strip\"); QM_WIN_MAIN_GLASS picks another for a run", () => {
    expect(DEFAULT_MODE).toBe('composition');
    expect(MODES).toEqual(['system', 'composition', 'wca']);
    expect(winMainGlassMode({})).toBe('composition');
    expect(winMainGlassMode({ QM_WIN_MAIN_GLASS: 'WCA' })).toBe('wca');
    expect(winMainGlassMode({ QM_WIN_MAIN_GLASS: ' System ' })).toBe('system');
    expect(winMainGlassMode({ QM_WIN_MAIN_GLASS: 'mica' })).toBe('composition');   // not a mode
    expect(winMainGlassMode(undefined)).toBe('composition');
  });
});

describe('the Windows 11 main window', () => {
  const WM = read('lib/windowManager.js');
  const block = WM.slice(WM.indexOf('  if (isWin11) {\n    const DWMWA_SYSTEMBACKDROP_TYPE'), WM.indexOf('  // Windows 10 legacy path'));

  it('is created with Electron acrylic, and only the wca mode overrides it', () => {
    expect(WM).toContain("...(isWin11 ? { backgroundMaterial: 'acrylic' } : {}),");
    // Decided before the window exists, so the page is tagged before its first paint.
    expect(WM).toContain("const _winGlassMode = isWin11 ? require('./winMainGlass').winMainGlassMode() : null;");
    expect(WM.indexOf('const _winGlassMode = ')).toBeLessThan(WM.indexOf('state.mainWindow = new BrowserWindow({'));
    expect(block).toContain('let _mainGlass = _winGlassMode;');
    // The override (DWMSBT_NONE + WCA) runs for 'wca' alone, on every path
    // that calls it: pre-show, reveal, focus, show, state changes.
    expect(block).toMatch(/const _applyGlass = \(label = ''\) => \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(_mainGlass !== 'wca'\) return;/);
    expect(block.indexOf("if (_mainGlass !== 'wca') return;")).toBeLessThan(block.indexOf('_winRgn.dwmSetAttr(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, [DWMSBT_NONE], 4)'));
  });

  it('shows at once without the hidden maximize/restore wake cycle unless the WCA accent needs waking', () => {
    const ready = block.slice(block.indexOf("state.mainWindow.once('ready-to-show'"), block.indexOf('// Wake the WCA acrylic'));
    expect(ready).toMatch(/if \(_mainGlass !== 'wca'\) \{[\s\S]*state\.mainWindow\.setOpacity\(targetOpacity\);\s*state\.mainWindow\.show\(\);[\s\S]*return;\s*\}/);
  });

  it('composition: the strip engine behind the page, with Windows keeping its corners; falls back to Electron acrylic', () => {
    expect(block).toMatch(/backdrop\.attach\(state\.mainWindow, \{\s*material: 'acrylic',\s*killSystemBackdrop: true,[\s\S]*disableDwmRounding: false,\s*shape: \{ x: 0, y: 0, radius: WIN11_MAIN_RADIUS \},/);
    expect(block).toContain('attached = backdrop.isNativeShape(state.mainWindow);');
    expect(block).toMatch(/radius: state\.mainWindow\.isMaximized\(\) \? 0 : WIN11_MAIN_RADIUS/);
    expect(block).toMatch(/\} else \{\s*_mainGlass = 'system';\s*\}/);
    expect(WM).toContain('const WIN11_MAIN_RADIUS = 8;');
    expect(block).toContain('state.mainWindowGlassMode = _mainGlass;');
  });

  it('the Glass tint slider does not push the WCA accent back onto Electron acrylic', () => {
    const fn = WM.slice(WM.indexOf('function applyGlassTint(alpha) {'), WM.indexOf('function _applyMacGlassTint('));
    expect(fn).toContain("if (win === state.mainWindow && state.mainWindowGlassMode === 'system') continue;");
    expect(fn.indexOf("state.mainWindowGlassMode === 'system'")).toBeLessThan(fn.indexOf('_applyWcaAccentPolicy(win)'));
  });

  it('Windows 10 keeps its own transparent WCA window, untouched', () => {
    const win10 = WM.slice(WM.indexOf('  // Windows 10 legacy path'), WM.indexOf('  // Windows 10 legacy path') + 600);
    expect(win10).toMatch(/if \(isWin && !isWin11\) \{/);
    expect(win10).toContain('GradientColor: wcaTint()');
  });
});

describe("on the strip's engine the page paints no ground of its own, like the strip's panel", () => {
  const WM = read('lib/windowManager.js');
  it('tagged before the first paint, untagged if the engine would not attach', () => {
    expect(WM).toContain("...(_winGlassMode === 'composition' ? { additionalArguments: ['--qm-win-glass'] } : {}),");
    expect(read('preload.js')).toContain("winGlass: Array.isArray(process.argv) && process.argv.includes('--qm-win-glass'),");
    expect(read('platform-detect.js')).toMatch(/root\.setAttribute\('data-platform', 'win32'\);[\s\S]{0,200}window\.electronAPI\.winGlass\) root\.classList\.add\('qm-win-glass'\)/);
    expect(WM).toMatch(/if \(_winGlassMode === 'composition' && _mainGlass !== 'composition'\) \{\s*try \{ state\.mainWindow\.webContents\.executeJavaScript\("document\.documentElement\.classList\.remove\('qm-win-glass'\)"\);/);
  });
  it('the ground is transparent there and only there; elsewhere on Windows it stays', () => {
    const css = read('css/overlay/01-tokens.css');
    expect(css).toMatch(/\[data-platform=win32\]\.qm-win-glass \{\s*--bg-base: transparent;\s*\}/);
    expect(css).toMatch(/\[data-platform=win32\] \{\s*--bg-base: rgba\(24, 24, 27, 0\.3\);/);
  });
});
