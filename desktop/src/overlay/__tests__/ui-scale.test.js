import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';


const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const uiScale = require_(path.join(DESKTOP, 'lib', 'uiScale.js'));

const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => s.replace(/\s+/g, '');

const display = (width, height, scaleFactor = 1) => ({ size: { width, height }, scaleFactor });

describe('uiScale — which displays need a bigger interface', () => {
  it('leaves ordinary displays completely alone', () => {
    expect(uiScale.zoomForDisplay(display(1512, 982, 2))).toBe(1);
    expect(uiScale.zoomForDisplay(display(1728, 1117, 2))).toBe(1);
    expect(uiScale.zoomForDisplay(display(1920, 1080))).toBe(1);
    expect(uiScale.zoomForDisplay(display(2560, 1440))).toBe(1);
  });

  it('scales up the displays the complaint is about', () => {
    expect(uiScale.zoomForDisplay(display(3440, 1440))).toBeGreaterThan(1);
    expect(uiScale.zoomForDisplay(display(3840, 2160))).toBeGreaterThan(1);
    expect(uiScale.zoomForDisplay(display(5120, 1440))).toBeGreaterThan(1);
    expect(uiScale.zoomForDisplay(display(3840, 2160)))
      .toBeGreaterThan(uiScale.zoomForDisplay(display(3440, 1440)));
  });

  it('leaves a display the OS has ALREADY scaled up alone', () => {
    expect(uiScale.zoomForDisplay(display(2560, 1440, 1.5))).toBe(1);
    expect(uiScale.zoomForDisplay(display(2560, 1440, 2))).toBe(1);
    expect(uiScale.zoomForDisplay(display(1920, 1080, 2))).toBe(1);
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
    expect(uiScale.resolveZoom(1, big)).toBe(1);
    expect(uiScale.resolveZoom(1.45, display(1920, 1080))).toBe(1.45);
    expect(uiScale.resolveZoom('1.2', big)).toBe(1.2);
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
    const fn = squeeze(read('lib', 'windowManager.js').slice(
      read('lib', 'windowManager.js').indexOf('function _wireUiScale'),
      read('lib', 'windowManager.js').indexOf('function setUiScaleMode'),
    ));
    expect(fn).toContain("win.webContents.on('did-finish-load',apply)");
    expect(fn).toContain("win.on('moved'");
    expect(fn).toContain("screen.on('display-metrics-changed',onMetrics)");
    expect(fn).toContain('clearTimeout(moveTimer);moveTimer=setTimeout(apply,250)');
    expect(fn).toContain("removeListener('display-metrics-changed',onMetrics)");
  });

  it('asks which display the window is actually on, not the primary one', () => {
    const fn = squeeze(read('lib', 'windowManager.js').slice(
      read('lib', 'windowManager.js').indexOf('function applyUiScale'),
      read('lib', 'windowManager.js').indexOf('function _wireUiScale'),
    ));
    expect(fn).toContain('screen.getDisplayMatching(b)');
    expect(fn).not.toContain('getPrimaryDisplay');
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
