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

/**
 * THE JITTER WAS NEVER setBounds.
 *
 * The strip's type and spacing are FLUID: rules across css/strip/* read
 * `clamp(a, calc(b + var(--qm-vwb) * k), c)`, and --qm-vwb defaults to 100vw —
 * the window. So every frame of a live rescale re-resolved all of them,
 * re-shaped every control and re-line-broke the whole conversation, sixty
 * times a second on the main thread.
 *
 * That is the same "it shows the text and it expands it" symptom the
 * window-tween morph already hit, and `_pin()` is the fix that was written for
 * it — pin the layer's box in px, freeze the fluid basis, and let the growing
 * window REVEAL a laid-out panel instead of re-laying it out. The size slider
 * never got that treatment. Now it does: the gesture is bracketed, and the size
 * change rides a compositor transform between the brackets.
 */

describe('the fluid basis is what a rescale must not sweep', () => {
  it('is what the strip actually sizes itself from', () => {
    // If this stops being true the whole premise of the fix is gone.
    const tokens = read('css/strip/01-tokens.css');
    expect(tokens).toMatch(/--qm-vwb:\s*100vw/);
    const header = read('css/strip/03-header.css');
    expect(header).toMatch(/var\(--qm-vwb\)/);
  });

  it('is frozen for the length of a gesture, not left tracking the window', () => {
    const fn = IPC.slice(IPC.indexOf('onScaleGesture'));
    const begin = fn.slice(0, fn.indexOf("if (!b.classList.contains('qm-scaling')) return;"));
    expect(begin).toMatch(/setProperty\('--qm-vwb', w \+ 'px'\)/);
    // …and the box with it, or the layer still reflows against the viewport.
    expect(begin).toMatch(/setProperty\('width', w \+ 'px'\)/);
    expect(begin).toMatch(/setProperty\('height', h \+ 'px'\)/);
  });
});

describe('main brackets the gesture', () => {
  const fn = WM.slice(WM.indexOf('function setStripScale'), WM.indexOf('function resetPillWidth'));

  it('opens it exactly once, at the size the drag starts from', () => {
    expect(fn).toMatch(/_scaleBase = \{ w: b\.width, h: b\.height \}/);
    expect(fn).toMatch(/_sendScaleGesture\(win, \{ phase: 'begin', w: b\.width, h: b\.height \}\)/);
    // Inside the same once-per-gesture branch that relaxes the size clamp.
    const relaxAt = fn.indexOf('if (_scaleRelaxed !== win)');
    const beginAt = fn.indexOf("phase: 'begin'");
    expect(relaxAt).toBeGreaterThan(-1);
    expect(beginAt).toBeGreaterThan(relaxAt);
  });

  it('sends the transform after the window has moved, not before', () => {
    // The transform describes how the pinned panel fills the window it is IN.
    const bounds = fn.indexOf('win.setBounds({ x, y, width: w, height: h })');
    const live = fn.indexOf("phase: 'live'");
    expect(bounds).toBeGreaterThan(-1);
    expect(live).toBeGreaterThan(bounds);
  });

  it('derives the transform from the pinned base, both axes', () => {
    expect(fn).toMatch(/kx: w \/ _scaleBase\.w, ky: h \/ _scaleBase\.h/);
  });

  it('closes it when the drag ends, not a beat later', () => {
    // The idle timer used to be the ONLY signal, so the unpin — and the one
    // honest relayout it triggers — landed 260ms after the user had already
    // stopped moving. That reads as the panel spontaneously resizing itself.
    // `commit` comes from the slider's own `change` event.
    expect(fn).toMatch(/const wantsCommit = !!\(opts && opts\.commit\)/);
    expect(fn).toMatch(/if \(wantsCommit\) _scaleWantsCommit = true;/);
    // …and it settles only once the GLIDE has finished, not the instant the
    // pointer lifts: unpinning mid-motion would relayout into a moving box.
    const tick = WM.slice(WM.indexOf('function _scaleFollowTick'), WM.indexOf('function _startScaleFollow'));
    expect(tick).toMatch(/if \(!done\) return;/);
    expect(tick).toMatch(/_scaleWantsCommit = false;[\s\S]{0,200}_endScaleGesture\(\);/);
    expect(tick).toMatch(/clearTimeout\(_scaleIdleTimer\)/);
    // The timer survives as a backstop for a drag that never reports its end.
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
    // A stdout write from the main thread per frame, while the compositor is
    // trying to present.
    // The `moved` handler nearest this one, NOT the first in the file — there
    // is an earlier `win.on('moved'` for the ui-scale watcher.
    const at = WM.indexOf("win.on('resize'");
    expect(at).toBeGreaterThan(-1);
    const h = WM.slice(at, WM.indexOf("win.on('moved'", at));
    const guard = h.indexOf('_scaleRelaxed === win');
    const log = h.indexOf('[strip-resize]');
    expect(guard).toBeGreaterThan(-1);
    expect(log, 'the guard must come before the log').toBeGreaterThan(guard);
  });
});

/**
 * THE WINDOW FOLLOWS A VALUE THAT CHASES THE SLIDER.
 *
 * Making each update cheap and correct did not make the CHANGE smooth: the
 * window still jumped straight to whatever the slider last said, and sixty
 * small jumps a second is not gliding. The output could only ever be as even
 * as the input, and IPC ticks do not arrive on a metronome.
 *
 * An exponential ease fixes both halves at once — a jump becomes a glide, and
 * irregular input stops mattering, because the follower only ever moves a
 * fraction of a gap it re-reads each frame.
 */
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
    // An exponential approach never arrives; without a floor this would run
    // for the life of the app, resizing by fractions of a pixel.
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
    // …and takes one step immediately, so a single click on the track does not
    // wait a frame before anything happens.
    expect(fn).toMatch(/_scaleFollowTick\(\);/);
    expect(fn).not.toMatch(/win\.setBounds/);
  });

  it('seeds the glide from where the window actually is', () => {
    // Starting from the target would make the first gesture of a session jump
    // the whole distance in one frame — the thing being fixed.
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
    // The first step of a glide is often under a pixel. Skipping the bracket
    // there left the gesture running with the layout unpinned and the size
    // clamp still on.
    const fn = WM.slice(WM.indexOf('function _applyScaleRect'));
    const bracket = fn.indexOf('_scaleRelaxed !== win');
    const noop = fn.indexOf('Math.abs(w - b.width) < 1');
    expect(bracket).toBeGreaterThan(-1);
    expect(noop).toBeGreaterThan(bracket);
  });
});

describe('the range means something', () => {
  it('is no longer something the user has to interpret', () => {
    // "80% to 140%" read as arbitrary because as a label it was: a factor of a
    // hidden reference, over a range with no visible ends. The slider speaks in
    // position now — the factors are an implementation detail, free to be
    // whatever sizes actually work. See strip-scale-units.test.js.
    expect(read('overlay.html')).toMatch(/id="qmStripScale"[^>]*min="0"[^>]*max="100"/);
    expect(read('overlay.html')).not.toMatch(/id="qmStripScale"[^>]*max="140"/);
  });

  it('the value label cannot reflow the row it sits in', () => {
    // 26px fits "80%" but not "107%", so crossing 100 grew the label, the flex
    // row re-distributed, and the description beside it re-wrapped — the text
    // visibly jittering exactly when the number went three digits.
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
    // No width, no height, no --qm-vwb: touching any of those is a relayout,
    // which is the thing being avoided.
    const live = fn.slice(fn.indexOf("if (phase === 'live')"), fn.indexOf('b.classList.remove'));
    expect(live).toMatch(/--qm-scale-kx/);
    expect(live).toMatch(/--qm-scale-ky/);
    expect(live).not.toMatch(/setProperty\('width'/);
    expect(live).not.toMatch(/setProperty\('height'/);
    expect(live).not.toMatch(/--qm-vwb/);
  });

  it('never touches a pin the morph is holding', () => {
    // Both mechanisms write width/height/--qm-vwb on the same element.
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
    // Clobbering it throws the panel half a width sideways — the exact failure
    // the --qm-pin-tx/ty indirection was introduced to prevent.
    expect(rule).toMatch(/translate\(var\(--qm-pin-tx, -50%\), var\(--qm-pin-ty, 0px\)\)/);
    expect(rule).toMatch(/scale\(var\(--qm-scale-kx, 1\), var\(--qm-scale-ky, 1\)\)/);
  });

  it('grows away from the anchored edge, at every anchor', () => {
    expect(rule).toMatch(/transform-origin: var\(--qm-scale-ox, 50%\) var\(--qm-scale-oy, 100%\)/);
    // One origin per anchor class, set beside the pin translate it belongs to.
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
    // Promoting this child is what made Chromium drop the ancestor's rounded
    // overflow clip — the dark circle over the text, documented on the layer
    // rule itself. A scale transform composites fine without asking.
    expect(rule).not.toMatch(/will-change/);
    expect(rule).not.toMatch(/translateZ/);
  });
});
