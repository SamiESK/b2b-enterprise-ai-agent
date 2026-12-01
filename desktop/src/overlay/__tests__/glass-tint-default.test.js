/**
 * "Make the default tint be 0 … universal: the sign in page, onboarding and
 * the main app and overlay." The slider starts at 0 (the bare glass) on macOS,
 * and every surface follows it. Windows starts at 60: "I want the glass tint
 * for Windows to be 60" (2026-10-18). Because every sign-in stored the default
 * of its day into the account, a stored old default reads as today's until the
 * slider is moved; any other value was a choice and stands.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const D = resolve(__dirname, '../../..');
const read = (p) => readFileSync(join(D, p), 'utf8');
const { effectiveTint, OLD_TINT_DEFAULTS } = require_(join(D, 'lib/glassTintPref.js'));
const backdrop = require_(join(D, 'lib/backdrop.js'));

describe('the default', () => {
  // Windows: 70, its floor (2026-11-08: "70% is the minimum, and the max can go to 100").
  it('is 0 on macOS and 70 on Windows', () => {
    expect(backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT).toBe(0);
    expect(backdrop.GLASS_TINT_USER_DEFAULT_A).toBe(0.7);
    const SET = read('ipc/settings.js');
    expect(SET).toMatch(/glassTint:\s+require\('\.\.\/lib\/backdrop'\)\.GLASS_TINT_USER_DEFAULT_A,/);
    expect(SET).toMatch(/glassTintMac:\s+require\('\.\.\/lib\/backdrop'\)\.MAC_OVERLAY_ALPHA_USER_DEFAULT,/);
  });
});

describe('a tint nobody chose is the default', () => {
  const mac = (stored, chosen = false) => effectiveTint('glassTintMac', stored, chosen, backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT);
  const win = (stored, chosen = false) => effectiveTint('glassTint', stored, chosen, backdrop.GLASS_TINT_USER_DEFAULT_A);

  it('nothing stored: the default', () => {
    for (const v of [undefined, null, '', 'x', NaN]) expect(mac(v)).toBe(0);
    for (const v of [undefined, null, '', 'x', NaN]) expect(win(v)).toBe(0.7);
  });

  it('an old default, never chosen: the default (every sign-in stored the one of its day)', () => {
    for (const v of OLD_TINT_DEFAULTS.glassTintMac) expect(mac(v), String(v)).toBe(0);
    expect(OLD_TINT_DEFAULTS.glassTintMac).toEqual([0.86, 0.6, 0.5]);
    expect(OLD_TINT_DEFAULTS.glassTint).toEqual([0.349, 0, 0.6]);
    expect(win(0.349)).toBe(0.7);
    expect(win(backdrop.GLASS_TINT_DEFAULT_A)).toBe(0.7);
    // The default of 2026-10-09 to 2026-10-18, and of 2026-10-18 to 2026-11-08.
    expect(win(0)).toBe(0.7);
    expect(win(0.6)).toBe(0.7);
  });

  it('chosen, even at an old default: the choice, but never under Windows’ floor', () => {
    expect(mac(0.5, true)).toBe(0.5);
    expect(mac(0, true), 'bare liquid glass, picked on purpose').toBe(0);
    // Windows' acrylic washed out to unreadable over a white page below 70
    // (2026-11-08): a choice under it, made before the floor, reads as 70.
    expect(win(0.349, true)).toBe(0.7);
    expect(win(0, true)).toBe(0.7);
    expect(win(0.85, true)).toBe(0.85);
    expect(win(1, true)).toBe(1);
    expect(win(1.4, true)).toBe(1);
  });

  it('any other value was a choice, chosen flag or not', () => {
    expect(mac(0.73)).toBe(0.73);
    expect(mac(0.2)).toBe(0.2);
    expect(win(0.75)).toBe(0.75);
    expect(win(0.5)).toBe(0.7);      // a choice, but under the Windows floor
    expect(mac('0.4')).toBe(0.4);
  });
});

describe('the wiring', () => {
  const SET = read('ipc/settings.js');
  it('the choice is recorded when the slider moves, and syncs with the tint', () => {
    expect(SET).toMatch(/glassTintChosen:\s+false,/);   // in USER_SETTINGS_DEFAULTS: synced, reset at sign-in
    const live = SET.slice(SET.indexOf("ipcMain.on('glass:set-tint-live'"), SET.indexOf("ipcMain.handle('shortcuts:validate'"));
    expect(live).toMatch(/store\.set\(GLASS_TINT_KEY, applied\);[\s\S]*store\.set\('glassTintChosen', true\);/);
  });

  it('every reader goes through glassTintFor: boot, sync, the settings page, the sign-in card', () => {
    expect(SET).toMatch(/function glassTintFor\(store\) \{\s*return require\('\.\.\/lib\/glassTintPref'\)\.effectiveTint\(/);
    expect(SET).toContain('setGlassAlpha(glassTintFor(store))');
    expect(SET).toContain('windowManager.applyGlassTint(glassTintFor(store));');
    expect(SET).toContain('glassTint: glassTintFor(store),');
    expect(SET).toMatch(/module\.exports = \{[^}]*glassTintFor/);
    const WM = read('lib/windowManager.js');
    expect(WM).toContain("_t = require('../ipc/settings').glassTintFor(store);");
    expect(WM).toContain('insertCSS(liquidGlass.onboardingCardCss(_t, { liquid: useLiquidGlass }))');
    // Nothing in main reads the raw key on its own any more.
    for (const f of ['lib/windowManager.js', 'ipc/strip.js', 'main.js']) {
      expect(read(f), f).not.toMatch(/store\.get\(['"]glassTint(Mac)?['"]/);
    }
  });

  it('the first frame starts at 0 too: the slider, the main window, the reading plate', () => {
    expect(read('overlay.html')).toContain('id="qmGlassTint" min="0" max="100" step="1" value="0">');
    expect(read('css/overlay/01-tokens.css')).toMatch(/\[data-platform=darwin\]\.qm-liquid-glass\{\s*--bg-base: rgba\(18,18,18,0\);/);
    expect(read('css/overlay/02-layout.css')).toContain('calc(var(--bg-alpha,0) * 1.3121)');
  });
});

/**
 * WINDOWS WENT BLACK AT 0. Field report, the first Windows run after the
 * default became 0: "the app is fully black and solid, but not the strip".
 * The main window's glass is WCA acrylic, and acrylic under a GradientColor
 * whose alpha byte is 0 does not draw the blur at all. The strip is on the
 * composition engine, whose tint sprite takes 0 and shows the bare glass.
 */
describe('Windows acrylic at tint 0', () => {
  it('the gradient alpha is never 0: 1/255, no tint to the eye, and the blur still draws', () => {
    const alpha = (a) => backdrop.wcaGradientColor({ r: 24, g: 20, b: 20, a }) >>> 24;
    expect(alpha(0)).toBe(1);
    expect(alpha(-1)).toBe(1);
    expect(alpha(0.001)).toBe(1);
    // Everything above is untouched: the old default, full.
    expect(alpha(0.349)).toBe(0x59);
    expect(alpha(1)).toBe(0xff);
    expect(backdrop.wcaGradientColor({ r: 24, g: 20, b: 20, a: 0 }) >>> 0).toBe(0x01141418);
  });

  it('every acrylic the app applies goes through it (main window, sign-in, Windows 10 path)', () => {
    const WM = read('lib/windowManager.js');
    const accents = WM.match(/AccentState: 4, AccentFlags: 0, GradientColor: [^,]+,/g) || [];
    expect(accents.length).toBeGreaterThanOrEqual(3);
    for (const a of accents) expect(a).toContain('GradientColor: wcaTint(),');
    expect(WM).toContain('const wcaTint = () => backdrop.wcaGradientColor();');
  });
});

// "If I put the tint all the way to 0 … this is behind the white background.
// That makes absolutely no sense. … 70% is the minimum, and the max can go to
// 100" (2026-11-08, Windows). The floor holds wherever a tint arrives: the
// slider (70 to 100 on Windows only), the native alpha main applies (a value
// synced from another computer included), and what is read back.
describe('Windows never goes under 70', () => {
  it('the native alpha clamps to the floor on Windows, and macOS keeps 0', () => {
    const src = read('lib/backdrop.js');
    expect(src).toContain("const floor = IS_WIN ? require('./glassTintPref').tintFloor('glassTint') : 0;");
    expect(src).toContain('const clamped = Math.max(floor, Math.min(1, n));');
    const { tintFloor, TINT_FLOOR } = require_(join(D, 'lib/glassTintPref.js'));
    expect(TINT_FLOOR).toEqual({ glassTint: 0.7, glassTintMac: 0 });
    expect([tintFloor('glassTint'), tintFloor('glassTintMac')]).toEqual([0.7, 0]);
  });

  it('the slider is 70 to 100 on Windows and 0 to 100 on a Mac', () => {
    const s = read('src/overlay/settings.js');
    expect(s).toContain('const MIN = isMac ? 0 : 70;');
    expect(s).toContain('slider.min = String(MIN);');
    expect(s).toContain('slider.value = String(Math.max(MIN, Math.round(a * 100)));');
  });
});
