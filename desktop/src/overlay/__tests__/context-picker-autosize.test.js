import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');

// ── THE PICKER WINDOW HAS TO MEASURE ITS LIST, NOT ITSELF ────────────────────
//
// The context picker in the MAIN APP is not the `.ctx-picker-popover` in the
// overlay's DOM — that mount is `display:none` and nothing renders it.
// `src/overlay/context-picker.js` calls `openContextPicker()`, and
// `ipc/contextPicker.js` opens a separate BrowserWindow on context-picker.html.
// Worth stating: a fix aimed at the popover cannot reach this, and one was.
//
// That window is created at 300x380 and asks to be resized to fit. It asked
// with `root.scrollHeight` — and `#ctxRoot` is `height: 100vh; overflow: hidden`
// with `.ctx-list` scrolling INSIDE it, so the list's overflow never reaches
// the root and that number is the window's own current height. Measured in
// Chromium at 300x380 with eight apps:
//
//   root.scrollHeight   293   ==  window height 293   ← measuring itself
//   list.clientHeight   151       list.scrollHeight 344
//   old request         293   ("stay exactly as you are")
//   new request         486   (chrome 142 + list 344)
//
// So the window could never grow past the size it was created at, the app list
// was clipped mid-row under its own fade mask, and Clear All sat jammed against
// it. Reported as "the context menu looks off".
describe('the context picker sizes to its content', () => {
  const SRC = read('context-picker.js');
  const fn = SRC.slice(SRC.indexOf('function autosize()'), SRC.indexOf('// ── Data load'));

  it('measures the list’s real content height', () => {
    expect(fn).toMatch(/elList\.scrollHeight/);
    // The chrome is derived — whatever the root is NOT giving to the list —
    // rather than a hardcoded sum of the tabs, clear row and footer, which
    // would drift the moment any of them changes.
    expect(fn).toMatch(/root\.scrollHeight - elList\.clientHeight/);
  });

  it('no longer asks the window how tall the window is', () => {
    const ask = fn.slice(fn.indexOf('const h ='));
    expect(ask, 'the reported value comes from `want`, not from the root')
      .toMatch(/Math\.max\(160, Math\.ceil\(want\)\)/);
    expect(ask).not.toMatch(/root\.scrollHeight/);
  });

  it('no longer sets the design ceiling here — main owns that now', () => {
    // The old clamp was a flat 520 decided in the renderer, which knows the
    // content and nothing about the window it sits over. It reached 521 with
    // eight apps, against a 470px strip. The ceiling is the OWNER's height now
    // (ipc/contextPicker._capHeight); this side only guards a runaway measure.
    expect(fn).toMatch(/Math\.min\(2000,/);
    expect(fn).not.toMatch(/Math\.min\(520,/);
  });

  it('falls back to the root when there is no list yet', () => {
    // autosize() runs on the first paint too, before the list exists.
    expect(fn).toMatch(/let want = root\.scrollHeight/);
    expect(fn).toMatch(/if \(elList\)/);
  });

  // The layout facts the measurement depends on. If either changes, the
  // arithmetic above is measuring something else.
  it('the layout it assumes is the layout that ships', () => {
    const html = read('context-picker.html');
    expect(html, 'the root fills the window and clips').toMatch(/height:\s*100vh/);
    expect(html).toMatch(/#ctxRoot[^}]*overflow:\s*hidden|overflow:\s*hidden[^}]*}/);
    expect(html, 'and the list flexes inside it').toMatch(/#ctxRoot \.ctx-list \{ height: auto; flex: 1 1 auto; min-height: 0; \}/);
    expect(read('css', 'strip', '07-app-context.css'), 'the list is the scroller')
      .toMatch(/\.ctx-list \{[^}]*overflow-y:\s*auto/);
  });
});

// ── CSS PIXELS ARE NOT DIPs WHEN THE PAGE IS ZOOMED ──────────────────────────
//
// The picker is placed from `anchorRel`, the "+" button's
// `getBoundingClientRect()` — CSS pixels inside the owner's renderer. The owner
// is the overlay, and windowManager zooms it (`applyUiScale` →
// `setZoomFactor`, resolved from the display's DIP extent). `getContentBounds()`
// is in DIPs. At zoom z one CSS pixel is z DIPs, so adding them raw is correct
// only at z === 1.
//
// The strip runs at 1, which is why this survived: the picker was built for the
// strip and only later opened from the overlay. Against the field log's own
// numbers (rel 472,650):
//
//   z = 1.00   error   0px
//   z = 1.25   error 163px too high, 118px too far left
//   z = 1.50   error 325px too high, 236px too far left
//
// The offset grows with how far down the page the button sits, which is why a
// composer pinned to the bottom of a tall window was the worst case.
describe('the picker anchor converts CSS pixels to DIPs', () => {
  const SRC = read('ipc', 'contextPicker.js');
  const fn = SRC.slice(SRC.indexOf('function _recomputeAnchor()'), SRC.indexOf('function _detachStripFollow'));

  it('reads the owner’s zoom factor', () => {
    expect(fn).toMatch(/sw\.webContents\.getZoomFactor\(\)/);
    // A missing or absurd value must not multiply the anchor into nothing.
    expect(fn).toMatch(/Number\.isFinite\(v\) && v > 0/);
    expect(fn).toMatch(/let z = 1/);
  });

  it('scales every component of the rect, not just the origin', () => {
    for (const k of ['x', 'y', 'width', 'height']) {
      expect(fn, `${k} must be converted too`).toMatch(new RegExp(`_anchorRel\\.${k}\\s*\\*\\s*z`));
    }
  });

  it('adds the scaled value to the content bounds', () => {
    expect(fn.replace(/\s+/g, '')).toContain('x:sb.x+_anchorRel.x*z');
    expect(fn.replace(/\s+/g, '')).toContain('y:sb.y+_anchorRel.y*z');
    expect(fn, 'no raw addition left').not.toMatch(/sb\.x \+ _anchorRel\.x,/);
  });

  it('reports the conversion once per zoom change, not per move event', () => {
    expect(fn).toMatch(/_lastLoggedZoom/);
    expect(fn).toMatch(/zoom=\$\{z\}/);
  });
});
