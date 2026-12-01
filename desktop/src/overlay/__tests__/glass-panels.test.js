import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const noComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * THE LITTLE WINDOWS, IN THE WINDOW'S OWN GLASS. Add word, New task, the
 * docs, the confirm dialogs… were near-solid dark slabs over an app blurred
 * out behind them, while the window itself was Liquid Glass. A frosted version
 * came next, and was not wanted: "it should just have the same tint as the
 * main app… change based on the tint level i give it."
 *
 * So a panel is a pane of the window: the native glass behind the page, with
 * the window's tint (--bg-base, and the reading plate on Liquid Glass) on it.
 * The glass is behind the WHOLE page, so the app is cut away under each open
 * panel (glass-holes.js) and the panel paints the tint where the app was.
 *
 * Windows of their own (the bell's list, the Transforms menu, the context
 * picker) get the REAL material, the main window's Liquid Glass.
 */

// ── In the window: the window's own glass and tint ─────────────────────────
const GLASS = noComments(read('css/overlay/04-glass.css'));
const PANELS = ['.sn-modal', '.dv-modal', '.qd-modal', '.qd-preset', '.qm-dlg', '.rl-modal', '.qm-res'];
const SCRIMS = ['.sn-modal-overlay', '.dv-modal-overlay', '.qd-modal-backdrop', '.qd-preset-backdrop', '.qm-dlg-backdrop', '.rl-modal-backdrop', '.qm-res-overlay'];
// Where each one's layout lives, and where it is made.
const OWNER = {
  '.sn-modal': ['css/overlay/21-snippets.css', 'overlay.html'],
  '.dv-modal': ['css/overlay/20-dictionary.css', 'overlay.html'],
  '.qd-modal': ['css/overlay/22-quickdot.css', 'overlay.html'],
  '.qd-preset': ['css/overlay/22-quickdot.css', 'overlay.html'],
  '.qm-dlg': ['css/overlay/29-dialogs.css', 'src/overlay/dialog.js'],
  '.rl-modal': ['css/overlay/30-rules.css', 'src/overlay/style.js'],
  '.qm-res': ['css/overlay/10-help.css', 'src/overlay/help-resources.js'],
  '.sn-modal-overlay': ['css/overlay/21-snippets.css', 'overlay.html'],
  '.dv-modal-overlay': ['css/overlay/20-dictionary.css', 'overlay.html'],
  '.qd-modal-backdrop': ['css/overlay/22-quickdot.css', 'overlay.html'],
  '.qd-preset-backdrop': ['css/overlay/22-quickdot.css', 'overlay.html'],
  '.qm-dlg-backdrop': ['css/overlay/29-dialogs.css', 'src/overlay/dialog.js'],
  '.rl-modal-backdrop': ['css/overlay/30-rules.css', 'src/overlay/style.js'],
  '.qm-res-overlay': ['css/overlay/10-help.css', 'src/overlay/help-resources.js'],
};
/** The declarations of `sel`'s own top-level rule in `file` ('' when absent). */
function ownRule(file, sel) {
  const css = noComments(read(file));
  const re = new RegExp(`(^|\\n)\\s*${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  return m ? m[2] : '';
}
const list = `:is(${PANELS.join(',')})`;

describe("panels inside the window wear the window's own glass and tint", () => {
  it('the tint is the window\'s: --bg-base, and over Liquid Glass the same reading plate (the slider moves both)', () => {
    const base = GLASS.slice(GLASS.indexOf(`${list}{`));
    expect(base.slice(0, base.indexOf('}'))).toMatch(/background:var\(--glass-window-ground\);/);
    expect(GLASS).toContain(':root{--glass-window-ground:var(--bg-base);}');
    expect(GLASS).toContain('html.qm-liquid-glass{--glass-window-ground:linear-gradient(var(--qm-plate),var(--qm-plate)),var(--bg-base);}');
    // …the very ground the window paints (02-layout.css), from one plate.
    const layout = noComments(read('css/overlay/02-layout.css'));
    expect(layout).toMatch(/html\.qm-liquid-glass \.app\{\s*background:linear-gradient\(var\(--qm-plate\),var\(--qm-plate\)\),var\(--bg-base\);/);
    expect(layout).toMatch(/html\.qm-liquid-glass\{\s*--qm-plate:/);
  });

  it('no frost: nothing filters what is behind a panel', () => {
    expect(GLASS.slice(GLASS.indexOf('--glass-panel-edge'))).not.toMatch(/backdrop-filter|filter:/);
    expect(read('overlay.html')).not.toContain('qm-glass-ground');
  });

  it('the dim around a panel is its own outset shadow, so it never lies under the panel; the scrim only catches the click', () => {
    expect(GLASS).toMatch(/--glass-panel-shadow:0 0 0 200vmax var\(--glass-scrim\),/);
    const base = GLASS.slice(GLASS.indexOf(`${list}{`));
    expect(base.slice(0, base.indexOf('}'))).toContain('box-shadow:var(--glass-panel-shadow);');
    expect(GLASS).toContain(`:is(${SCRIMS.join(',')}){\n  background:transparent;\n}`);
  });

  it('nothing on a panel moves (the hole is cut where it is laid out); its content fades in', () => {
    expect(GLASS).toContain(`${list} > *{animation:glassContentIn 0.2s ease both;}`);
    expect(GLASS).toContain('@keyframes glassContentIn{from{opacity:0;}}');
    expect(GLASS).not.toMatch(/@keyframes glass\w+\{[^}]*transform/);
    expect(read('css/overlay/29-dialogs.css')).not.toMatch(/qmDlgIn|\.qm-dlg\{[^}]*animation/);
  });

  it.each(PANELS)('%s leaves the material to the shared rule (no second definition to drift)', (sel) => {
    const [cssFile, maker] = OWNER[sel];
    const own = ownRule(cssFile, sel);
    expect(own, `${sel} in ${cssFile}`).not.toBe('');
    expect(own).not.toMatch(/(^|;|\s)(background|backdrop-filter|-webkit-backdrop-filter|box-shadow|border|animation|transform)\s*:/);
    expect(read(maker)).toContain(sel.slice(1));
  });

  it.each(SCRIMS)('%s leaves its ground to the shared rule, and fades nothing it holds', (sel) => {
    const [cssFile, maker] = OWNER[sel];
    const own = ownRule(cssFile, sel);
    expect(own, `${sel} in ${cssFile}`).not.toBe('');
    expect(own).not.toMatch(/(^|;|\s)(background|backdrop-filter|-webkit-backdrop-filter|animation|opacity)\s*:/);
    expect(read(maker)).toContain(sel.slice(1));
  });

  it('the app behind a panel is dimmed, not blurred; it only stops taking clicks', () => {
    for (const [file, cls] of [['css/overlay/22-quickdot.css', 'qd-blurred'], ['css/overlay/29-dialogs.css', 'qm-dlg-blurred']]) {
      const css = noComments(read(file));
      const rule = css.slice(css.indexOf(`.main.${cls}`), css.indexOf('}', css.indexOf(`.main.${cls}`)));
      expect(rule).toContain('pointer-events');
      expect(rule).not.toMatch(/filter\s*:/);
    }
  });

  it('the menus that live INSIDE the app keep their own ground (the cut would take them with it)', () => {
    expect(GLASS).not.toMatch(/ctx-picker-popover|mtg-fix-menu/);
    expect(ownRule('css/overlay/18-meetings.css', '.mtg-fix-menu')).toMatch(/background: rgba\(28,28,32,0\.98\)/);
  });
});

describe('the toasts wear the window\'s glass too', () => {
  const TOAST = noComments(read('css/overlay/12-toast.css'));
  const rule = TOAST.slice(TOAST.indexOf('.error-toast,.success-toast{'), TOAST.indexOf('}', TOAST.indexOf('.error-toast,.success-toast{')));
  it('the window\'s ground and edge, no solid fill', () => {
    expect(rule).toContain('background:var(--glass-window-ground);');
    expect(rule).toContain('border:1px solid var(--glass-panel-edge);');
    expect(rule).not.toMatch(/#1a1a20/);
  });
  it('appears in place (a sliding toast would drag the app\'s text across it): content fades, the pane goes after it', () => {
    expect(rule).toContain('bottom:14px;');
    expect(rule).not.toMatch(/bottom:-|transition:bottom/);
    expect(rule).toContain('visibility:hidden;transition:visibility 0s linear 0.18s;');
    expect(TOAST).toContain('.error-toast.show,.success-toast.show{visibility:visible;transition-delay:0s;}');
    expect(TOAST).toContain('.error-toast > *,.success-toast > *{opacity:0;transition:opacity 0.18s ease;}');
  });
  it('every toast goes through the one helper, so it has content to fade', () => {
    expect(read('src/overlay/microphone.js')).not.toMatch(/okToast/);
    expect(read('src/overlay/microphone.js')).toContain("showOk('Microphone updated');");
  });
});

describe('the memory detail is a pane of the window', () => {
  const ATLAS = noComments(read('css/overlay/28-atlas.css'));
  const rule = ATLAS.slice(ATLAS.indexOf('.atlas-detail {'), ATLAS.indexOf('}', ATLAS.indexOf('.atlas-detail {')));
  it('paints nothing (the window\'s tint is already under it, the list is cut away), with the glass edge', () => {
    expect(rule).toContain('background: transparent;');
    expect(rule).toContain('border: 1px solid var(--glass-panel-edge);');
    expect(rule).not.toMatch(/backdrop-filter|#181a20/);
  });
  it('does not slide: its content fades in', () => {
    expect(rule).not.toMatch(/animation/);
    expect(ATLAS).toContain('.atlas-detail > * { animation: glassContentIn 0.2s ease both; }');
    expect(ATLAS).not.toContain('atlas-slide-r');
  });
});

describe('the strip\'s dialogs are panes of the strip', () => {
  const DLG = noComments(read('css/strip/11-dialogs.css'));
  const rule = DLG.slice(DLG.indexOf('.qm-dlg{'), DLG.indexOf('}', DLG.indexOf('.qm-dlg{')));
  it('the strip\'s reading plate over its own surface; its solid ground without glass', () => {
    expect(rule).toContain('background:var(--qm-read-plate, transparent);');
    expect(DLG).toContain('body:not(.qm-glass) .qm-dlg{background:var(--bg-solid);}');
  });
  it('no scrim fill (it would darken the window past the strip\'s rounded glass); the content dims, not blurs', () => {
    const scrim = DLG.slice(DLG.indexOf('.qm-dlg-backdrop{'), DLG.indexOf('}', DLG.indexOf('.qm-dlg-backdrop{')));
    expect(scrim).not.toMatch(/background|animation/);
    expect(DLG).toContain('.strip.qm-dlg-blurred{filter:brightness(0.55);pointer-events:none;}');
    expect(DLG).not.toMatch(/blur\(/);
  });
  it('nothing on it moves: the content fades in', () => {
    expect(rule).not.toMatch(/animation|transform/);
    expect(DLG).toContain('.qm-dlg > *{animation:qmDlgContentIn 0.2s ease both;}');
    expect(DLG).not.toMatch(/qmDlgIn\b/);
  });
  it('the strip\'s content is the layer under its surface (the cut reveals the surface\'s own shade)', () => {
    const html = read('mini-strip.html');
    expect(html).toMatch(/<div class="pill surface[^"]*" id="pill">/);
    expect(html).toContain('<div class="strip layer" id="strip">');
  });
});

// ── The cut: glass-holes.js ─────────────────────────────────────────────────
describe('the window is cut away under each open panel (src/shared/glass-holes.js)', async () => {
  const H = await import('../../shared/glass-holes.js');

  it('the panels it cuts for are the panels the material dresses', () => {
    expect(H.PANEL_SEL.split(',').map((s) => s.trim())).toEqual(PANELS);
    expect(H.SCRIM_SEL.split(',').map((s) => s.trim())).toEqual(SCRIMS);
  });

  it('a rounded hole, inset 1px under the panel\'s edge so no hairline of bare glass shows', () => {
    const hole = H.holeFor({ left: 100, top: 50, width: 400, height: 200 }, { left: 0, top: 0 }, 22);
    expect(hole).toEqual({ x: 101, y: 51, w: 398, h: 198, r: 21 });
    expect(H.roundedRectPath({ x: 0, y: 0, w: 10, h: 10, r: 0 })).toBe('M0 0H10V10H0Z');
    expect(H.roundedRectPath({ x: 0, y: 0, w: 100, h: 50, r: 10 }))
      .toBe('M10 0H90A10 10 0 0 1 100 10V40A10 10 0 0 1 90 50H10A10 10 0 0 1 0 40V10A10 10 0 0 1 10 0Z');
    expect(H.holeFor({ left: 0, top: 0, width: 1, height: 1 }, { left: 0, top: 0 }, 0)).toBeNull();
  });

  it('keeps the box, cuts the holes (even-odd); a hole inside a hole is dropped, or it would be filled back in', () => {
    const outer = { x: 10, y: 10, w: 300, h: 300, r: 20 };
    const inner = { x: 60, y: 60, w: 100, h: 100, r: 20 };
    expect(H.outermost([outer, inner])).toEqual([outer]);
    expect(H.outermost([inner, outer])).toEqual([outer]);
    expect(H.outermost([outer, { ...outer }])).toEqual([outer]);       // the same place twice
    expect(H.clipWithHoles({ x: 0, y: 0, w: 800, h: 600 }, [])).toBe('');
    expect(H.clipWithHoles({ x: 0, y: 0, w: 800, h: 600 }, [inner]))
      .toBe(`path(evenodd, "M0 0H800V600H0Z${H.roundedRectPath(inner)}")`);
  });

  // jsdom lays nothing out, so the boxes are stated.
  function stage() {
    document.body.innerHTML = `<div class="app"></div>
      <div class="dv-modal-overlay" style="display:none"><div class="dv-modal" id="a"></div></div>
      <div class="qm-dlg-backdrop" style="display:none; z-index: 10000"><div class="qm-dlg" id="b"></div></div>`;
    const box = (el, r) => {
      el.getBoundingClientRect = () => ({ left: r[0], top: r[1], width: r[2], height: r[3] });
      el.getClientRects = () => {
        for (let n = el; n; n = n.parentElement) if (n.style && n.style.display === 'none') return [];
        return [1];
      };
    };
    box(document.querySelector('.app'), [0, 0, 1000, 700]);
    box(document.getElementById('a'), [300, 200, 400, 300]);
    box(document.getElementById('b'), [350, 250, 300, 200]);
    const RO = class { observe() {} unobserve() {} disconnect() {} };
    const win = { innerWidth: 1000, innerHeight: 700, getComputedStyle: (el) => ({
      visibility: 'visible', borderTopLeftRadius: el.classList.contains('dv-modal') || el.classList.contains('qm-dlg') ? '22px' : '0px',
      zIndex: el.classList.contains('qm-dlg-backdrop') ? '10000' : '9999' }) };
    return { RO, win };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('opens and closes with its panel, before the frame is drawn', async () => {
    const { RO, win } = stage();
    globalThis.ResizeObserver = RO;
    try {
      const app = document.querySelector('.app');
      const ctl = H.startGlassHoles({ doc: document, win });
      expect(app.style.clipPath).toBe('');
      document.querySelector('.dv-modal-overlay').style.display = 'flex';
      await tick();
      const hole = H.roundedRectPath(H.holeFor({ left: 300, top: 200, width: 400, height: 300 }, { left: 0, top: 0 }, 22));
      expect(app.style.clipPath).toContain(hole);
      expect(app.style.clipPath.startsWith('path(evenodd, "M0 0H1000V700H0Z')).toBe(true);
      document.querySelector('.dv-modal-overlay').style.display = 'none';
      await tick();
      expect(app.style.clipPath).toBe('');
      ctl.stop();
    } finally { delete globalThis.ResizeObserver; }
  });

  it('a confirm over a panel cuts the panel below it too, and the window once', async () => {
    const { RO, win } = stage();
    globalThis.ResizeObserver = RO;
    try {
      const app = document.querySelector('.app');
      const ctl = H.startGlassHoles({ doc: document, win });
      document.querySelector('.dv-modal-overlay').style.display = 'flex';
      document.querySelector('.qm-dlg-backdrop').style.display = 'flex';
      await tick();
      const a = document.getElementById('a');
      const b = document.getElementById('b');
      // The window: one hole, the confirm's lies inside the panel's.
      expect((app.style.clipPath.match(/Z/g) || []).length).toBe(2);
      // The panel below: cut where the confirm is, in its own coordinates.
      expect(a.style.clipPath).toContain(H.roundedRectPath(H.holeFor({ left: 350, top: 250, width: 300, height: 200 }, { left: 300, top: 200 }, 22)));
      expect(b.style.clipPath).toBe('');
      // The confirm goes: the panel below is whole again.
      document.querySelector('.qm-dlg-backdrop').remove();
      await tick();
      expect(a.style.clipPath).toBe('');
      ctl.stop();
      expect(app.style.clipPath).toBe('');
    } finally { delete globalThis.ResizeObserver; }
  });

  it('a hole wholly outside the host is left out (the even-odd rule would ADD it)', () => {
    const keep = { x: 0, y: 0, w: 400, h: 300 };
    expect(H.clipWithHoles(keep, [{ x: 500, y: 10, w: 50, h: 50, r: 4 }])).toBe('');
  });

  it('runs from startup: the window (dialogs and toasts share .app), the memory detail, the strip', () => {
    const main = read('src/overlay/main.js');
    expect(main).toContain("startGlassHoles({ hosts: '.app', panels: `${PANEL_SEL}, ${TOAST_SEL}`, scrims: SCRIM_SEL });");
    expect(main).toContain("startGlassHoles({ hosts: '#atlasIndex, #atlasCanvasWrap', panels: '.atlas-read, .atlas-detail', scrims: '' });");
    expect(read('src/strip/main.js')).toContain("startGlassHoles({ hosts: '#strip', panels: '.qm-dlg', scrims: '.qm-dlg-backdrop' });");
    expect(H.TOAST_SEL).toBe('.error-toast, .success-toast');
  });

  it('cuts each host it is given, and leaves a host that is not shown alone', async () => {
    document.body.innerHTML = `<div id="list"></div><div id="map" style="display:none"></div><div class="side" id="p"></div>`;
    const set = (el, r) => {
      el.getBoundingClientRect = () => ({ left: r[0], top: r[1], width: r[2], height: r[3] });
      el.getClientRects = () => (el.style.display === 'none' ? [] : [1]);
    };
    set(document.getElementById('list'), [0, 0, 800, 600]);
    set(document.getElementById('map'), [0, 0, 800, 600]);
    set(document.getElementById('p'), [440, 20, 340, 560]);
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    try {
      const win = { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ visibility: 'visible', borderTopLeftRadius: '16px', zIndex: 'auto' }) };
      const ctl = H.startGlassHoles({ doc: document, win, hosts: '#list, #map', panels: '.side', scrims: '' });
      expect(document.getElementById('list').style.clipPath).toContain(H.roundedRectPath(H.holeFor({ left: 440, top: 20, width: 340, height: 560 }, { left: 0, top: 0 }, 16)));
      expect(document.getElementById('map').style.clipPath).toBe('');
      ctl.stop();
      expect(document.getElementById('list').style.clipPath).toBe('');
    } finally { delete globalThis.ResizeObserver; }
  });
});

// ── Windows of their own: the real material ────────────────────────────────
const LG_PATH = path.join(D, 'lib/liquidGlass.js');
const fresh = () => { delete require.cache[LG_PATH]; return require(LG_PATH); };
afterEach(() => { delete require.cache[LG_PATH]; vi.restoreAllMocks(); });
const fakeWin = (over = {}) => ({
  isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8), invalidateShadow() {},
  setVibrancy: vi.fn(), ...over,
});

describe('popup windows follow the main window onto Liquid Glass', () => {
  it('only on a Mac whose main window is on the glass', () => {
    const lg = fresh();
    lg._setAddonForTest({ addView: () => 3 });
    expect(lg.popupsUseGlass({ platform: 'win32', mainOnGlass: true })).toBe(false);
    expect(lg.popupsUseGlass({ platform: 'darwin', mainOnGlass: false })).toBe(false);
    expect(lg.popupsUseGlass({ platform: 'darwin', mainOnGlass: true })).toBe(true);
    lg._setAddonForTest(null);   // the native module did not load
    expect(lg.popupsUseGlass({ platform: 'darwin', mainOnGlass: true })).toBe(false);
  });

  it('created WITHOUT vibrancy for the glass (with both, the vibrancy wins); the vibrancy otherwise', () => {
    const lg = fresh();
    lg._setAddonForTest({ addView: () => 3 });
    expect(lg.popupMaterialOptions({ platform: 'darwin', mainOnGlass: true })).toEqual({});
    expect(lg.popupMaterialOptions({ platform: 'darwin', mainOnGlass: false })).toEqual({ vibrancy: 'hud', visualEffectState: 'active' });
    expect(lg.popupMaterialOptions({ platform: 'win32', mainOnGlass: true })).toEqual({});
  });

  it('the glass is cut to the popup\'s own corner, and the window is marked for the tint loop', () => {
    const lg = fresh();
    const calls = [];
    lg._setAddonForTest({ addView: (_h, o) => { calls.push(o); return 5; } });
    const win = fakeWin();
    expect(lg.applyToPopup(win, { radius: 14, platform: 'darwin', mainOnGlass: true })).toBe(true);
    expect(calls).toEqual([{ cornerRadius: 14 }]);
    expect(win._qmLiquidGlass).toBe(true);
    expect(win.setVibrancy).not.toHaveBeenCalled();
  });

  it('FAILED TO ATTACH: back to the vibrancy, never an invisible transparent window', () => {
    const lg = fresh();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    lg._setAddonForTest({ addView: () => -1 });
    const win = fakeWin();
    expect(lg.applyToPopup(win, { radius: 16, platform: 'darwin', mainOnGlass: true })).toBe(false);
    expect(win.setVibrancy).toHaveBeenCalledWith('hud');
    expect(win._qmLiquidGlass).toBeUndefined();
    // Not on the glass at all: nothing is touched.
    const other = fakeWin();
    expect(lg.applyToPopup(other, { platform: 'darwin', mainOnGlass: false })).toBe(false);
    expect(other.setVibrancy).not.toHaveBeenCalled();
  });

  it('the page takes the main window\'s ground (shade + reading plate) from live variables, cut to the corner', () => {
    const lg = fresh();
    expect(lg.popupCss('#notifRoot.notif-pop', { radius: 16 })).toBe(
      '#notifRoot.notif-pop { background: linear-gradient(var(--qm-read-plate, transparent), var(--qm-read-plate, transparent)), var(--qm-glass-shade, transparent) !important; border-radius: 16px !important; }');
    const gs = require(path.join(D, 'lib/glassShade.js'));
    for (const t of [0, 0.5, 0.6, 1]) {
      expect(lg.popupVars(t)).toEqual({
        '--qm-glass-shade': gs.css(t, { liquid: true }) || 'transparent',
        '--qm-read-plate': gs.readPlateCss(t, { liquid: true }),
      });
    }
  });
});

describe('the popup windows are wired for it', () => {
  const POP = read('ipc/popoverWindow.js');
  const PICK = read('ipc/contextPicker.js');
  const WM = read('lib/windowManager.js');

  it('the bell and the Transforms menu (ipc/popoverWindow.js)', () => {
    expect(POP).toContain('...liquidGlass.popupMaterialOptions(),');
    expect(POP).not.toContain("vibrancy: 'hud'");
    expect(POP).toContain('const onGlass = liquidGlass.applyToPopup(win, { radius: cfg.glassRadius });');
    // The ground is in before the first frame: insertCSS is awaited before showInactive.
    const load = POP.slice(POP.indexOf("win.webContents.once('did-finish-load'"));
    expect(load.indexOf('await win.webContents.insertCSS(liquidGlass.popupCss(cfg.glassRoot')).toBeLessThan(load.indexOf('win.showInactive()'));
    expect(load).toContain('vars: liquidGlass.popupVars(backdrop.getGlassTint().a)');
  });

  it.each([
    ['ipc/notifWindow.js', 'notif-window.html', '#notifRoot.notif-pop', 16],
    ['ipc/transformsWindow.js', 'transforms-window.html', '#xformRoot', 14],
    ['ipc/accountWindow.js', 'account-window.html', '#acctRoot.acct-pop', 16],
  ])('%s cuts the glass to its page\'s corner', (ctl, page, root, radius) => {
    const src = read(ctl);
    expect(src).toContain(`glassRoot: '${root}'`);
    expect(src).toContain(`glassRadius: ${radius},`);
    // The same corner the page's own root draws (on Windows, where it paints).
    const html = read(page);
    const rule = html.slice(html.indexOf(`${root} {`), html.indexOf('}', html.indexOf(`${root} {`)));
    expect(rule).toContain(`border-radius: ${radius}px`);
  });

  it('the context picker (its own window, reused across opens)', () => {
    // Its options live in lib/contextPickerWindow.js (the Windows probe opens
    // the same window); main hands them the material.
    expect(read('lib/contextPickerWindow.js')).toContain("{ type: 'panel', ...(material || {}) }");
    expect(PICK).toContain("require('../lib/contextPickerWindow').options({ material: liquidGlass.popupMaterialOptions() })");
    expect(PICK).toContain('const onGlass = liquidGlass.applyToPopup(win, { radius: PICKER_GLASS_RADIUS });');
    expect(PICK).toContain('const PICKER_GLASS_RADIUS = 16;');
    expect(PICK).toContain("liquidGlass.popupCss('#ctxRoot.ctx-popover', { radius: PICKER_GLASS_RADIUS })");
    expect(read('context-picker.html')).toMatch(/#ctxRoot\.ctx-popover \{[\s\S]*?border-radius: 16px;/);
  });

  it('the Glass tint slider keeps a glass popup\'s ground live, in CSS', () => {
    expect(WM).toContain('if (w && !w.isDestroyed() && w._qmLiquidGlass) { push(w, { vars: liquidGlass.popupVars(a) }); continue; }');
  });
});
