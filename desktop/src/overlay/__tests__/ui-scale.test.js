import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// ── Interface size on large displays ─────────────────────────────────────────
//
// The overlay is laid out entirely in CSS pixels, so on a 34" ultrawide or a
// 42" 4K running at 1x it renders at laptop size and is genuinely hard to read
// ("on ultrawide screen and large 32 or 42 inch monitors, its really hard to
// see"). The fix is a zoom factor, and the interesting part is deciding it.
//
// `lib/uiScale.js` is pure — no electron import, no state — precisely so the
// thresholds can be exercised against real display geometries rather than
// eyeballed on one monitor (CLAUDE.md: extract the pure core and unit-test it).
// The wiring that cannot run here gets source-shape assertions at the bottom.

const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const uiScale = require_(path.join(DESKTOP, 'lib', 'uiScale.js'));

const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => s.replace(/\s+/g, '');

/** An Electron-shaped Display. `size` is ALWAYS in DIP — the OS scale factor
 *  is already divided out, which is the whole basis of the heuristic. */
const display = (width, height, scaleFactor = 1) => ({ size: { width, height }, scaleFactor });

describe('uiScale — which displays need a bigger interface', () => {
  it('leaves ordinary displays completely alone', () => {
    // The bar for changing anything is high: a wrong zoom on a laptop is a
    // worse bug than the one being fixed, because it hits everybody.
    expect(uiScale.zoomForDisplay(display(1512, 982, 2))).toBe(1);   // MacBook 14"
    expect(uiScale.zoomForDisplay(display(1728, 1117, 2))).toBe(1);  // MacBook 16"
    expect(uiScale.zoomForDisplay(display(1920, 1080))).toBe(1);     // 1080p 24"
    expect(uiScale.zoomForDisplay(display(2560, 1440))).toBe(1);     // 1440p 27"
  });

  it('scales up the displays the complaint is about', () => {
    expect(uiScale.zoomForDisplay(display(3440, 1440))).toBeGreaterThan(1);   // 34" ultrawide
    expect(uiScale.zoomForDisplay(display(3840, 2160))).toBeGreaterThan(1);   // 4K at 1x, 32-42"
    expect(uiScale.zoomForDisplay(display(5120, 1440))).toBeGreaterThan(1);   // 49" super-ultrawide
    // …and more for the bigger one, not a single flat bump.
    expect(uiScale.zoomForDisplay(display(3840, 2160)))
      .toBeGreaterThan(uiScale.zoomForDisplay(display(3440, 1440)));
  });

  it('leaves a display the OS has ALREADY scaled up alone', () => {
    // THE CASE THAT MAKES DIP THE RIGHT SIGNAL, and raw pixels the wrong one.
    // A 32" 4K at Windows 150% and a 5K 27" at 2x both have huge pixel counts
    // and both are perfectly readable, because the OS already did the work.
    // Their DIP extent is small, so they must come out untouched — zooming
    // them again would be a regression on the machines that were fine.
    expect(uiScale.zoomForDisplay(display(2560, 1440, 1.5))).toBe(1);  // 4K 32" @150%
    expect(uiScale.zoomForDisplay(display(2560, 1440, 2))).toBe(1);    // 5K 27" @2x
    expect(uiScale.zoomForDisplay(display(1920, 1080, 2))).toBe(1);    // 4K @200%
  });

  it('never returns something unusable for garbage input', () => {
    expect(uiScale.zoomForDisplay(null)).toBe(1);
    expect(uiScale.zoomForDisplay({})).toBe(1);
    expect(uiScale.zoomForDisplay({ size: {} })).toBe(1);
    expect(uiScale.zoomForDisplay({ size: { width: 0, height: 0 } })).toBe(1);
    expect(uiScale.zoomForDisplay({ size: { width: NaN, height: 100 } })).toBe(1);
  });
});

describe('uiScale — the stored preference', () => {
  const big = display(3840, 2160);

  it('auto (and every flavour of unset) defers to the display', () => {
    const auto = uiScale.zoomForDisplay(big);
    expect(uiScale.resolveZoom('auto', big)).toBe(auto);
    expect(uiScale.resolveZoom(undefined, big)).toBe(auto);
    expect(uiScale.resolveZoom(null, big)).toBe(auto);
    expect(uiScale.resolveZoom('', big)).toBe(auto);
  });

  it('an explicit choice wins over the heuristic, in both directions', () => {
    // A heuristic with no override is a bug the user cannot work around.
    expect(uiScale.resolveZoom(1, big)).toBe(1);          // "no, keep it small"
    expect(uiScale.resolveZoom(1.45, display(1920, 1080))).toBe(1.45);  // "bigger on my laptop"
    expect(uiScale.resolveZoom('1.2', big)).toBe(1.2);    // select values arrive as strings
  });

  it('clamps a stored value that would make the app unusable', () => {
    expect(uiScale.resolveZoom(9, big)).toBe(uiScale.UI_SCALE_MAX);
    expect(uiScale.resolveZoom(0.1, big)).toBe(uiScale.UI_SCALE_MIN);
  });

  it('falls back to auto for a value it cannot read, never to some arbitrary size', () => {
    const auto = uiScale.zoomForDisplay(big);
    expect(uiScale.resolveZoom('enormous', big)).toBe(auto);
    expect(uiScale.resolveZoom(-2, big)).toBe(auto);
    expect(uiScale.resolveZoom({}, big)).toBe(auto);
  });
});

describe('uiScale — wiring that cannot run in this process', () => {
  const wm = squeeze(read('lib', 'windowManager.js'));

  it('re-applies on the three events that change the answer', () => {
    // All three are load-bearing and each was a separate bug waiting:
    //  - navigation, because Chromium RESETS zoom on every page load;
    //  - moving, because dragging to the 42" is exactly when it changes;
    //  - display-metrics-changed, for a resolution or scaling change in place.
    const fn = squeeze(read('lib', 'windowManager.js').slice(
      read('lib', 'windowManager.js').indexOf('function _wireUiScale'),
      read('lib', 'windowManager.js').indexOf('function setUiScaleMode'),
    ));
    expect(fn).toContain("win.webContents.on('did-finish-load',apply)");
    expect(fn).toContain("win.on('moved'");
    expect(fn).toContain("screen.on('display-metrics-changed',onMetrics)");
    // Debounced: `moved` fires continuously through a drag and only the
    // landing spot matters.
    expect(fn).toContain('clearTimeout(moveTimer);moveTimer=setTimeout(apply,250)');
    // And the display listener is global — leaking one per window would pile
    // up across the app's lifetime.
    expect(fn).toContain("removeListener('display-metrics-changed',onMetrics)");
  });

  it('asks which display the window is actually on, not the primary one', () => {
    // getDisplayMatching(bounds), not getPrimaryDisplay() — the whole feature
    // is about the laptop-plus-big-monitor case.
    const fn = squeeze(read('lib', 'windowManager.js').slice(
      read('lib', 'windowManager.js').indexOf('function applyUiScale'),
      read('lib', 'windowManager.js').indexOf('function _wireUiScale'),
    ));
    expect(fn).toContain('screen.getDisplayMatching(b)');
    expect(fn).not.toContain('getPrimaryDisplay');
    // Setting the same factor again is a needless relayout on every move.
    expect(fn).toContain('win.webContents.getZoomFactor()!==zoom');
  });

  it('is reachable from settings end to end', () => {
    expect(wm).toContain('setUiScaleMode,');
    expect(squeeze(read('ipc', 'settings.js'))).toContain('windowManager.setUiScaleMode(store,mode)');
    expect(squeeze(read('preload.js'))).toContain('setUiScale:(mode)=>ipcRenderer.invoke("ui:set-scale",{mode})');
    expect(squeeze(read('preload.js'))).toContain('getUiScale:()=>ipcRenderer.invoke("ui:get-scale")');
    expect(read('overlay.html')).toContain('id="qmUiScale"');
    expect(squeeze(read('src', 'overlay', 'settings.js'))).toContain('window.electronAPI.setUiScale(sel.value)');
  });
});
