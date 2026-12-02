import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const WM = read('lib/windowManager.js');
const CSS = read('css/surface-morph.css');
const IPC = read('src/strip/ipc-handlers.js');
const PRELOAD = read('preload-strip.js');


describe('the fluid basis is what a rescale must not sweep', () => {
  it('is what the strip actually sizes itself from', () => {
    const tokens = read('css/strip/01-tokens.css');
    expect(tokens).toMatch(/--qm-vwb:\s*100vw/);
    const header = read('css/strip/03-header.css');
    expect(header).toMatch(/var\(--qm-vwb\)/);
  });

  it('is frozen for the length of a gesture, not left tracking the window', () => {
    const fn = IPC.slice(IPC.indexOf('onScaleGesture'));
    const begin = fn.slice(0, fn.indexOf("if (!b.classList.contains('qm-scaling')) return;"));
    expect(begin).toMatch(/setProperty\('--qm-vwb', w \+ 'px'\)/);
    expect(begin).toMatch(/setProperty\('width', w \+ 'px'\)/);
    expect(begin).toMatch(/setProperty\('height', h \+ 'px'\)/);
  });
});

describe('main brackets the gesture', () => {
  const fn = WM.slice(WM.indexOf('function setStripScale'), WM.indexOf('function resetPillWidth'));

  it('opens it exactly once, at the size the drag starts from', () => {
    expect(fn).toMatch(/_scaleBase = \{ w: b\.width, h: b\.height \}/);
    expect(fn).toMatch(/_sendScaleGesture\(win, \{ phase: 'begin', w: b\.width, h: b\.height \}\)/);
    const relaxAt = fn.indexOf('if (_scaleRelaxed !== win)');
    const beginAt = fn.indexOf("phase: 'begin'");
    expect(relaxAt).toBeGreaterThan(-1);
    expect(beginAt).toBeGreaterThan(relaxAt);
  });

  it('sends the transform after the window has moved, not before', () => {
    const bounds = fn.indexOf('win.setBounds({ x, y, width: w, height: h })');
    const live = fn.indexOf("phase: 'live'");
    expect(bounds).toBeGreaterThan(-1);
    expect(live).toBeGreaterThan(bounds);
  });

  it('derives the transform from the pinned base, both axes', () => {
    expect(fn).toMatch(/kx: w \/ _scaleBase\.w, ky: h \/ _scaleBase\.h/);
  });

  it('closes it when the drag ends, not a beat later', () => {
    expect(fn).toMatch(/const wantsCommit = !!\(opts && opts\.commit\)/);
    expect(fn).toMatch(/if \(wantsCommit\) _scaleWantsCommit = true;/);
    const tick = WM.slice(WM.indexOf('function _scaleFollowTick'), WM.indexOf('function _startScaleFollow'));
    expect(tick).toMatch(/if \(!done\) return;/);
    expect(tick).toMatch(/_scaleWantsCommit = false;[\s\S]{0,200}_endScaleGesture\(\);/);
    expect(tick).toMatch(/clearTimeout\(_scaleIdleTimer\)/);
    expect(fn).toMatch(/setTimeout\(_endScaleGesture, SCALE_GESTURE_IDLE_MS\)/);
  });

  it('carries commit end to end', () => {
    expect(read('ipc/settings.js')).toMatch(/windowManager\.setStripScale\(store, scale, \{ preview: !!preview, commit: !!commit \}\)/);
    expect(read('src/overlay/settings.js')).toMatch(/setStripScale\(scaleFromPercent\(slider\.value\), false, true\)/);
  });

  it('closes it when the gesture goes quiet', () => {
    const end = WM.slice(WM.indexOf('function _endScaleGesture'), WM.indexOf('function setStripScale'));
    expect(end).toMatch(/_sendScaleGesture\(relaxed, \{ phase: 'end' \}\)/);
    expect(end).toMatch(/_scaleBase = null/);
  });

  it('does not log sixty resize lines through the drag', () => {
    const at = WM.indexOf("win.on('resize'");
    expect(at).toBeGreaterThan(-1);
    const h = WM.slice(at, WM.indexOf("win.on('moved'", at));
    const guard = h.indexOf('_scaleRelaxed === win');
    const log = h.indexOf('[strip-resize]');
    expect(guard).toBeGreaterThan(-1);
    expect(log, 'the guard must come before the log').toBeGreaterThan(guard);
  });
});

describe('the size glides rather than jumping', () => {
  const tick = WM.slice(WM.indexOf('function _scaleFollowTick'), WM.indexOf('function _startScaleFollow'));

  it('moves a fraction of the remaining distance each frame', () => {
    expect(tick).toMatch(/const gap = _scaleTarget - _scaleCurrent;/);
    expect(tick).toMatch(/_scaleCurrent \+ gap \* SCALE_FOLLOW_EASE/);
    expect(WM).toMatch(/const SCALE_FOLLOW_EASE = 0?\.\d+;/);
  });

  it('runs at a frame, not at whatever rate the ticks arrive', () => {
    expect(WM).toMatch(/const SCALE_FOLLOW_MS = 16;/);
    expect(WM).toMatch(/setInterval\(_scaleFollowTick, SCALE_FOLLOW_MS\)/);
  });

  it('snaps and stops instead of easing forever', () => {
    expect(tick).toMatch(/Math\.abs\(gap\) <= SCALE_SETTLED/);
    expect(tick).toMatch(/_scaleCurrent = done \? _scaleTarget/);
    expect(tick).toMatch(/_stopScaleFollow\(\)/);
  });

  it('stops itself if the window goes away mid-glide', () => {
    expect(tick).toMatch(/if \(!win \|\| win\.isDestroyed\(\)[\s\S]{0,120}_stopScaleFollow\(\);/);
  });

  it('yields the box to a morph rather than fighting it', () => {
    expect(tick).toMatch(/if \(state\.stripMorphing\) return;/);
  });

  it('the slider only names a destination', () => {
    const fn = WM.slice(WM.indexOf('function setStripScale'), WM.indexOf('function _applyScaleRect'));
    expect(fn).toMatch(/_scaleTarget = s;/);
    expect(fn).toMatch(/_startScaleFollow\(\);/);
    expect(fn).toMatch(/_scaleFollowTick\(\);/);
    expect(fn).not.toMatch(/win\.setBounds/);
  });

  it('seeds the glide from where the window actually is', () => {
    const fn = WM.slice(WM.indexOf('function setStripScale'), WM.indexOf('function _applyScaleRect'));
    expect(fn).toMatch(/if \(_scaleCurrent == null\)/);
    expect(fn).toMatch(/store\.get\('stripScale', STRIP_SCALE_DEFAULT\)/);
  });

  it('clears the follower when the gesture ends', () => {
    const end = WM.slice(WM.indexOf('function _endScaleGesture'), WM.indexOf('function setStripScale'));
    expect(end).toMatch(/_scaleCurrent = null;/);
    expect(end).toMatch(/_scaleTarget = null;/);
    expect(end).toMatch(/_stopScaleFollow\(\);/);
  });

  it('brackets the gesture before the no-op check, not after', () => {
    const fn = WM.slice(WM.indexOf('function _applyScaleRect'));
    const bracket = fn.indexOf('_scaleRelaxed !== win');
    const noop = fn.indexOf('Math.abs(w - b.width) < 1');
    expect(bracket).toBeGreaterThan(-1);
    expect(noop).toBeGreaterThan(bracket);
  });
});

describe('the range means something', () => {
  it('is no longer something the user has to interpret', () => {
    expect(read('overlay.html')).toMatch(/id="qmStripScale"[^>]*min="0"[^>]*max="100"/);
    expect(read('overlay.html')).not.toMatch(/id="qmStripScale"[^>]*max="140"/);
  });

  it('the value label cannot reflow the row it sits in', () => {
    const css = read('css/overlay/07-settings.css');
    const rule = css.slice(css.indexOf('.qm-range-value'));
    expect(rule.slice(0, 500)).toMatch(/min-width: 42px/);
    expect(rule.slice(0, 500)).toMatch(/tabular-nums/);
  });
});

describe('the renderer carries it on a transform', () => {
  const fn = IPC.slice(IPC.indexOf('onScaleGesture'));

  it('has a channel to hear it on', () => {
    expect(PRELOAD).toMatch(/onScaleGesture: \(cb\) => ipcRenderer\.on\("strip-scale-gesture"/);
  });

  it('writes only the scale factors on a live tick', () => {
    const live = fn.slice(fn.indexOf("if (phase === 'live')"), fn.indexOf('b.classList.remove'));
    expect(live).toMatch(/--qm-scale-kx/);
    expect(live).toMatch(/--qm-scale-ky/);
    expect(live).not.toMatch(/setProperty\('width'/);
    expect(live).not.toMatch(/setProperty\('height'/);
    expect(live).not.toMatch(/--qm-vwb/);
  });

  it('never touches a pin the morph is holding', () => {
    expect(fn).toMatch(/if \(b\.classList\.contains\('qm-morphing'\)\) return;/);
    expect(fn).toMatch(/if \(!b\.classList\.contains\('qm-scaling'\)\) return;/);
  });

  it('gives every property back at the end', () => {
    const end = fn.slice(fn.indexOf("b.classList.remove('qm-scaling')"));
    for (const p of ['width', 'height', '--qm-vwb', '--qm-scale-kx', '--qm-scale-ky']) {
      expect(end, `${p} left pinned after the gesture`).toMatch(new RegExp(`removeProperty\\('${p}'\\)`));
    }
  });
});

describe('the transform composes rather than replaces', () => {
  const rule = CSS.slice(CSS.indexOf('body.qm-scaling .surface > .strip.layer'), CSS.indexOf('body.qm-scaling .surface {'));

  it('keeps the per-anchor pin translate', () => {
    expect(rule).toMatch(/translate\(var\(--qm-pin-tx, -50%\), var\(--qm-pin-ty, 0px\)\)/);
    expect(rule).toMatch(/scale\(var\(--qm-scale-kx, 1\), var\(--qm-scale-ky, 1\)\)/);
  });

  it('grows away from the anchored edge, at every anchor', () => {
    expect(rule).toMatch(/transform-origin: var\(--qm-scale-ox, 50%\) var\(--qm-scale-oy, 100%\)/);
    expect(CSS).toMatch(/body\.qm-anch-h-left[^\n]*--qm-scale-ox: 0%/);
    expect(CSS).toMatch(/body\.qm-anch-h-right[^\n]*--qm-scale-ox: 100%/);
    expect(CSS).toMatch(/body\.qm-anch-v-top[^\n]*--qm-scale-oy: 0%/);
    expect(CSS).toMatch(/body\.qm-anch-v-middle[^\n]*--qm-scale-oy: 50%/);
  });

  it('tracks the thumb 1:1 instead of easing behind it', () => {
    expect(rule).toMatch(/transition: none/);
    expect(CSS).toMatch(/body\.qm-scaling \.surface \{ transition: none; \}/);
  });

  it('does not ask to be promoted to its own compositing layer', () => {
    expect(rule).not.toMatch(/will-change/);
    expect(rule).not.toMatch(/translateZ/);
  });
});
