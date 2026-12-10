import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const backdrop = createRequire(import.meta.url)(path.join(D, 'lib/backdrop.js'));

const WM   = read('lib/windowManager.js');
const SET  = read('ipc/settings.js');
const HTML = read('overlay.html');
const RJS  = read('src/overlay/settings.js');
const PRE  = read('preload.js');
const STRIP = read('src/strip/strip-init.js');


describe('the tint actually moves', () => {
  it('repacks the WCA GradientColor when the alpha changes', () => {
    const before = backdrop.wcaGradientColor();
    backdrop.setGlassAlpha(0.6);
    const after = backdrop.wcaGradientColor();
    expect(after).not.toBe(before);
    expect(after & 0x00ffffff).toBe(before & 0x00ffffff);
    expect((after >>> 24) & 0xff).toBe(Math.round(0.6 * 255));
    backdrop.setGlassAlpha(backdrop.GLASS_TINT_DEFAULT_A);
  });

  it('clamps to 0..1 and ignores junk', () => {
    expect(backdrop.setGlassAlpha(5)).toBe(1);
    expect(backdrop.setGlassAlpha(-2)).toBe(0);
    const held = backdrop.setGlassAlpha(0.4);
    expect(backdrop.setGlassAlpha('nonsense')).toBe(held);
    backdrop.setGlassAlpha(backdrop.GLASS_TINT_DEFAULT_A);
  });

  it('leaves the hue alone — alpha is the part the eye reacts to', () => {
    backdrop.setGlassAlpha(0.9);
    const t = backdrop.getGlassTint();
    expect([t.r, t.g, t.b]).toEqual([24, 20, 20]);
    backdrop.setGlassAlpha(backdrop.GLASS_TINT_DEFAULT_A);
  });
});

describe('one tint, still two engines', () => {
  it('reads the tint per use instead of caching it at boot', () => {
    expect(WM).not.toMatch(/const WCA_GLASS_TINT = /);
    expect(WM).toMatch(/const wcaTint = \(\) => backdrop\.wcaGradientColor\(\);/);
    expect((WM.match(/GradientColor: wcaTint\(\)/g) || []).length).toBe(3);
  });

  it('repaints each window on ITS engine, never both', () => {
    const fn = WM.slice(WM.indexOf('function applyGlassTint(alpha)'), WM.indexOf('module.exports = {'));
    expect(fn).toMatch(/if \(backdrop\.isNativeShape\(win\)\) backdrop\.setMaterial\(win, 'acrylic'\);/);
    expect(fn, 'else, not a second call').toMatch(/else _applyWcaAccentPolicy\(win\);/);
    expect(fn, 'both surfaces').toMatch(/state\.mainWindow, state\.miniStripWindow/);
  });

  it('routes macOS to the CSS leg BEFORE touching the WCA tint', () => {
    const fn = WM.slice(WM.indexOf('function applyGlassTint(alpha)'), WM.indexOf('module.exports = {'));
    const darwin = fn.indexOf("if (process.platform === 'darwin')");
    const setAlpha = fn.indexOf('backdrop.setGlassAlpha(alpha)');
    expect(darwin).toBeGreaterThan(-1);
    expect(darwin, 'darwin branch must precede setGlassAlpha').toBeLessThan(setAlpha);
    expect(fn).toMatch(/if \(process\.platform !== 'win32'\) return a;/);
  });
});

describe('macOS drives the same slider through CSS', () => {
  it('gives both windows the SAME alpha — the scaling ratio is gone', () => {
    expect(backdrop.macStripAlpha(0.5)).toBe(0.5);
    expect(backdrop.macStripAlpha(1)).toBe(1);
    expect(backdrop.macStripAlpha(0)).toBe(0);
    expect(backdrop.macStripAlpha('junk')).toBe(backdrop.MAC_STRIP_ALPHA_DEFAULT);
  });

  it('emits the exact rgba() shape the CSS custom property holds', () => {
    expect(backdrop.macTintCss(0.5)).toBe('rgba(18,18,18,0.5)');
    expect(backdrop.macTintCss(5)).toBe('rgba(18,18,18,1)');
    expect(backdrop.macTintCss(-1)).toBe('rgba(18,18,18,0)');
  });

  it('matches the CSS defaults it mirrors — the two files may not drift', () => {
    const ov = read('css/overlay/01-tokens.css');
    const st = read('css/strip/01-tokens.css');
    const ovRaw = /\[data-platform=darwin\][\s\S]*?--bg-base:\s*rgba\((\d+),(\d+),(\d+),([\d.]+|var\(--bg-alpha\))\)/.exec(ov);
    expect(ovRaw, 'overlay darwin --bg-base').toBeTruthy();
    const ovA = ovRaw.slice();
    if (ovA[4] === 'var(--bg-alpha)') {
      const decl = /\[data-platform=darwin\]\s*\{[\s\S]*?--bg-alpha:\s*([\d.]+)/.exec(ov);
      expect(decl, 'darwin --bg-alpha declared').toBeTruthy();
      ovA[4] = decl[1];
    }
    const stA = /\[data-platform=darwin\]\s*\{\s*--bg:\s*rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(st);
    expect(stA, 'strip darwin --bg').toBeTruthy();
    expect(Number(ovA[4])).toBeCloseTo(backdrop.MAC_OVERLAY_ALPHA_DEFAULT, 10);
    expect(Number(stA[4])).toBeCloseTo(backdrop.MAC_STRIP_ALPHA_DEFAULT, 10);
    const { r, g, b } = backdrop.MAC_TINT_RGB;
    expect([Number(ovA[1]), Number(ovA[2]), Number(ovA[3])]).toEqual([r, g, b]);
    expect([Number(stA[1]), Number(stA[2]), Number(stA[3])]).toEqual([r, g, b]);
  });

  it('pushes a ready-made rgba() to BOTH renderers, one-way — native tint first', () => {
    const fn = WM.slice(WM.indexOf('function _applyMacGlassTint(alpha)'), WM.indexOf('module.exports = {'));
    expect(fn).toMatch(/state\.mainWindow, \{ css: glassShade\.css\(a, \{ liquid: !!state\.mainWindowLiquidGlass \}\), alpha: _mainShade\.darkA \}/);
    expect(fn).toMatch(/backdrop\.applyNativeTint\(state\.miniStripWindow\)/);
    expect(fn).toMatch(/if \(stripNative\) stripVars\['--qm-glass-shade'\] = 'transparent';/);
    expect(fn).toMatch(/push\(state\.miniStripWindow, \{ vars: stripVars \}\)/);
    expect(fn).toMatch(/backdrop\.setGlassAlpha\(a\);/);
    expect(fn, 'send, not invoke — this runs every frame of a drag')
      .toMatch(/webContents\.send\('glass:tint-css'/);
  });

  it('is received by both renderers, each writing its own variables', () => {
    expect(PRE).toMatch(/onGlassTintCss: \(cb\) => ipcRenderer\.on\("glass:tint-css"/);
    expect(read('preload-strip.js')).toMatch(/onGlassTintCss: \(cb\) => ipcRenderer\.on\("glass:tint-css"/);
    expect(RJS, 'overlay writes --bg-base').toMatch(/setProperty\('--bg-base', css\)/);
    expect(STRIP, 'strip writes whatever main sent').toMatch(/setProperty\(k, v\)/);
  });

  it('seeds the strip on open, since main only pushes on change', () => {
    expect(STRIP).toMatch(/getSettings\(\)/);
  });

  describe('all three of the strip grounds move together', () => {
    it('derives every ground from ONE alpha — the shade at the slider value itself', () => {
      const v = backdrop.macStripVars(backdrop.MAC_OVERLAY_ALPHA_DEFAULT);
      expect(Object.keys(v).sort()).toEqual(['--bg', '--bg-solid', '--qm-glass-shade', '--qm-read-plate']);
      expect(v['--bg']).toBe(backdrop.macTintCss(backdrop.MAC_OVERLAY_ALPHA_DEFAULT));
      expect(v['--bg-solid']).toBe(backdrop.macTintCss(backdrop.MAC_STRIP_SOLID_ALPHA_DEFAULT));
    });

    it('moves all of them when the slider moves', () => {
      const lo = backdrop.macStripVars(0.3);
      const hi = backdrop.macStripVars(0.9);
      for (const k of ['--bg', '--bg-solid', '--qm-glass-shade']) {
        expect(lo[k], `${k} must track the slider`).not.toBe(hi[k]);
      }
    });

    it('matches --bg-solid against the stylesheet it mirrors', () => {
      const st = read('css/strip/01-tokens.css');
      const m = /\[data-platform=darwin\]\s*\{[^}]*--bg-solid:\s*rgba\((\d+),(\d+),(\d+),([\d.]+)\)/.exec(st);
      expect(m, 'strip darwin --bg-solid').toBeTruthy();
      expect(Number(m[4])).toBeCloseTo(backdrop.MAC_STRIP_SOLID_ALPHA_DEFAULT, 10);
    });

    it('lets a shade land on the glass path, on the SHARED surface node', () => {
      const CSS = read('css/surface-morph.css');
      expect(CSS).toMatch(/body\.qm-glass:not\(\.qm-morphing\) \.pill\.surface,\s*\n\s*body\.qm-glass\.qm-mercury\.qm-morphing \.pill\.surface \{\s*\n\s*background: var\(--qm-glass-shade, transparent\) !important;\s*\n\s*\}/);
      expect(CSS, 'and it must not be gated off the panel')
        .not.toMatch(/body\.qm-glass:not\(\.qm-morphing\):not\(\.qm-expanded\) \.pill\.surface \{\s*\n\s*background: var\(--qm-glass-shade/);
      expect(CSS, 'the inner layer keeps painting nothing')
        .toMatch(/body\.qm-glass \.pill\.surface > \.strip\.layer \{\s*\n\s*background: transparent !important;/);
    });

    it('defaults to transparent, so every non-macOS path is unchanged', () => {
      expect(read('css/surface-morph.css')).toMatch(/var\(--qm-glass-shade, transparent\)/);
    });

    it('keeps the renderer\'s restated maths equal to backdrop.js', () => {
      expect(STRIP).toMatch(/const strip = a;/);
      expect(STRIP, 'the shade ratio must not quietly return').not.toMatch(/0\.52 \/ 0\.86/);
      expect(STRIP).toMatch(/0\.88 \/ 0\.86/);
      expect(backdrop.MAC_STRIP_SOLID_ALPHA_DEFAULT / backdrop.MAC_OVERLAY_ALPHA_DEFAULT)
        .toBeCloseTo(0.88 / 0.86, 10);
    });
  });
});

describe('the slider', () => {
  it('exists, 0..100, with a live readout', () => {
    expect(HTML).toMatch(/id="qmGlassTint"[^>]*min="0"[^>]*max="100"[^>]*step="1"/);
    expect(HTML).toMatch(/id="qmGlassTintVal"/);
  });

  it('is one-way and coalesced — a drag needs no answer', () => {
    expect(PRE).toMatch(/setGlassTintLive: \(alpha\) => ipcRenderer\.send\("glass:set-tint-live"/);
    expect(RJS).toMatch(/_coalescedSlider\(\(alpha\) => window\.electronAPI\.setGlassTintLive\(alpha\)\)/);
  });

  it('talks in position while main talks in factors', () => {
    const fn = RJS.slice(RJS.indexOf("const slider = $('qmGlassTint')"), RJS.indexOf("const slider = $('qmStripScale')"));
    expect(fn).toMatch(/const a = Number\(slider\.value\) \/ 100;/);
    expect(fn, 'the same 0..1 goes to the local paint and to main').toMatch(/setLocal\(a\);\s*\n\s*tintLive\(a\);/);
  });

  it('seeds its handle from the stored value', () => {
    expect(SET).toMatch(/glassTint: glassTintFor\(store\)/);
    const fn = RJS.slice(RJS.indexOf("const slider = $('qmGlassTint')"), RJS.indexOf("const slider = $('qmStripScale')"));
    expect(fn).toMatch(/getSettings\(\)/);
    expect(fn).toMatch(/Math\.round\(a \* 100\)/);
  });
});

describe('it persists and travels', () => {
  it('is stored on every tick and marked for sync', () => {
    const h = SET.slice(SET.indexOf("ipcMain.on('glass:set-tint-live'"), SET.indexOf("ipcMain.handle('shortcuts:validate'"));
    expect(h).toMatch(/store\.set\(GLASS_TINT_KEY, applied\)/);
    expect(h, 'the value APPLIED, not the value asked for').toMatch(/const applied = windowManager\.applyGlassTint\(alpha\)/);
    expect(h).toMatch(/_settingsModifiedAt/);
  });

  it('rides the settings sync, with its default from ONE place', () => {
    expect(SET).toMatch(/glassTint:\s+require\('\.\.\/lib\/backdrop'\)\.GLASS_TINT_USER_DEFAULT_A/);
    expect(SET).toMatch(/glassTintMac:\s+require\('\.\.\/lib\/backdrop'\)\.MAC_OVERLAY_ALPHA_USER_DEFAULT/);
    const fx = SET.slice(SET.indexOf('function applyUserSettingsSideEffects'), SET.indexOf('function register(deps)'));
    expect(fx).toMatch(/const _tint = s\[GLASS_TINT_KEY\]/);
    expect(fx).toMatch(/windowManager\.applyGlassTint\(glassTintFor\(store\)\)/);
  });

  it('keeps the two platforms in SEPARATE keys', () => {
    expect(SET).toMatch(/const GLASS_TINT_KEY = process\.platform === 'darwin' \? 'glassTintMac' : 'glassTint';/);
    expect(backdrop.MAC_OVERLAY_ALPHA_DEFAULT).not.toBe(backdrop.GLASS_TINT_DEFAULT_A);
    expect(backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT).not.toBe(backdrop.GLASS_TINT_DEFAULT_A);
  });

  it('the START POSITION is its own number on both platforms, not the material constant: 0 on macOS, 70 on Windows', () => {
    expect(backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT).toBe(0);
    expect(backdrop.GLASS_TINT_USER_DEFAULT_A).toBe(0.7);
    expect(backdrop.GLASS_TINT_DEFAULT_A, 'the Windows material keeps its own value').toBeCloseTo(0.349, 3);
    expect(readFileSync(path.join(D, 'overlay.html'), 'utf8'))
      .toContain('id="qmGlassTint" min="0" max="100" step="1" value="0">\n                    <span class="qm-range-value" id="qmGlassTintVal">0</span>');
    expect(backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT,
      'the preference must be free to move without dragging the material with it')
      .not.toBe(backdrop.MAC_OVERLAY_ALPHA_DEFAULT);
    expect(backdrop.MAC_STRIP_SOLID_ALPHA_DEFAULT / backdrop.MAC_OVERLAY_ALPHA_DEFAULT)
      .toBeCloseTo(0.88 / 0.86, 10);
  });
});

describe('Windows without native glass: the slider moves the CSS shade', () => {
  const pref = createRequire(import.meta.url)(path.join(D, 'lib/glassTintPref.js'));

  it('maps 70 to today\'s look and 100 to solid', () => {
    expect(pref.winCssAlpha(0.7, pref.WIN_CSS_BASE.main)).toBe(0.3);
    expect(pref.winCssAlpha(1, pref.WIN_CSS_BASE.main)).toBe(1);
    expect(pref.winCssAlpha(0.85, pref.WIN_CSS_BASE.main)).toBe(0.65);
    expect(pref.winCssAlpha(0.7, pref.WIN_CSS_BASE.stripSolid)).toBe(0.88);
    expect(pref.winCssAlpha(1, pref.WIN_CSS_BASE.stripSolid)).toBe(1);
    expect(pref.winCssAlpha('junk', pref.WIN_CSS_BASE.main)).toBe(0.3);
    expect(pref.winCssAlpha(5, pref.WIN_CSS_BASE.main)).toBe(1);
  });

  it('keeps the CSS default in step with the mapping floor', () => {
    const ov = read('css/overlay/01-tokens.css');
    const m = /\[data-platform=win32\]\s*\{\s*--bg-base:\s*rgba\(24, 24, 27, var\(--qm-win-shade, ([\d.]+)\)\);/.exec(ov);
    expect(m, 'win32 --bg-base reads --qm-win-shade').toBeTruthy();
    expect(Number(m[1])).toBe(pref.WIN_CSS_BASE.main);
    const st = read('css/strip/01-tokens.css');
    const s = /--bg-solid:rgba\(24, 24, 27, ([\d.]+)\)/.exec(st);
    expect(Number(s[1])).toBe(pref.WIN_CSS_BASE.stripSolid);
    expect(ov).toMatch(/\[data-platform=win32\]\.qm-win-glass \{\s*--bg-base: transparent;/);
  });

  it('pushes the shade to both windows after the native leg', () => {
    const fn = WM.slice(WM.indexOf('function applyGlassTint(alpha)'), WM.indexOf('function _applyMacGlassTint(alpha)'));
    expect(fn).toMatch(/_pushWinCssShade\(state\.mainWindow\);\s*_pushWinCssShade\(state\.miniStripWindow\);\s*return a;/);
    expect(fn).toMatch(/const native = !_glassDisabled && state\.mainWindowGlassMode !== 'system';/);
    expect(fn).toMatch(/'--qm-win-shade': native \? '' :/);
    expect(fn).toMatch(/'--bg-solid': `rgba\(24, 24, 27, /);
    expect(WM).toMatch(/webContents\.on\('did-finish-load', \(\) => _pushWinCssShade\(state\.mainWindow\)\)/);
  });

  it('is written by both renderers', () => {
    expect(RJS).toMatch(/setProperty\('--qm-win-shade', v\)/);
    expect(RJS).toMatch(/removeProperty\('--qm-win-shade'\)/);
    expect(STRIP).toMatch(/getAttribute\('data-platform'\) === 'win32'[\s\S]*?setProperty\('--bg-solid', v\)/);
  });
});
