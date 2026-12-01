import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CP = readFileSync(path.join(D, 'ipc/contextPicker.js'), 'utf8');

/**
 * OPENING THE PICKER LOOKED LIKE TWO WINDOWS OPENING.
 *
 * One click used to put four visible steps on screen:
 *   1. showInactive() on 'did-finish-load' — which fires when the document has
 *      LOADED, not when it has painted, so the first frame could be empty;
 *   2. ctx:init arrives afterwards and the renderer builds its shell — repaint;
 *   3. the renderer measures itself and sends ctx:set-height, and _place derives
 *      y from h (it is bottom-anchored), so the window MOVES AND RESIZES while
 *      already visible;
 *   4. acrylic 40ms later — the backdrop pops in.
 *
 * Two paints at two different geometries is not a slow animation, it is two
 * windows as far as the eye is concerned. The fix is ordering, not easing: seed
 * the content, let the renderer tell us how big it is, place it there, and only
 * then show it.
 */
describe('context picker reveal', () => {
  const load = CP.slice(CP.indexOf("win.webContents.once('did-finish-load'"));
  const loadBody = load.slice(0, load.indexOf('\n  });'));

  const seed = CP.slice(CP.indexOf('function _seed('), CP.indexOf('function _reveal('));

  it('seeds the content before anything is shown', () => {
    // The seeding lives in _seed now — shared with the reused-window path, which
    // never fires 'did-finish-load' again.
    expect(seed).toMatch(/send\('ctx:init'/);
    // The show must be in neither place.
    expect(seed).not.toMatch(/showInactive\(\)/);
    expect(loadBody).not.toMatch(/showInactive\(\)/);
  });

  it('shows only from one place, so the guard cannot be bypassed', () => {
    // Code only — the note above did-finish-load quotes the old call by name.
    const code = CP.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect((code.match(/showInactive\(\)/g) || []).length).toBe(1);
    const reveal = CP.slice(CP.indexOf('function _reveal('), CP.indexOf('function _open('));
    expect(reveal).toMatch(/showInactive\(\)/);
    // Idempotent: the height signal and the fallback both call it blind.
    expect(reveal).toMatch(/win\.isVisible\(\)\)\s*return/);
  });

  it('places at the measured height BEFORE revealing', () => {
    const h = CP.slice(CP.indexOf("ipcMain.on('ctx:set-height'"));
    const body = h.slice(0, h.indexOf('\n  });'));
    expect(body.indexOf('_place(')).toBeGreaterThan(-1);
    expect(body.indexOf('_reveal(')).toBeGreaterThan(body.indexOf('_place('));
  });

  it('still opens if the renderer never reports a height', () => {
    expect(seed).toMatch(/_revealTimer = setTimeout\(\(\) => _reveal\(win, 'timeout'\)/);
  });

  it('disarms that fallback on close', () => {
    // Otherwise a picker dismissed before it rendered gets shown 250ms after it
    // stopped existing.
    const close = CP.slice(CP.indexOf('function _close('), CP.indexOf('function _close(') + 900);
    expect(close).toMatch(/clearTimeout\(_revealTimer\)/);
  });
});

const REND = readFileSync(path.join(D, 'context-picker.js'), 'utf8');

/**
 * …AND THEN IT WAS STILL SLOW, BECAUSE THE WINDOW WAS BUILT FROM SCRATCH.
 *
 * Seeding before showing removed the empty first frame. It could not remove the
 * wait, because every "+" click constructed a BrowserWindow, ran loadFile, booted
 * a renderer and waited for a first paint before there was anything to seed. A
 * brand-new renderer has nothing to show until it has built everything.
 *
 * Reuse is cheap — hiding a window costs nothing — but it changes a standing
 * assumption: renderer module state used to die with the window, and now it does
 * not. `currentTab` is the sharp edge. buildShell() rebuilds the DOM with "All"
 * active while the variable still says 'browser', and the tab handler
 * early-returns on `if (currentTab === 'all') return` — so the picker would open
 * showing All, highlight All, and refuse to switch to it.
 */
describe('context picker window reuse', () => {
  it('keeps the window and hides it instead of destroying it', () => {
    const close = CP.slice(CP.indexOf('function _close('), CP.indexOf('function _capHeight'));
    expect(close).toMatch(/win\.hide\(\)/);
    expect(close).not.toMatch(/win\.close\(\)/);
    // The handle must survive the close, or the next open rebuilds anyway.
    expect(close).not.toMatch(/state\.contextPickerWindow = null/);
  });

  it('stops treating "a window exists" as "the picker is open"', () => {
    // The toggle asks _isOpen(); a retained hidden window would read as open and
    // the "+" would close something already closed.
    const fn = CP.slice(CP.indexOf('function _isOpen()'), CP.indexOf('function _isOpen()') + 220);
    expect(fn).toMatch(/_openState/);
  });

  it('seeds a reused window directly, since it will never load again', () => {
    expect(CP).toMatch(/if \(reusing\) _seed\(win, payload\)/);
    // …and a new one is seeded from the load event, through the same function
    // (after the Liquid Glass ground is in, so the first frame wears it).
    const dfl = CP.slice(CP.indexOf("once('did-finish-load'"));
    const handler = dfl.slice(0, dfl.indexOf("win.on('blur'"));
    expect(handler).toMatch(/_seed\(win, payload\)/);
    expect(handler.indexOf('insertCSS(liquidGlass.popupCss(')).toBeLessThan(handler.indexOf('_seed(win, payload)'));
  });

  it('opens at the height it last settled on', () => {
    expect(CP).toMatch(/_place\(win, _capHeight\(_lastHeight \|\| DEFAULT_H\)\)/);
    expect(CP).toMatch(/_lastHeight = _capHeight\(h\)/);
  });

  it('binds the native backdrop once per window, not once per open', () => {
    expect(CP).toMatch(/if \(!_acrylicApplied\)/);
    // …and a destroyed window must let the next one bind its own.
    const closed = CP.slice(CP.indexOf("win.on('closed'"));
    expect(closed.slice(0, 400)).toMatch(/_acrylicApplied = false/);
  });

  it('undoes the fade-out that the previous close left on the root', () => {
    // ctx-closing is opacity:0 + pointer-events:none. With a destroyed window
    // that was the end of it. With a reused one it is still there on reopen, so
    // the picker renders perfectly and shows nothing — the exact symptom this
    // reuse work first shipped with.
    const init = REND.slice(REND.indexOf('API.onInit('), REND.indexOf('API.onInit(') + 3000);
    expect(init).toMatch(/classList\.remove\('ctx-closing'\)/);
  });

  it('restarts the open animation, which will not replay on its own', () => {
    // ctxOpen is declared on .ctx-popover and has already run on this element.
    // Without the reflow the reused window appears with no animation while a
    // fresh one eases in.
    const init = REND.slice(REND.indexOf('API.onInit('), REND.indexOf('API.onInit(') + 3000);
    expect(init).toMatch(/animation = 'none'/);
    expect(init).toMatch(/void el\.offsetWidth/);
  });

  it('resets the renderer state that used to die with the window', () => {
    const init = REND.slice(REND.indexOf('API.onInit('), REND.indexOf('API.onInit(') + 2200);
    for (const v of ['currentTab', 'inMeetingView', 'meetingsCache']) {
      expect(init, `${v} would carry over into the next open`).toMatch(new RegExp(`${v} =`));
    }
  });
});
