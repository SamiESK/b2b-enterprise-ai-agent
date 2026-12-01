import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// ── Surface geometry + backdrop choke point ───────────────────────────────────
//
// Two halves, on purpose:
//
//  1. REAL unit tests of `desktop/lib/surfaceGeometry.js`. That module is pure —
//     no electron import, no module state, no I/O — precisely so it can be
//     tested for real rather than by source-shape assertion (CLAUDE.md: extract
//     the pure core into a small module and unit-test it). Everything below in
//     part 1 exercises the actual functions.
//
//  2. SOURCE-SHAPE assertions for the parts that cannot be executed here: that
//     `native/qm-backdrop` is required from exactly one file, and that the
//     platform gate on `isNativeShape` is structural rather than incidental.
//     `lib/backdrop.js` IS loadable here (it degrades on non-win32), so its
//     off-platform verdict is checked by running it too.
//
// Location note: desktop/vite.config.js scopes vitest to
// `overlay/__tests__/**/*.test.js`, so this file lives there even though the
// code it covers is main-process.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// src/overlay/__tests__ → desktop/
const DESKTOP = path.resolve(__dirname, '..', '..', '..');

// createRequire, not a bare `import`: both modules are CommonJS (desktop has no
// "type": "module"), and this loads them exactly the way Electron's main process
// will — no interop layer standing between the test and the thing under test.
const require = createRequire(import.meta.url);
const geom = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));

// ════════════════════════════════════════════════════════════════════════════
// 1. surfaceGeometry — real unit tests
// ════════════════════════════════════════════════════════════════════════════

describe('surfaceGeometry.toWindowSpace', () => {
  it('subtracts the window origin at a plain non-zero origin', () => {
    const r = geom.toWindowSpace(
      { x: 240, y: 900, width: 132, height: 46 },
      { x: 200, y: 850, width: 300, height: 130 },
    );
    expect(r).toEqual({ x: 40, y: 50, w: 132, h: 46 });
  });

  it('is identity at the origin', () => {
    expect(geom.toWindowSpace({ x: 0, y: 0, w: 10, h: 20 }, { x: 0, y: 0, w: 100, h: 100 }))
      .toEqual({ x: 0, y: 0, w: 10, h: 20 });
  });

  // A monitor to the LEFT of (or above) the primary has a negative origin on
  // Windows, and both operands are then negative. This is the case that a naive
  // Math.abs or an unsigned assumption gets wrong.
  it('handles a display left of primary (negative origin) — both operands negative', () => {
    const r = geom.toWindowSpace(
      { x: -1800, y: -120, width: 150, height: 46 },   // rect on the left monitor
      { x: -1920, y: -200, width: 300, height: 130 },  // window on the same monitor
    );
    expect(r).toEqual({ x: 120, y: 80, w: 150, h: 46 });
  });

  it('handles a rect at exactly the window origin on a negative display', () => {
    expect(geom.toWindowSpace({ x: -1920, y: -1080, w: 46, h: 7 }, { x: -1920, y: -1080, w: 300, h: 130 }))
      .toEqual({ x: 0, y: 0, w: 46, h: 7 });
  });

  // A negative offset is not "a bit further left", it is an INVALID clip: the
  // native RectangleClip takes left/top/right/bottom, so a negative width flips
  // the rect inside out and the backdrop disappears — indistinguishable from the
  // addon failing to load.
  it('clamps a rect that starts above/left of the window to zero', () => {
    const r = geom.toWindowSpace({ x: 100, y: 100, w: 50, h: 50 }, { x: 300, y: 400, w: 800, h: 600 });
    expect(r.x).toBe(0);
    expect(r.y).toBe(0);
  });

  it('clamps a negative width/height to zero rather than inverting the rect', () => {
    const r = geom.toWindowSpace({ x: 10, y: 10, w: -40, h: -3 }, { x: 0, y: 0, w: 100, h: 100 });
    expect(r.w).toBe(0);
    expect(r.h).toBe(0);
  });

  it('never returns a negative component, for any of the four fields', () => {
    const cases = [
      [{ x: -5000, y: -5000, w: -1, h: -1 }, { x: 0, y: 0, w: 10, h: 10 }],
      [{ x: 0, y: 0, w: 0, h: 0 }, { x: 9999, y: 9999, w: 10, h: 10 }],
      [{}, {}],
    ];
    for (const [a, b] of cases) {
      const r = geom.toWindowSpace(a, b);
      for (const k of ['x', 'y', 'w', 'h']) expect(r[k]).toBeGreaterThanOrEqual(0);
    }
  });

  it('does NOT clamp to the window extent — an overhanging rect stays overhanging', () => {
    // Clamping here would hide a genuine placement bug; the native side clips.
    const r = geom.toWindowSpace({ x: 50, y: 50, w: 9999, h: 9999 }, { x: 0, y: 0, w: 100, h: 100 });
    expect(r.w).toBe(9999);
    expect(r.h).toBe(9999);
  });

  it('accepts Electron {width,height} and native {w,h} interchangeably', () => {
    const a = geom.toWindowSpace({ x: 10, y: 10, width: 30, height: 40 }, { x: 0, y: 0, width: 100, height: 100 });
    const b = geom.toWindowSpace({ x: 10, y: 10, w: 30, h: 40 }, { x: 0, y: 0, w: 100, h: 100 });
    expect(a).toEqual(b);
  });
});

describe('surfaceGeometry.shapeForRung — the size ladder', () => {
  // The pill window as windowManager computes it (_fullPillRect: PILL_W x PILL_H
  // bottom-centred on the display). Numbers chosen so the centring maths is
  // exact and a rounding change would show.
  const PILL = { x: 810, y: 950, width: 300, height: 130 };

  // Straight from css/surface-morph.css `.surface.is-*`.
  const LADDER = [
    ['bar', 52, 11],
    ['pill', 132, 46],
    ['dictation', 132, 46],
    ['command', 132, 46],
    ['processing', 132, 46],
    ['error', 132, 46],
  ];

  it('ONE size for the open pill, 132x46: hover, dictation, command, processing, error', () => {
    // "When it's just hovered it's a different size, and when we click dictation
    // or command mode it's a different size. Can we standardize it?" — then
    // "switch it to this: 132 x 46, the hover and active".
    const open = ['pill', 'dictation', 'command', 'processing', 'error'];
    for (const rung of open) expect(geom.RUNGS[rung], rung).toEqual({ w: 132, h: 46 });
    // The busy pill starts at the same size and grows only to fit its label.
    expect(geom.RUNGS.busy).toEqual({ w: 132, h: 46 });
    // …and the CSS ladder that paints the box says the same, rung for rung.
    const css = readFileSync(path.join(__dirname, '../../../css/surface-morph.css'), 'utf8');
    for (const rung of open) {
      expect(css, rung).toMatch(new RegExp(`\\.surface\\.is-${rung}\\s*\\{ width: 132px; height: 46px; border-radius: 999px; \\}`));
    }
    expect(css).toContain('.surface.is-busy { min-width: 132px; }');
  });

  it.each(LADDER)('%s is %ix%i, matching the CSS ladder', (rung, w, h) => {
    const r = geom.shapeForRung(rung, PILL);
    expect(r.w).toBe(w);
    expect(r.h).toBe(h);
  });

  it.each(LADDER)('%s is horizontally centred in the pill window', (rung, w) => {
    const r = geom.shapeForRung(rung, PILL);
    expect(r.x).toBe(Math.round(PILL.x + (PILL.width - w) / 2));
    // …and its own centre lands on the window's centre.
    expect(r.x + r.w / 2).toBeCloseTo(PILL.x + PILL.width / 2, 5);
  });

  // The 8px is `#collapsedView { padding-bottom: 8px }`. windowManager's
  // _barRect() subtracts it so the bar's rect is its TRUE on-screen rect, which
  // is what makes the hand-off to the resting pill window pixel-identical.
  it('sits exactly 8px above the pill window floor — the #collapsedView pad', () => {
    expect(geom.COLLAPSED_PAD).toBe(8);
    for (const [rung, , h] of LADDER) {
      const r = geom.shapeForRung(rung, PILL);
      expect(PILL.y + PILL.height - (r.y + r.h)).toBe(8);
      expect(r.y).toBe(PILL.y + PILL.height - 8 - h);
    }
  });

  it('reproduces windowManager._barRect() exactly (52x11, pad 8, bottom-centred)', () => {
    const w = 52, h = 11, pad = 8;
    expect(geom.shapeForRung('bar', PILL)).toEqual({
      x: Math.round(PILL.x + (PILL.width - w) / 2),
      y: Math.round(PILL.y + PILL.height - pad - h),
      w, h,
    });
  });

  it('every rung shares one bottom edge — the invariant the morph is built on', () => {
    const bottoms = new Set(LADDER.map(([rung]) => {
      const r = geom.shapeForRung(rung, PILL);
      return r.y + r.h;
    }));
    expect(bottoms.size).toBe(1);
  });

  it('falls back to the bar for an unknown rung, and for panel', () => {
    const bar = geom.shapeForRung('bar', PILL);
    expect(geom.shapeForRung('panel', PILL)).toEqual(bar);   // panel's box is the window
    expect(geom.shapeForRung('nonsense', PILL)).toEqual(bar);
    expect(geom.shapeForRung(undefined, PILL)).toEqual(bar);
  });

  it('honours a measured width override — how the busy pill reports its phase label', () => {
    const r = geom.shapeForRung('busy', PILL, { w: 214 });
    expect(r.w).toBe(214);
    expect(r.h).toBe(46);
    expect(r.x).toBe(Math.round(PILL.x + (PILL.width - 214) / 2));   // still centred
    expect(r.y + r.h).toBe(PILL.y + PILL.height - 8);                // still on the floor
  });

  it('clamps a rung larger than its window (mirrors _surfaceRect min())', () => {
    const tiny = { x: 0, y: 0, width: 100, height: 20 };
    const r = geom.shapeForRung('command', tiny);      // wants 150x46
    expect(r.w).toBe(100);
    expect(r.h).toBe(20);
  });

  it('rounds to whole pixels — a half-pixel edge shimmers once it animates', () => {
    const odd = { x: 10, y: 10, width: 301, height: 131 };
    const r = geom.shapeForRung('pill', odd);
    for (const k of ['x', 'y', 'w', 'h']) expect(Number.isInteger(r[k])).toBe(true);
  });

  it('accepts a custom pad without disturbing the centring', () => {
    const r = geom.shapeForRung('pill', PILL, { pad: 0 });
    expect(r.y + r.h).toBe(PILL.y + PILL.height);
    expect(r.x).toBe(geom.shapeForRung('pill', PILL).x);
  });

  it('never returns a negative size for a degenerate window', () => {
    const r = geom.shapeForRung('pill', { x: 0, y: 0, width: 0, height: 0 });
    expect(r.w).toBe(0);
    expect(r.h).toBe(0);
  });
});

describe('surfaceGeometry.radiusFor — the stadium clamp', () => {
  it('clamps to min(w,h)/2, the same ceiling CSS and the native module use', () => {
    expect(geom.radiusFor('bar', 52, 11)).toBe(5.5);       // 999 → min(52,11)/2
    expect(geom.radiusFor('pill', 132, 46)).toBe(23);      // 999 → min(132,46)/2
    expect(geom.radiusFor('command', 150, 46)).toBe(23);
  });

  it('makes a collapsed rung a true stadium — radius is exactly half the short side', () => {
    for (const [rung, w, h] of [['bar', 52, 11], ['pill', 132, 46], ['dictation', 132, 46]]) {
      expect(geom.radiusFor(rung, w, h)).toBe(Math.min(w, h) / 2);
    }
  });

  it('leaves the panel radius alone when it is under the ceiling', () => {
    expect(geom.radiusFor('panel', 450, 600)).toBe(24);    // 24 < min/2 = 225
  });

  it('clamps the panel radius on a box too small to carry it', () => {
    expect(geom.radiusFor('panel', 52, 11)).toBe(5.5);     // the note in surface-morph.css
  });

  it('accepts an explicit numeric radius and clamps it identically', () => {
    expect(geom.radiusFor(200, 240, 240)).toBe(120);
    expect(geom.radiusFor(8, 240, 240)).toBe(8);
  });

  it('never returns a negative radius', () => {
    expect(geom.radiusFor('pill', 0, 0)).toBe(0);
    expect(geom.radiusFor(-50, 100, 100)).toBe(0);
    expect(geom.radiusFor('pill', -10, -10)).toBe(0);
  });

  it('is monotone in the short side', () => {
    let prev = -1;
    for (const h of [2, 8, 20, 46, 90, 400]) {
      const r = geom.radiusFor('pill', 500, h);
      expect(r).toBeGreaterThanOrEqual(prev);
      prev = r;
    }
  });
});

describe('surfaceGeometry.inflate — the glass leads the content', () => {
  it('grows on all four sides: origin back by px, size up by 2px', () => {
    expect(geom.inflate({ x: 10, y: 20, w: 100, h: 50 }, 1))
      .toEqual({ x: 9, y: 19, w: 102, h: 52 });
  });

  it('is a no-op at 0', () => {
    expect(geom.inflate({ x: 10, y: 20, w: 100, h: 50 }, 0))
      .toEqual({ x: 10, y: 20, w: 100, h: 50 });
  });

  it('keeps the centre fixed — inflating must not move the shape', () => {
    const r = { x: 10, y: 20, w: 100, h: 50 };
    const i = geom.inflate(r, 7);
    expect(i.x + i.w / 2).toBe(r.x + r.w / 2);
    expect(i.y + i.h / 2).toBe(r.y + r.h / 2);
  });

  it('is monotone: more inflation is never a smaller box, and strictly grows', () => {
    const base = { x: 0, y: 0, w: 100, h: 40 };
    let prevW = -1, prevH = -1, prevX = Infinity, prevY = Infinity;
    for (const px of [0, 0.5, 1, 2, 10, 100]) {
      const r = geom.inflate(base, px);
      expect(r.w).toBeGreaterThanOrEqual(prevW);
      expect(r.h).toBeGreaterThanOrEqual(prevH);
      expect(r.x).toBeLessThanOrEqual(prevX);
      expect(r.y).toBeLessThanOrEqual(prevY);
      prevW = r.w; prevH = r.h; prevX = r.x; prevY = r.y;
    }
    // Strict growth across the sequence as a whole.
    expect(geom.inflate(base, 100).w).toBeGreaterThan(geom.inflate(base, 0).w);
  });

  it('the inflated glass strictly CONTAINS the content box — the whole point', () => {
    // Content larger than glass paints strip text onto the bare desktop; glass
    // larger than content reads as an acrylic rim. Only one of those is a bug.
    const content = { x: 100, y: 200, w: 150, h: 46 };
    const glass = geom.inflate(content, 1);
    expect(glass.x).toBeLessThan(content.x);
    expect(glass.y).toBeLessThan(content.y);
    expect(glass.x + glass.w).toBeGreaterThan(content.x + content.w);
    expect(glass.y + glass.h).toBeGreaterThan(content.y + content.h);
  });

  it('composes with the ladder: the glass for a rung contains that rung', () => {
    const PILL = { x: 810, y: 950, width: 300, height: 130 };
    for (const rung of ['bar', 'pill', 'dictation', 'command', 'processing']) {
      const r = geom.shapeForRung(rung, PILL);
      const g = geom.inflate(r, 1);
      expect(g.x).toBeLessThanOrEqual(r.x);
      expect(g.y).toBeLessThanOrEqual(r.y);
      expect(g.x + g.w).toBeGreaterThanOrEqual(r.x + r.w);
      expect(g.y + g.h).toBeGreaterThanOrEqual(r.y + r.h);
    }
  });

  it('deflating past nothing yields an empty rect, never an inverted one', () => {
    const r = geom.inflate({ x: 0, y: 0, w: 4, h: 4 }, -10);
    expect(r.w).toBe(0);
    expect(r.h).toBe(0);
  });
});

// ── MERCURY ─────────────────────────────────────────────────────────────────
//
// The composition-path morph: THREE key frames over 520ms — pill, land on the
// panel at 0.80, hold to 1. ONE moving segment, deliberately: the easing applies
// PER SEGMENT (each key frame's inbound segment replays the whole curve), so a
// strong ease-out over TWO moving segments read as surge → stall → surge — the
// measured "double expansion". One segment = one continuous decelerating motion,
// with the radius riding the same segment (stadium → 24px). No neck, no flood:
// the box is never narrower than the pill or taller than the panel, so nothing
// behind the content ever moves the wrong way. Two animators walk this curve —
// the DWM compositor (the backdrop's clip) and Blink (a clip-path WAAPI
// animation) — so the numbers are resolved ONCE, here, and both are handed the
// same list. That makes this the highest-value block in the file: everything
// windowManager does with Mercury is a call into these four functions.
//
// The worked example throughout is a 1920x1080 display with a 1040-high work
// area, the strip opening from the COMMAND rung into a saved 450x600 strip.

const MERC = {
  // _surfaceRect() on the command rung, and _panelBoundsFromPill()'s answer.
  from: { x: 885, y: 986, width: 150, height: 46 },
  to: { x: 735, y: 432, width: 450, height: 600 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  fromRadius: 23,          // radiusFor('pill', 150, 46) — the stadium clamp
  toRadius: 24,            // PANEL_RADIUS
};
// These worked-example tests pin MERCURY specifically, so they ask for it by
// name — the shipped default is now `glide`, a different character.
const mercExpand = (over) => {
  const stage = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
  return geom.mercuryKeyframes(MERC.from, MERC.to, {
    stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
    mode: 'expand', fromRadius: MERC.fromRadius, toRadius: MERC.toRadius, character: 'mercury', ...over,
  });
};

describe('surfaceGeometry.morphStageRect — one window rect for the whole morph', () => {
  it('contains every key frame of the character', () => {
    const stage = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
    const k = mercExpand();
    for (const f of k.frames) {
      expect(f.x, `frame ${f.at} pokes out of the stage on the left`).toBeGreaterThanOrEqual(0);
      expect(f.x + f.w, `frame ${f.at} pokes out on the right`).toBeLessThanOrEqual(stage.width);
      expect(f.y + f.h, `frame ${f.at} pokes out of the bottom`).toBeLessThanOrEqual(stage.height + 0.001);
    }
  });

  it('is the worked example, exactly', () => {
    // Mercury reaches the panel exactly and HOLDS — no 4% flood — so the widest
    // and tallest key frame is the panel itself. The stage is the panel plus the
    // 1px glass lead on each free edge: 450+2 wide, 600+1 tall (no bottom lead).
    // `lift` is now an OBJECT — the SIGNED per-axis offset from the stage's
    // anchor point to the big end's anchor point — and zero/zero here because
    // both ends share the default bottom-centre anchor.
    expect(geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' }))
      .toEqual({ x: 734, y: 431, width: 452, height: 601, lift: { x: 0, y: 0 } });
  });

  it('is IDENTICAL for expand and collapse — which is why an interrupt needs no setBounds', () => {
    const a = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea);
    const b = geom.morphStageRect(MERC.to, MERC.from, MERC.workArea);
    expect(a).toEqual(b);
  });

  it('is the panel plus the glass lead — the bloom never exceeds the endpoints', () => {
    const s = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
    // The widest and tallest frame IS the panel (no flood past it), so the stage
    // is just the panel plus the 1px glass lead on each free edge — never much
    // bigger. A stage sized SMALLER than `to` would clip the reach frame.
    expect(s.width).toBeGreaterThanOrEqual(MERC.to.width);
    expect(s.height).toBeGreaterThanOrEqual(MERC.to.height);
    expect(s.width).toBeLessThanOrEqual(MERC.to.width + 4);
    expect(s.height).toBeLessThanOrEqual(MERC.to.height + 4);
  });

  it('shares the pill\'s bottom edge and the panel\'s centre — the layer\'s two anchors', () => {
    const s = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
    expect(s.y + s.height).toBe(MERC.from.y + MERC.from.height);          // bottom
    expect(s.x + s.width / 2).toBe(MERC.to.x + MERC.to.width / 2);        // centre
    expect(s.lift).toEqual({ x: 0, y: 0 });
  });

  it('reports a lift when the two ends do NOT share a bottom (a dragged strip)', () => {
    // The strip dragged to the top-left of the screen, collapsing back into the
    // pill. The two ends share NEITHER anchor coordinate, so the stage spans
    // both anchor points and reports the shortfall as `lift` — the SIGNED
    // per-axis offset from the STAGE's anchor point to the BIG end's anchor
    // point, which the renderer applies to the pinned layer as
    // translate(lift.x, lift.y). Numbers pinned by RUNNING the source:
    //   · stage bottom = the LOWER of the two ends' bottoms (the pill's, 1032);
    //   · lift.y = draggedBottom − stageBottom = 640 − 1032 = −392 (negative:
    //     the pinned strip rides UP off the stage's bottom-centre anchor);
    //   · lift.x = round(draggedCenterX − stageCenterX) = round(325 − 642.5)
    //     = −317 (negative: it also rides LEFT — the stage is no longer
    //     symmetric about the big end's centre, it is the tight anchor-point
    //     hull of both ends plus the glass lead).
    const dragged = { x: 100, y: 40, width: 450, height: 600 };
    const s = geom.morphStageRect(dragged, MERC.from, MERC.workArea);
    expect(s).toEqual({ x: 99, y: 39, width: 1087, height: 993, lift: { x: -317, y: -392 } });
    // Self-consistency of the pinned numbers, spelled out:
    expect(s.y + s.height).toBe(MERC.from.y + MERC.from.height);   // stage reaches down to the pill
    expect(s.lift.y).toBe((dragged.y + dragged.height) - (s.y + s.height));
    expect(s.lift.x).toBe(Math.round((dragged.x + dragged.width / 2) - (s.x + s.width / 2)));
    expect(s.lift.y).toBeLessThan(0);
    expect(s.lift.x).toBeLessThan(0);
  });

  it('never leaves the work area, and the key frames are resolved against the CLAMP', () => {
    // A max-height strip: 1.02 x 1020 = 1040.4, which exceeds both the 1040
    // work area and the 1032 actually available above the pill's bottom edge.
    const tall = { x: 735, y: 12, width: 635, height: 1020 };
    const s = geom.morphStageRect(MERC.from, tall, MERC.workArea);
    expect(s.x).toBeGreaterThanOrEqual(MERC.workArea.x);
    expect(s.y).toBeGreaterThanOrEqual(MERC.workArea.y);
    expect(s.x + s.width).toBeLessThanOrEqual(MERC.workArea.x + MERC.workArea.width);
    expect(s.y + s.height).toBeLessThanOrEqual(MERC.workArea.y + MERC.workArea.height);
  });

  it('survives a display with a negative origin (a monitor left of primary)', () => {
    const wa = { x: -1920, y: 0, width: 1920, height: 1040 };
    const from = { x: -1035, y: 986, width: 150, height: 46 };
    const to = { x: -1185, y: 432, width: 450, height: 600 };
    const s = geom.morphStageRect(from, to, wa);
    expect(s.x).toBeGreaterThanOrEqual(wa.x);
    expect(s.x + s.width).toBeLessThanOrEqual(wa.x + wa.width);
    expect(s.y + s.height).toBe(from.y + from.height);
  });
});

// ── THE SCREEN ANCHOR ────────────────────────────────────────────────────────
//
// One anchor value {h, v} → fractions (fx, fy), and every derived shape hangs
// off it: the bar's placement inside the pill window, the panel the strip
// blooms into, the morph stage, and every key frame. The default (centre,
// bottom) reproduces the historical bottom-centred numbers EXACTLY; the other
// seven positions are the same maths pointed elsewhere — which is what the
// parameterized invariant test below actually proves.
describe('the screen anchor — 8 positions, one maths', () => {
  it('anchorFrac: the default is bottom-centre, and anything malformed collapses to it', () => {
    expect(geom.anchorFrac()).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac(geom.DEFAULT_ANCHOR)).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac({ h: 'left', v: 'top' })).toEqual({ fx: 0, fy: 0 });
    expect(geom.anchorFrac({ h: 'right', v: 'middle' })).toEqual({ fx: 1, fy: 0.5 });
    // Malformed inputs — null, junk keys, junk values — all read as the default.
    expect(geom.anchorFrac(null)).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac('bottom-left')).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac({ h: 'weird', v: 42 })).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac({})).toEqual({ fx: 0.5, fy: 1 });
  });

  it('shapeForRung places the bar by the anchor: pad on anchored edges, centred axes centred', () => {
    const win = { x: 0, y: 0, width: 300, height: 130 };
    // Default (centre, bottom) — the historical numbers, digit for digit:
    // x = (300−52)/2 = 124, y = 130 − 8 − 11 = 111.
    expect(geom.shapeForRung('bar', win)).toEqual({ x: 124, y: 111, w: 52, h: 11 });
    // Top-left: the 8px pad hugs BOTH anchored edges.
    expect(geom.shapeForRung('bar', win, { anchor: { h: 'left', v: 'top' } }))
      .toEqual({ x: 8, y: 8, w: 52, h: 11 });
    // Bottom-right: 300 − 8 − 46 = 246, same y as the default.
    expect(geom.shapeForRung('bar', win, { anchor: { h: 'right', v: 'bottom' } }))
      .toEqual({ x: 240, y: 111, w: 52, h: 11 });
    // Centre+middle (not a legal SCREEN anchor, but shapeForRung is pure maths):
    // centred both ways — y = Math.round((130 − 7) / 2) = Math.round(61.5) = 62.
    expect(geom.shapeForRung('bar', win, { anchor: { h: 'center', v: 'middle' } }))
      .toEqual({ x: 124, y: 60, w: 52, h: 11 });
  });

  it('the side-centre anchors are VERTICAL; every other anchor is horizontal', () => {
    expect(geom.anchorOrientation({ h: 'left', v: 'middle' })).toBe('vertical');
    expect(geom.anchorOrientation({ h: 'right', v: 'middle' })).toBe('vertical');
    // Corners hug the top/bottom edge, where horizontal reads right.
    expect(geom.anchorOrientation({ h: 'left', v: 'top' })).toBe('horizontal');
    expect(geom.anchorOrientation({ h: 'right', v: 'bottom' })).toBe('horizontal');
    expect(geom.anchorOrientation({ h: 'center', v: 'top' })).toBe('horizontal');
    expect(geom.anchorOrientation(geom.DEFAULT_ANCHOR)).toBe('horizontal');
    expect(geom.anchorOrientation(undefined)).toBe('horizontal');
  });

  it('at a vertical anchor the geometry-only rungs stand on end; text rungs never rotate', () => {
    // The collapsed pill window is ONE SQUARE at every anchor (_pillWinSize →
    // PILL_W x PILL_W). The old 130x300 oriented footprint — a cross-process
    // seam that caused orientation jitter — no longer exists, and a 130-wide
    // fixture would clamp the horizontal hover pill to 130 and hide the fact
    // that it is 132 wide.
    const win = { x: 0, y: 370, width: 300, height: 300 };
    const A = { h: 'left', v: 'middle' };
    // bar 52x11 → 11x52, pad hugging the left edge, vertically centred.
    expect(geom.shapeForRung('bar', win, { anchor: A }))
      .toEqual({ x: 8, y: 494, w: 11, h: 52 });
    // The HOVERED PILL STAYS HORIZONTAL — 132x46 at every anchor. It is the one
    // collapsed rung with three controls to read and hit, and a column of them
    // is worse on both counts; so a side-docked surface rests as a 7x46 sliver
    // and OPENS sideways out of the edge. Same height as the bar, so it is a
    // pure width ease rather than an orientation cut.
    const p = geom.shapeForRung('pill', win, { anchor: A });
    expect([p.w, p.h]).toEqual([132, 46]);
    // VERTICAL_RUNGS is down to the RESTING BAR alone: a side dock is vertical
    // only while asleep. Every other rung — the hovered pill, dictation,
    // command, and the text rungs — is horizontal at every anchor.
    expect(geom.VERTICAL_RUNGS).toEqual(['bar']);
    const busy = geom.shapeForRung('busy', win, { anchor: A });
    expect(busy.h).toBe(46);                        // one text line, horizontal
    // Dictation/command stay HORIZONTAL here too — 132x46, exactly as at the
    // bottom anchor. The dock is vertical only while asleep; the moment it
    // listens it opens out of the edge as the normal capsule.
    const dict = geom.shapeForRung('dictation', win, { anchor: A });
    expect([dict.w, dict.h]).toEqual([132, 46]);
    expect(dict.x).toBe(8);                         // pad still hugs the anchored edge
    const cmd = geom.shapeForRung('command', win, { anchor: A });
    expect([cmd.w, cmd.h]).toEqual([132, 46]);
    // …and a measured override (a toast's own box) always lands as reported.
    const meas = geom.shapeForRung('notify', win, { w: 120, h: 60, anchor: A });
    expect([meas.w, meas.h]).toEqual([120, 60]);
  });

  // THE PARAMETERIZED INVARIANT — the valuable one. For each of the 8 screen
  // anchors, build the whole pipeline the way windowManager does (pill window →
  // bar → panel placed by the bar's anchor point → stage → key frames, both
  // directions) and assert the properties that make the morph read:
  //   · the stage's anchor point IS the shared anchor point (lift = 0/0);
  //   · every frame of both directions stays inside the stage;
  //   · the ANCHORED edge(s) hold still across the expand — a left anchor pins
  //     the left edge, a right anchor the right edge, centre pins the centre
  //     (0.75px tolerance absorbs the half-pixel rounding of odd sizes like the
  //     7px bar; the worst measured drift is 0.5px on the middle anchors);
  //   · the last expand frame lands exactly on the panel;
  //   · the stage stays sane (≤ 4× the panel — Mercury not declined).
  const SCREEN_ANCHORS = [];
  for (const h of ['left', 'center', 'right']) {
    for (const v of ['top', 'middle', 'bottom']) {
      if (h === 'center' && v === 'middle') continue;   // not a screen edge
      SCREEN_ANCHORS.push({ h, v });
    }
  }

  const WA = { x: 0, y: 0, width: 1920, height: 1040 };
  const PANEL_W = 430, PANEL_H = 470;
  const clampTo = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

  /** The whole anchored pipeline, exactly as windowManager wires it. Passing
   *  `anchor: undefined` runs every call with NO anchor at all — the
   *  no-regression control for the default. */
  const runPipeline = (anchor, fx, fy) => {
    // pillPositionFor: the pill window hugs the anchored work-area edge(s).
    const win = { x: Math.round(fx * (WA.width - 300)), y: Math.round(fy * (WA.height - 130)), width: 300, height: 130 };
    const bar = anchor ? geom.shapeForRung('bar', win, { anchor }) : geom.shapeForRung('bar', win);
    const barRect = { x: bar.x, y: bar.y, width: bar.w, height: bar.h };
    // _panelBoundsFromPill: the panel placed by the BAR's anchor point, clamped.
    const ax = bar.x + fx * bar.w, ay = bar.y + fy * bar.h;
    const panel = {
      x: Math.round(clampTo(ax - fx * PANEL_W, WA.x, WA.x + WA.width - PANEL_W)),
      y: Math.round(clampTo(ay - fy * PANEL_H, WA.y, WA.y + WA.height - PANEL_H)),
      width: PANEL_W, height: PANEL_H,
    };
    const stage = geom.morphStageRect(barRect, panel, WA, { character: 'mercury', ...(anchor ? { anchor } : {}) });
    const stg = { x: stage.x, y: stage.y, w: stage.width, h: stage.height };
    const expand = geom.mercuryKeyframes(barRect, panel, {
      stage: stg, mode: 'expand', fromRadius: 4, toRadius: 24, character: 'mercury', ...(anchor ? { anchor } : {}),
    });
    const collapse = geom.mercuryKeyframes(panel, barRect, {
      stage: stg, mode: 'collapse', fromRadius: 24, toRadius: 4, character: 'mercury', ...(anchor ? { anchor } : {}),
    });
    return { win, bar, barRect, panel, stage, expand, collapse };
  };

  for (const anchor of SCREEN_ANCHORS) {
    const name = `${anchor.h}-${anchor.v}`;
    it(`holds every invariant at anchor ${name}`, () => {
      const { fx, fy } = geom.anchorFrac(anchor);
      const { panel, stage, expand, collapse } = runPipeline(anchor, fx, fy);

      // The two ends share the anchor point by construction, so the stage's
      // anchor point is theirs and the pinned layer needs no ride at all.
      // Numeric compare, not toEqual: on the middle anchors Math.round of the
      // −0.25 half-pixel yields JS −0, which the renderer's translate() treats
      // identically to +0 but Object.is does not.
      expect(Object.keys(stage.lift).sort()).toEqual(['x', 'y']);
      expect(Math.abs(stage.lift.x), `${name}: lift.x`).toBe(0);
      expect(Math.abs(stage.lift.y), `${name}: lift.y`).toBe(0);

      // Every frame of BOTH directions inside the stage (stage-relative).
      for (const [dir, k] of [['expand', expand], ['collapse', collapse]]) {
        for (const f of k.frames) {
          expect(f.x, `${name} ${dir} frame ${f.at} pokes out left`).toBeGreaterThanOrEqual(-0.01);
          expect(f.y, `${name} ${dir} frame ${f.at} pokes out top`).toBeGreaterThanOrEqual(-0.01);
          expect(f.x + f.w, `${name} ${dir} frame ${f.at} pokes out right`).toBeLessThanOrEqual(stage.width + 0.01);
          expect(f.y + f.h, `${name} ${dir} frame ${f.at} pokes out bottom`).toBeLessThanOrEqual(stage.height + 0.01);
        }
      }

      // The ANCHORED edge(s) hold still across the expand: the box grows OUT of
      // the anchored edge, not through it.
      const edgeX = (f) => (fx === 0 ? f.x : fx === 1 ? f.x + f.w : f.x + f.w / 2);
      const edgeY = (f) => (fy === 0 ? f.y : fy === 1 ? f.y + f.h : f.y + f.h / 2);
      const xs = expand.frames.map(edgeX);
      const ys = expand.frames.map(edgeY);
      expect(Math.max(...xs) - Math.min(...xs), `${name}: anchored x-edge drifts`).toBeLessThanOrEqual(0.75);
      expect(Math.max(...ys) - Math.min(...ys), `${name}: anchored y-edge drifts`).toBeLessThanOrEqual(0.75);

      // The last expand frame lands EXACTLY on the panel, stage-relative.
      const last = expand.frames[expand.frames.length - 1];
      expect(Math.abs(last.x - (panel.x - stage.x)), `${name}: landing x`).toBeLessThanOrEqual(0.01);
      expect(Math.abs(last.y - (panel.y - stage.y)), `${name}: landing y`).toBeLessThanOrEqual(0.01);
      expect(Math.abs(last.w - panel.width), `${name}: landing w`).toBeLessThanOrEqual(0.01);
      expect(Math.abs(last.h - panel.height), `${name}: landing h`).toBeLessThanOrEqual(0.01);

      // Mercury not declined: the stage is the anchor-point hull plus the glass
      // lead, never some blown-up bounding box.
      expect(stage.width * stage.height, `${name}: stage area`)
        .toBeLessThanOrEqual(4 * panel.width * panel.height);
    });
  }

  it('the DEFAULT anchor run is IDENTICAL to running with no anchor at all — the no-regression guarantee', () => {
    const { fx, fy } = geom.anchorFrac(geom.DEFAULT_ANCHOR);
    const withAnchor = runPipeline(geom.DEFAULT_ANCHOR, fx, fy);
    const noAnchor = runPipeline(undefined, fx, fy);
    expect(withAnchor.bar).toEqual(noAnchor.bar);
    expect(withAnchor.panel).toEqual(noAnchor.panel);
    expect(withAnchor.stage).toEqual(noAnchor.stage);
    // Deep-equal FRAMES, both directions — the anchored maths at the default is
    // the old maths, digit for digit.
    expect(withAnchor.expand.frames).toEqual(noAnchor.expand.frames);
    expect(withAnchor.expand.glass).toEqual(noAnchor.expand.glass);
    expect(withAnchor.expand.css).toEqual(noAnchor.expand.css);
    expect(withAnchor.collapse.frames).toEqual(noAnchor.collapse.frames);
  });

  it('morphStageRect with no anchor equals morphStageRect with DEFAULT_ANCHOR — the worked example', () => {
    const bare = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
    const explicit = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, {
      character: 'mercury', anchor: geom.DEFAULT_ANCHOR,
    });
    expect(bare).toEqual(explicit);
    expect(bare).toEqual({ x: 734, y: 431, width: 452, height: 601, lift: { x: 0, y: 0 } });
  });
});

describe('surfaceGeometry.mercuryKeyframes — the character', () => {
  // NO THIN COLUMN, FROM ANY STARTING BOX. The old character passed through a
  // 0.44×2.40 neck that read on a real acrylic window as "a thin line shoots up,
  // then widens". The bloom removes it: from any start, every frame stays within
  // the endpoints on BOTH axes — never narrower than the start pill, never taller
  // than the panel — so the silhouette only ever grows toward the target.
  it('never becomes narrower than the start or taller than the panel', () => {
    const panel = { x: 735, y: 432, width: 450, height: 600 };
    const wa = { x: 0, y: 0, width: 1920, height: 1040 };
    const starts = [
      { x: 1014, y: 1069, width: 52,  height: 11 },   // the resting bar
      { x: 954,  y: 1034, width: 132, height: 46 },   // the hovered pill
      { x: 885,  y: 986,  width: 150, height: 46 },   // a command pill
      { x: 810,  y: 986,  width: 250, height: 46 },   // a wide busy pill
    ];
    for (const from of starts) {
      const stage = geom.morphStageRect(from, panel, wa, { character: 'mercury' });
      const k = geom.mercuryKeyframes(from, panel, {
        stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
        mode: 'expand', fromRadius: 23, toRadius: 24, character: 'mercury',
      });
      expect(k.frames[0].w).toBe(from.width);
      const lo = Math.min(from.width, panel.width);
      for (const f of k.frames) {
        expect(f.w, `frame ${f.at} narrower than both ends`).toBeGreaterThanOrEqual(lo - 0.01);
        expect(f.w, `frame ${f.at} wider than the panel`).toBeLessThanOrEqual(panel.width + 0.01);
        expect(f.h, `frame ${f.at} taller than the panel`).toBeLessThanOrEqual(panel.height + 0.01);
      }
    }
  });

  it('is three key frames, strictly ascending, ending at exactly 1', () => {
    // The compositor NEVER reports a bad offset: InsertKeyFrame is a sorted
    // insert, so a duplicate silently replaces and an out-of-order key silently
    // re-sorts. Both "succeed", and the morph quietly runs as something nobody
    // wrote. And a list that stops short of 1 never lands on the panel.
    // THREE frames, not four: a mid key frame restarts the per-segment easing
    // and reads as two motion bursts (the "double expansion").
    for (const list of [mercExpand().frames, mercExpand().glass, mercExpand().css]) {
      expect(list).toHaveLength(3);
      for (let i = 1; i < list.length; i++) {
        expect(list[i].at, `offset ${list[i].at} must exceed ${list[i - 1].at}`)
          .toBeGreaterThan(list[i - 1].at);
      }
      expect(list[0].at).toBe(0);
      expect(list[list.length - 1].at).toBe(1);
      for (const f of list) expect(Number.isFinite(f.radius)).toBe(true);
    }
  });

  it('is the worked example, frame for frame', () => {
    const box = (f) => [f.at, f.w, f.h, f.radius];
    expect(mercExpand().frames.map(box)).toEqual([
      [0.00, 150, 46, 23],            // the command pill, as it sits
      // ONE MOVING SEGMENT, pill straight to panel — no mid "bloom" key frame.
      // The easing applies per segment, so a mid frame restarted the curve and
      // read as surge → stall → surge (the "double expansion"). The radius rides
      // the same segment, stadium 23 → the panel's 24.
      [0.80, 450, 600, 24],           // LAND ON THE PANEL — exact panel, no overshoot
      [1.00, 450, 600, 24],           // …and HOLD, an identical panel frame
    ]);
    // …and the landing frame's stage-relative box, which is what actually gets
    // sent: the panel at the 1px glass lead inside the stage.
    expect(mercExpand().frames[1]).toMatchObject({ x: 1, y: 1, w: 450, h: 600 });
  });

  it('starts and ends exactly where the morph does', () => {
    const stage = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
    const k = mercExpand();
    const first = k.frames[0], last = k.frames[k.frames.length - 1];
    expect(first.x + stage.x).toBe(MERC.from.x);
    expect(first.y + stage.y).toBe(MERC.from.y);
    expect(last.x + stage.x).toBe(MERC.to.x);
    expect(last.y + stage.y).toBe(MERC.to.y);
    expect(last.radius).toBe(MERC.toRadius);
  });

  it('grows straight up out of a stationary bottom edge', () => {
    const k = mercExpand();
    const bottoms = k.frames.map((f) => Math.round(f.y + f.h));
    expect(new Set(bottoms).size, 'the bottom edge must not move').toBe(1);
  });

  it('a collapse is the SAME table with the timeline mirrored', () => {
    const stage = geom.morphStageRect(MERC.to, MERC.from, MERC.workArea, { character: 'mercury' });
    const c = geom.mercuryKeyframes(MERC.to, MERC.from, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode: 'collapse', fromRadius: MERC.toRadius, toRadius: MERC.fromRadius, character: 'mercury',
    });
    expect(c.frames.map((f) => f.at)).toEqual([0, 0.2, 1]);
    // The mirror of the single-segment expand: the HOLD now leads. The panel
    // sits at full size from 0 to 0.2 (content fades out over a static surface),
    // then ONE segment draws it in to the pill — no mid lozenge to stall at.
    const hold = c.frames[1];
    expect(hold.w).toBe(450);
    expect(hold.h).toBe(600);
    expect(c.frames[2]).toMatchObject({ at: 1, w: 150, h: 46 });
    // …and every box is inside the stage, which is the point of doing it here.
    for (const f of c.frames) expect(f.y).toBeGreaterThanOrEqual(0);
  });

  it('the collapse plays the AUTHORED curve, not the time-mirror', () => {
    const stage = geom.morphStageRect(MERC.to, MERC.from, MERC.workArea, { character: 'mercury' });
    const c = geom.mercuryKeyframes(MERC.to, MERC.from, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode: 'collapse', fromRadius: MERC.toRadius, toRadius: MERC.fromRadius, character: 'mercury',
    });
    // Mercury pins `collapseEasing`: after the timeline is mirrored, every
    // segment's easing is REPLACED with the authored ease-out. The exact
    // time-mirror of [0.3, 0.88, 0.28, 1] is [0.72, 0, 0.7, 0.12] — an extreme
    // ease-IN that crams ~94% of the motion into the segment's tail, on screen
    // "glass sits still, then lurches" (half of the measured double-collapse).
    // A close should FEEL like the open: prompt start, soft landing. Geometry
    // still mirrors (the hold now leads); only the velocity is re-authored.
    expect(c.frames[0].easing).toBeNull();
    for (const f of c.frames.slice(1)) {
      expect(f.easing).toEqual([0.3, 0.88, 0.28, 1]);
      expect(f.easing).not.toEqual([0.72, 0, 0.7, 0.12]);   // never the mirror
    }
    expect(geom.reverseEasing([0.3, 0.88, 0.28, 1])).toEqual([0.72, 0, 0.7, 0.12]);
    // reverseEasing itself is unchanged — it is still the correct time-mirror
    // for keywords and for in-range beziers…
    expect(geom.reverseEasing('ease-in')).toBe('ease-out');
    expect(geom.reverseEasing([0.42, 0, 0.58, 1])).toEqual([0.42, 0, 0.58, 1]);
    expect(geom.reverseEasing([0.2, 0.1, 0.7, 0.9])).toEqual([0.3, 0.1, 0.8, 0.9]);
    // …and a bezier only mirrors while the mirror stays on the value axis: an
    // overshooting curve's mirror has a NEGATIVE y (moves the shape the wrong
    // way), so the authored curve is kept instead.
    expect(geom.reverseEasing([0.34, 1.3, 0.5, 1])).toEqual([0.34, 1.3, 0.5, 1]);
  });

  it('the frame at 0 carries NO easing; every other frame carries one explicitly', () => {
    // There is no segment before 0. Every other frame is explicit so the curve
    // is never the compositor's (or Blink's) implementation default.
    const k = mercExpand();
    expect(k.frames[0].easing).toBeNull();
    expect(k.glass[0].easing).toBeUndefined();
    for (const f of k.frames.slice(1)) expect(f.easing).toBeTruthy();
    for (const f of k.glass.slice(1)) expect(f.easing).toBeTruthy();
  });

  it('shifts the CSS easing one key frame EARLIER than the composition one', () => {
    // qm-backdrop README gotcha 15: composition eases the segment ENDING at a
    // key frame, CSS the one STARTING at it. Getting this backwards is the one
    // mistake that silently desyncs the glass from the DOM — in exactly the
    // stretch where the box is narrowing under content not yet hidden.
    const k = mercExpand();
    expect(k.frames[1].easing).toEqual([0.3, 0.88, 0.28, 1]);   // the authored ease-out
    expect(k.css[0].easing).toBe(geom.MERCURY.cssEasing);       // …declared at 0% in CSS
    expect(k.css[1].easing).toBe(geom.MERCURY.cssEasing);
    expect(k.css[k.css.length - 1].easing).toBeUndefined();  // no segment after 1
  });

  it('the GLASS list is the CSS list inflated — never the other way round', () => {
    const k = mercExpand();
    expect(k.glass).toHaveLength(k.css.length);
    for (let i = 0; i < k.glass.length; i++) {
      const g = k.glass[i], c = k.css[i];
      expect(g.at).toBe(c.at);
      expect(g.w).toBe(c.w + 2 * geom.GLASS_LEAD);
      expect(g.h).toBe(c.h + 2 * geom.GLASS_LEAD);
      expect(g.x).toBe(c.x - geom.GLASS_LEAD);
      expect(g.y).toBe(c.y - geom.GLASS_LEAD);
      // …and the arcs stay concentric, so the rim is even all the way round.
      expect(g.radius).toBeGreaterThanOrEqual(c.radius);
    }
  });

  it('the radius rides the single segment — endpoint radii only, no mid stop', () => {
    // There is no mid key frame any more, so there is no percentage-style mid
    // radius: the corner eases stadium 23 → 24 across the ONE moving segment.
    // Both the landing frame and the hold carry the panel's OWN radius
    // (`radius: 'to'`) — the box has reached the panel exactly, so its corner
    // is the panel's 24.
    const k = mercExpand();
    expect(k.frames[1].radius).toBe(MERC.toRadius);
    expect(k.frames[k.frames.length - 1].radius).toBe(MERC.toRadius);
    expect(k.frames[0].radius).toBe(MERC.fromRadius);
  });

  it('skipApproach is a no-op — the single segment has no away-from-target frames to drop', () => {
    // The old character had a neck and a climb that took the box AWAY from the
    // target (narrower/taller than either end), so an interrupt dropped them.
    // The single pill→panel segment never leaves the endpoint envelope, so
    // there is nothing to skip: asking for it returns the identical table.
    const k = mercExpand({ skipApproach: true });
    expect(k.frames).toHaveLength(3);
    expect(k.frames.map((f) => f.at)).toEqual([0, 0.8, 1]);
    expect(k.frames).toEqual(mercExpand().frames);
    expect(k.frames[k.frames.length - 1].at).toBe(1);
    // …and no frame is narrower than the box the morph starts from.
    for (const f of k.frames) expect(f.w).toBeGreaterThanOrEqual(k.frames[0].w);
  });

  it('honours a shortened duration without touching the shape', () => {
    expect(mercExpand({ ms: geom.MERCURY.resumeMs }).ms).toBe(340);
    expect(mercExpand().ms).toBe(520);
    expect(mercExpand({ ms: 340 }).frames).toEqual(mercExpand().frames);
  });
});

describe('surfaceGeometry.contentRevealAt — never reveal into a box that cannot contain it', () => {
  it('is the point where BOTH axes have caught up with the panel', () => {
    const k = mercExpand();
    // Mercury reaches the panel exactly at the 0.80 key frame and HOLDS — the box
    // only CONTAINS the panel once BOTH axes have caught up, and with no overshoot
    // that first happens at the 0.80 reach-and-hold frame.
    expect(geom.contentRevealAt(k.frames, { w: 450, h: 600 })).toBeCloseTo(0.80, 2);
    // …and the fade's `reveal` sits AT that point: content is opacity-only, so
    // it must not appear before the box can sit behind it.
    expect(k.reveal).toBeCloseTo(0.80, 2);
  });

  it('is deep into the timeline — mid-segment the box cannot contain the panel', () => {
    const k = mercExpand();
    expect(k.reveal).toBeGreaterThan(0.45);
    // …and the fade holds the content at zero right up to it.
    expect(k.fade[0]).toMatchObject({ at: 0, opacity: 0 });
    expect(k.fade[1].opacity).toBe(0);
    expect(k.fade[1].at).toBe(k.reveal);
    expect(k.fade[2]).toMatchObject({ at: 1, opacity: 1 });
  });

  it('collapse is the mirror — content is gone BEFORE the neck', () => {
    const stage = geom.morphStageRect(MERC.to, MERC.from, MERC.workArea, { character: 'mercury' });
    const c = geom.mercuryKeyframes(MERC.to, MERC.from, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode: 'collapse', fromRadius: MERC.toRadius, toRadius: MERC.fromRadius, character: 'mercury',
    });
    expect(c.fade[0]).toMatchObject({ at: 0, opacity: 1 });
    expect(c.fade[1].opacity).toBe(0);
    // The expand reveals at 0.80; the collapse mirrors it to 1 − 0.80 = 0.20.
    expect(c.reveal).toBeCloseTo(0.20, 2);
    // The content must be gone before the box starts drawing in below panel size
    // (the first frame narrower than the panel).
    const drawInAt = c.frames.find((f) => f.w < 450).at;
    expect(c.reveal, 'the content must be gone before the box shrinks under it').toBeLessThanOrEqual(drawInAt);
  });

  it('is COMPUTED from the frames and the content box — never a constant', () => {
    // `reveal` is contentRevealAt of THIS morph's frames against the content box,
    // never a hardcoded number. Full-panel content is only contained once the box
    // lands on the panel at the 0.80 key frame; content HALF the panel's size is
    // contained partway along the single moving segment, far earlier. Two content
    // boxes, two reveals — the proof it is computed, not baked in.
    const full = mercExpand().reveal;
    const half = mercExpand({ content: { w: 225, h: 300 } }).reveal;
    expect(full).toBeCloseTo(0.80, 2);
    expect(half).toBeLessThan(full);
  });

  it('the fade offsets are always usable as WAAPI key frames', () => {
    for (const k of [mercExpand(), mercExpand({ skipApproach: true })]) {
      const at = k.fade.map((f) => f.at);
      expect(at[0]).toBe(0);
      expect(at[at.length - 1]).toBe(1);
      for (let i = 1; i < at.length; i++) expect(at[i]).toBeGreaterThan(at[i - 1]);
    }
  });
});

describe('surfaceGeometry.mercuryAt — reconstructing an interrupted morph', () => {
  const k = mercExpand();

  it('lands exactly on the endpoints', () => {
    expect(geom.mercuryAt(k.frames, 0)).toMatchObject({ w: 150, h: 46 });
    expect(geom.mercuryAt(k.frames, 1)).toMatchObject({ w: 450, h: 600 });
    // Out of range clamps rather than extrapolating into nonsense.
    expect(geom.mercuryAt(k.frames, -3)).toEqual(geom.mercuryAt(k.frames, 0));
    expect(geom.mercuryAt(k.frames, 9)).toEqual(geom.mercuryAt(k.frames, 1));
  });

  it('lands on every key frame it passes through', () => {
    for (const f of k.frames) {
      const at = geom.mercuryAt(k.frames, f.at);
      expect(at.w, `key frame ${f.at}`).toBeCloseTo(f.w, 1);
      expect(at.h, `key frame ${f.at}`).toBeCloseTo(f.h, 1);
    }
  });

  it('is mid-segment a quarter of the way through — between the endpoints', () => {
    const mid = geom.mercuryAt(k.frames, 0.26);
    // Inside the single moving segment: both axes have grown past the pill but
    // not reached the panel — a rounded in-between box, never narrower than the
    // start.
    expect(mid.w).toBeGreaterThan(MERC.from.width);
    expect(mid.w).toBeLessThan(MERC.to.width);
    expect(mid.h).toBeGreaterThan(MERC.from.height);
    expect(mid.h).toBeLessThan(MERC.to.height);
  });

  it('applies the SEGMENT\'s easing, not the animation\'s', () => {
    // The authored curve is an ease-OUT (fast pickup), so partway along the
    // single moving segment the value LEADS the straight line — that lead is the
    // character, and reconstructing without it seeds an interrupt from a box the
    // clip was never at.
    const t = 0.13;                                   // inside segment 0→0.80
    const eased = geom.mercuryAt(k.frames, t).h;
    const linear = 46 + (600 - 46) * (0.13 / 0.8);
    expect(eased).toBeGreaterThan(linear);
    expect(geom.bezierY([0.3, 0.88, 0.28, 1], 0.5)).toBeGreaterThan(0.5);
  });

  it('never returns a negative or inside-out box', () => {
    for (let t = 0; t <= 1.0001; t += 0.01) {
      const b = geom.mercuryAt(k.frames, t);
      expect(b.w).toBeGreaterThanOrEqual(0);
      expect(b.h).toBeGreaterThanOrEqual(0);
      expect(b.radius).toBeGreaterThanOrEqual(0);
    }
  });

  it('tolerates a junk list instead of throwing into a live morph', () => {
    expect(geom.mercuryAt(null, 0.5)).toBeNull();
    expect(geom.mercuryAt([], 0.5)).toBeNull();
  });
});

// "When it is doing that animation of expanding and minimizing, the borders
// are sharp and not rounded." Windows' clip cannot animate its corner radius,
// so a morph rode the sliver's safe ~4.5px throughout. A second clip carries
// the round corner on frames inflated so its radius is always legal; these
// are the guarantees the glass leans on, checked on the real morphs.
describe('surfaceGeometry.cornerClipFrames — round corners through a morph', () => {
  const BAR = { x: 936, y: 1022, width: 48, height: 9 };
  const morph = (from, to, mode, fromRadius, toRadius, character = 'mercury') => {
    const stage = geom.morphStageRect(mode === 'expand' ? from : to, mode === 'expand' ? to : from, MERC.workArea, { character });
    const k = geom.mercuryKeyframes(from, to, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode, fromRadius, toRadius, character,
    });
    const R = Math.max(k.glass[0].radius, k.glass[k.glass.length - 1].radius);
    return { k, R, ...geom.cornerClipFrames(k.glass, R) };
  };
  const cases = {
    'open from the sliver': () => morph(BAR, MERC.to, 'expand', 4.5, 24),
    'open from the pill': () => morph(MERC.from, MERC.to, 'expand', 23, 24),
    'close to the sliver': () => morph(MERC.to, BAR, 'collapse', 24, 4.5),
    'close, glide': () => morph(MERC.to, BAR, 'collapse', 24, 4.5, 'glide'),
    'open, swell': () => morph(BAR, MERC.to, 'expand', 4.5, 24, 'swell'),
  };
  const box = (frames, t) => geom.mercuryAt(frames, t);
  const sweep = (fn) => { for (let i = 0; i <= 1000; i++) fn(i / 1000); };

  for (const [name, make] of Object.entries(cases)) {
    describe(name, () => {
      const { k, R, frames, corner } = make();

      it("splits the box's frames without moving its path by more than rounding", () => {
        sweep((t) => {
          const a = box(k.glass, t), b = box(frames, t);
          for (const key of ['x', 'y', 'w', 'h']) expect(Math.abs(a[key] - b[key]), `${key} @${t}`).toBeLessThan(0.05);
        });
      });

      it('the corner clip shares every key time and curve with the box', () => {
        expect(corner.map((f) => f.at)).toEqual(frames.map((f) => f.at));
        corner.forEach((f, i) => expect(f.easing, `frame ${i}`).toEqual(frames[i].easing || undefined));
        expect(corner.every((f) => f.radius === R)).toBe(true);
      });

      it('contains the box at every instant, and is never too small for its radius', () => {
        sweep((t) => {
          const b = box(frames, t), c = box(corner, t);
          expect(c.x, `left @${t}`).toBeLessThanOrEqual(b.x + 0.02);
          expect(c.y, `top @${t}`).toBeLessThanOrEqual(b.y + 0.02);
          expect(c.x + c.w, `right @${t}`).toBeGreaterThanOrEqual(b.x + b.w - 0.02);
          expect(c.y + c.h, `bottom @${t}`).toBeGreaterThanOrEqual(b.y + b.h - 0.02);
          expect(Math.min(c.w, c.h), `size @${t}`).toBeGreaterThanOrEqual(2 * R - 0.02);
        });
      });

      it('IS the box wherever the box is big enough to wear the full radius', () => {
        sweep((t) => {
          const b = box(frames, t), c = box(corner, t);
          if (Math.min(b.w, b.h) < 2 * R + 0.5) return;
          for (const key of ['x', 'y', 'w', 'h']) expect(Math.abs(c[key] - b[key]), `${key} @${t}`).toBeLessThan(0.05);
        });
      });

      it('hands the compositor curves it accepts: x control points within [0,1]', () => {
        for (const f of [...frames, ...corner]) {
          if (!Array.isArray(f.easing)) continue;
          expect(f.easing[0]).toBeGreaterThanOrEqual(0);
          expect(f.easing[0]).toBeLessThanOrEqual(1);
          expect(f.easing[2]).toBeGreaterThanOrEqual(0);
          expect(f.easing[2]).toBeLessThanOrEqual(1);
        }
      });
    });
  }

  it('the round corner starts within ~10ms of an open off the sliver, and lasts most of a close', () => {
    const open = cases['open from the sliver']();
    expect(open.frames.length).toBe(open.k.glass.length + 1);
    expect(open.frames[1].at * open.k.ms).toBeLessThan(15);
    const close = cases['close to the sliver']();
    const split = close.frames.find((f, i) => i > 0 && !close.k.glass.some((g) => g.at === f.at));
    expect(split.at).toBeGreaterThan(0.5);
  });

  it('splitEasing cuts a curve into two that trace it exactly', () => {
    const E = [0.3, 0.88, 0.28, 1];
    const cut = geom.splitEasing(E, 0.6);
    expect(cut.e).toBeCloseTo(0.6, 6);
    for (let x = 0; x <= 1.0001; x += 0.01) {
      const whole = geom.bezierY(E, x);
      const half = x <= cut.u
        ? cut.e * geom.bezierY(cut.head, x / cut.u)
        : cut.e + (1 - cut.e) * geom.bezierY(cut.tail, (x - cut.u) / (1 - cut.u));
      expect(half, `x=${x.toFixed(2)}`).toBeCloseTo(whole, 4);
    }
  });

  it('a morph with nothing to split, or no radius, passes through', () => {
    const big = [{ at: 0, x: 0, y: 0, w: 400, h: 500, radius: 24 }, { at: 1, x: 0, y: 0, w: 450, h: 600, radius: 24, easing: [0.3, 0.88, 0.28, 1] }];
    const r = geom.cornerClipFrames(big, 24);
    expect(r.frames).toEqual(big);
    expect(r.corner.map((f) => [f.x, f.y, f.w, f.h])).toEqual(big.map((f) => [f.x, f.y, f.w, f.h]));
    expect(geom.cornerClipFrames(null, 24)).toEqual({ frames: [], corner: [] });
  });
});

describe('surfaceGeometry.MERCURY — the spec, in one place', () => {
  it('is the approved character: 520ms on cubic-bezier(.30, .88, .28, 1)', () => {
    expect(geom.MERCURY.ms).toBe(520);
    expect(geom.MERCURY.easing).toEqual([0.30, 0.88, 0.28, 1]);
    // Rendered from the array, never typed twice — same curve, one spelling.
    expect(geom.MERCURY.cssEasing).toBe('cubic-bezier(0.3, 0.88, 0.28, 1)');
    expect(geom.MERCURY.cssEasing).toBe(geom.cssEasing(geom.MERCURY.easing));
    // NO y > 1: the box reaches the panel and stops — the settle is deceleration,
    // not a bounce. y ≤ 1 also keeps Windows Composition from clamping it.
    expect(geom.MERCURY.easing[1]).toBeLessThanOrEqual(1);
  });

  it('the multipliers live in ONE table — one segment that lands on the panel and holds', () => {
    const steps = geom.MERCURY_STEPS;
    // THREE steps, ONE moving segment. The easing applies per segment, so a mid
    // "bloom" key frame restarted the curve and read as surge → stall → surge
    // (the "double expansion"). Pill at 0, land on the exact panel at 0.80, hold
    // to 1 — one continuous decelerating motion.
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => s.at)).toEqual([0, 0.8, 1]);
    // No neck: no frame is ever narrower than the pill or taller than the panel.
    expect(steps.some((s) => s.neck)).toBe(false);
    // LAND ON THE PANEL AND HOLD — no overshoot. Step 1 lands on the panel
    // exactly (1.00×1.00) and step 2 repeats it, so the box is static from the
    // reveal onward instead of settling back over the fading-in content.
    expect(steps[1]).toMatchObject({ at: 0.8, wOf: 'to', wk: 1.0, hOf: 'to', hk: 1.0 });
    expect(steps[2]).toMatchObject({ at: 1, wOf: 'to', wk: 1.0, hOf: 'to', hk: 1.0 });
    // The collapse plays the AUTHORED ease-out, not the time-mirror (an extreme
    // ease-in) — pinned on the character so mercuryKeyframes applies it.
    expect(geom.characterFor('mercury').collapseEasing).toEqual(geom.MERCURY.easing);
    // Frozen: a mutated table would change the character for one caller only.
    expect(Object.isFrozen(geom.MERCURY_STEPS)).toBe(true);
    expect(Object.isFrozen(geom.MERCURY)).toBe(true);
  });

  it('cssEasing renders a bezier the way CSS spells it', () => {
    expect(geom.cssEasing([0, 0, 0.58, 1])).toBe('cubic-bezier(0, 0, 0.58, 1)');
    expect(geom.cssEasing('ease-in')).toBe('ease-in');
  });

  it('bezierY solves the curve, overshoot included', () => {
    expect(geom.bezierY('linear', 0.5)).toBeCloseTo(0.5, 3);
    expect(geom.bezierY([0, 0, 1, 1], 0.25)).toBeCloseTo(0.25, 3);
    expect(geom.bezierY(geom.MERCURY.easing, 0)).toBeCloseTo(0, 3);
    expect(geom.bezierY(geom.MERCURY.easing, 1)).toBeCloseTo(1, 3);
    // Mercury is an ease-OUT: fast pickup, so it is well past halfway at t=0.5,
    // then a long soft landing — but it NEVER exceeds 1 (no bounce).
    expect(geom.bezierY(geom.MERCURY.easing, 0.5)).toBeGreaterThan(0.5);
    expect(geom.bezierY(geom.MERCURY.easing, 0.99)).toBeLessThanOrEqual(1);
  });
});

describe('surfaceGeometry — purity', () => {
  it('does not import electron (it must load in a plain node/vitest process)', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'), 'utf8');
    expect(src).not.toMatch(/require\(\s*['"]electron['"]\s*\)/);
    expect(src).not.toMatch(/from\s+['"]electron['"]/);
  });

  it('does not mutate its inputs', () => {
    const rect = { x: 1, y: 2, w: 3, h: 4 };
    const win = { x: 5, y: 6, w: 7, h: 8 };
    const snap = JSON.stringify([rect, win]);
    geom.toWindowSpace(rect, win);
    geom.inflate(rect, 3);
    geom.shapeForRung('pill', win);
    expect(JSON.stringify([rect, win])).toBe(snap);
  });

  it('is referentially transparent — same inputs, same output', () => {
    const args = ['pill', { x: 10, y: 10, width: 300, height: 130 }];
    expect(geom.shapeForRung(...args)).toEqual(geom.shapeForRung(...args));
  });
});

// ── The collapsed pill's glass capsule ──────────────────────────────────────
//
// windowManager._collapsedGlassShape() is what turns "the pill is on rung X"
// into the rounded-rect clip the composition backdrop paints while COLLAPSED.
// It cannot be executed here (windowManager needs BrowserWindow/screen at
// module load), but it is deliberately nothing more than a composition of four
// functions from this module — so the arithmetic IS testable, and it is tested
// here. `backdrop-attach.test.js` pins that windowManager composes exactly
// these four, in this order, and nothing else.
const capsuleFor = (rung, bounds, opts) => {
  const o = opts || {};
  const capW = Math.max(0, Math.round(bounds.width) - 8);   // .pill.state-busy max-width
  const rect = geom.shapeForRung(rung, bounds, {
    w: o.w > 0 ? Math.min(Math.round(o.w), capW) : undefined,
    h: o.h > 0 ? Math.round(o.h) : undefined,
  });
  const s = geom.toWindowSpace(geom.inflate(rect, 1), bounds);
  return { ...s, radius: geom.radiusFor(rung, s.w, s.h) };
};

describe('the collapsed pill glass capsule — shape follows the rung', () => {
  const WIN = { x: 810, y: 950, width: 300, height: 130 };

  it('follows the rung — the sliver and the open pill are different boxes; every open state is one', () => {
    const widths = ['bar', 'pill', 'dictation', 'command', 'processing', 'error'].map((r) => capsuleFor(r, WIN).w);
    expect(widths).toEqual([54, 134, 134, 134, 134, 134]);      // 52 and 132, + the 1px lead each side
    expect(new Set(widths).size).toBe(2);
  });

  it('lands where the pill actually paints: bottom-centred, 8px up, inside the window', () => {
    for (const rung of ['bar', 'pill', 'dictation', 'command', 'processing']) {
      const c = capsuleFor(rung, WIN);
      // Centred horizontally in the WINDOW (±1 for the odd-width rounding).
      expect(Math.abs((c.x + c.w / 2) - WIN.width / 2)).toBeLessThanOrEqual(1);
      // Bottom edge = window bottom − #collapsedView's 8px pad, + the 1px lead.
      expect(c.y + c.h).toBe(WIN.height - 8 + 1);
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.y).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w).toBeLessThanOrEqual(WIN.width);
    }
  });

  it('is a STADIUM at every rung — radius is exactly half the short side', () => {
    for (const rung of ['bar', 'pill', 'dictation', 'command', 'processing', 'busy']) {
      const c = capsuleFor(rung, WIN);
      expect(c.radius, `${rung} must read as a capsule, not a rounded rect`)
        .toBe(Math.min(c.w, c.h) / 2);
    }
    // The 52x11 resting sliver is the case that proves it: a stadium there is a
    // 4.5px arc, not the ladder's nominal 999px.
    expect(capsuleFor('bar', WIN).radius).toBe(6.5);
  });

  it('the glass CONTAINS the CSS box it sits behind, never the reverse', () => {
    for (const rung of ['bar', 'pill', 'dictation', 'command', 'processing']) {
      const css = geom.toWindowSpace(geom.shapeForRung(rung, WIN), WIN);
      const c = capsuleFor(rung, WIN);
      expect(c.x).toBeLessThanOrEqual(css.x);
      expect(c.y).toBeLessThanOrEqual(css.y);
      expect(c.x + c.w).toBeGreaterThanOrEqual(css.x + css.w);
      expect(c.y + c.h).toBeGreaterThanOrEqual(css.y + css.h);
    }
  });

  it("follows the busy pill's JS-driven width instead of the ladder's fallback", () => {
    const wide = { x: 750, y: 950, width: 420, height: 130 };
    const a = capsuleFor('busy', wide, { w: 300, h: 46 });
    const b = capsuleFor('busy', wide, { w: 412, h: 46 });
    expect(a.w).toBe(302);
    expect(b.w).toBe(414);
    expect(b.w).toBeGreaterThan(a.w);
    // …and still centred in the window at both widths.
    for (const c of [a, b]) expect(Math.abs((c.x + c.w / 2) - wide.width / 2)).toBeLessThanOrEqual(1);
  });

  it("honours the busy pill's `max-width: calc(100vw - 8px)` cap", () => {
    // The renderer measures the label it WANTS and main clamps the window to
    // it; CSS then holds the pill 8px inside that window. Without mirroring the
    // cap the glass runs 4px past the chrome on each side of a wide busy pill.
    const wide = { x: 750, y: 950, width: 420, height: 130 };
    const c = capsuleFor('busy', wide, { w: 900, h: 46 });
    expect(c.w).toBe(420 - 8 + 2);          // capped, then the 1px lead
    expect(c.x).toBeGreaterThan(0);
    expect(c.x + c.w).toBeLessThan(wide.width);
  });

  it('an unreported rung is the resting bar, not a full-window slab', () => {
    // The failure that matters: a shape defaulting to the whole 300x130 window
    // is the acrylic slab this entire exercise exists to avoid.
    for (const rung of [undefined, null, 'panel', 'nonsense']) {
      const c = capsuleFor(rung, WIN);
      expect(c.w).toBeLessThan(WIN.width);
      expect(c.h).toBeLessThan(WIN.height);
      expect(c).toEqual(capsuleFor('bar', WIN));
    }
  });

  it('re-centres itself when the window changes size — the capsule is window-relative', () => {
    const narrow = capsuleFor('pill', { x: 0, y: 0, width: 300, height: 130 });
    const wide   = capsuleFor('pill', { x: 0, y: 0, width: 420, height: 130 });
    expect(wide.x).toBeGreaterThan(narrow.x);
    expect(wide.w).toBe(narrow.w);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. lib/backdrop.js — the single choke point
// ════════════════════════════════════════════════════════════════════════════

/** Every .js file in the app tree that could plausibly require the addon.
 *  Excludes node_modules, build output, the native module's own directory
 *  (its index.js and harness are allowed to reference themselves) and this
 *  test file (which necessarily mentions the string). */
function appJsFiles() {
  const SKIP = new Set([
    'node_modules', 'dist', 'dist-renderer', 'build', 'native', '.git',
    'coverage', '__tests__',
  ]);
  const out = [];
  (function walk(dir) {
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (SKIP.has(name)) continue;
      const full = path.join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.js') || name.endsWith('.mjs') || name.endsWith('.cjs')) out.push(full);
    }
  })(DESKTOP);
  return out;
}

describe('lib/backdrop.js is the ONLY door to native/qm-backdrop', () => {
  // The addon is optional, absent on macOS/Linux/CI, and its `require` throws.
  // One try/catch, in one place — a second call site is a crash waiting for the
  // first machine without a prebuilt binary.
  it('requires native/qm-backdrop from exactly one file, and that file is lib/backdrop.js', () => {
    const RE = /require\s*\(\s*['"][^'"]*qm-backdrop[^'"]*['"]\s*\)/;
    const hits = appJsFiles().filter((f) => RE.test(readFileSync(f, 'utf8')));
    expect(hits.map((f) => path.relative(DESKTOP, f)).sort())
      .toEqual([path.join('lib', 'backdrop.js')]);
  });

  it('wraps that require in a try/catch — the missing .node is the NORMAL case', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    const m = /try\s*\{[\s\S]{0,400}?require\(\s*['"][^'"]*qm-backdrop['"]\s*\)[\s\S]{0,400}?\}\s*catch/.exec(src);
    expect(m, 'the qm-backdrop require must sit inside a try/catch').toBeTruthy();
  });

  it('is not an npm dependency — a root install must never auto-build it', () => {
    // Building against Node's headers produces a .node that loads in `node` and
    // silently fails in Electron (NODE_MODULE_VERSION), which presents as the
    // backdrop doing nothing at all.
    const pkg = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
    expect(pkg.dependencies?.['qm-backdrop']).toBeUndefined();
    expect(pkg.devDependencies?.['qm-backdrop']).toBeUndefined();
  });

  it('honours the SAME kill switch as windowManager (no second switch invented)', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    expect(src).toMatch(/process\.env\.QM_NO_NATIVE_GLASS\s*===\s*['"]1['"]/);
    expect(src).toMatch(/isGlassDisabled/);          // reads windowManager's own verdict
    expect(src).toMatch(/disableNativeGlass/);       // documents the store key it follows
  });

  it('gates on process.platform, structurally', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    expect(src.replace(/\s+/g, '')).toMatch(/process\.platform===['"]win32['"]/);
  });
});

describe('lib/backdrop.js on a non-win32 host (this test process)', () => {
  let backdrop;
  beforeEach(() => {
    // Fresh instance per test: the module caches a per-window verdict.
    delete require.cache[require.resolve(path.join(DESKTOP, 'lib', 'backdrop.js'))];
    backdrop = require(path.join(DESKTOP, 'lib', 'backdrop.js'));
  });

  it('this suite really is running off win32 (otherwise the checks below are vacuous)', () => {
    expect(process.platform).not.toBe('win32');
  });

  it('imports without throwing and reports no native shape engine', () => {
    expect(typeof backdrop.isNativeShape).toBe('function');
    expect(backdrop.diagnostics().engineAvailable).toBe(false);
  });

  it('isNativeShape is false for every window when platform !== win32', () => {
    for (const win of [null, undefined, {}, { id: 1 }, { id: 7, isDestroyed: () => false }]) {
      expect(backdrop.isNativeShape(win)).toBe(false);
    }
  });

  it('isNativeShape stays false even after a successful-looking attach off-platform', () => {
    const win = { id: 3, isDestroyed: () => false, once() {}, getNativeWindowHandle: () => Buffer.alloc(8) };
    const res = backdrop.attach(win);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('unsupported-platform');
    expect(backdrop.isNativeShape(win)).toBe(false);
  });

  it('every pass-through is a safe no-op returning { ok: false } — never a throw', () => {
    const win = { id: 4, isDestroyed: () => false, once() {} };
    for (const fn of ['attach', 'setMaterial', 'setShape', 'animateShape', 'metrics']) {
      const res = backdrop[fn](win, {});
      expect(res.ok, `${fn} must not report success off-platform`).toBe(false);
      expect(typeof res.reason).toBe('string');
    }
  });

  it('detach/detachAll are safe and idempotent with nothing attached', () => {
    const win = { id: 5, isDestroyed: () => false };
    expect(backdrop.detach(win).ok).toBe(true);
    expect(backdrop.detach(win).ok).toBe(true);
    expect(backdrop.detachAll().ok).toBe(true);
    expect(backdrop.nativeShapeWindowIds()).toEqual([]);
  });

  it('the crash breaker needs TWO consecutive dirty sessions, not one', () => {
    expect(backdrop.CRASH_BREAKER_THRESHOLD).toBe(2);
    expect(backdrop.noteLaunchOutcome({ prevClean: true }).tripped).toBe(false);
    expect(backdrop.noteLaunchOutcome({ prevClean: false }).tripped).toBe(false);
    expect(backdrop.noteLaunchOutcome({ prevClean: null }).tripped).toBe(false);
    expect(backdrop.forcedReason()).toBeNull();
  });

  // The breaker only arms in PACKAGED builds — in dev, Ctrl+C and a supervisor
  // restart are indistinguishable from a crash, so arming there trips it within
  // two restarts of ordinary work and then stays tripped. `packaged` is injected
  // because outside Electron `require('electron')` is a path string and the
  // armed branch would otherwise be unreachable from a test.
  it('does NOT arm in a dev build, however dirty the streak', () => {
    const r = backdrop.noteLaunchOutcome({ prevClean: false, dirtyStreak: 9 }, { packaged: false });
    expect(r.tripped).toBe(false);
    expect(r.devSkipped).toBe(true);
    expect(backdrop.isDisabled()).toBe(false);
  });

  it('trips on a supplied streak of two in a packaged build, and the disable is sticky', () => {
    const r = backdrop.noteLaunchOutcome({ prevClean: false, dirtyStreak: 2 }, { packaged: true });
    expect(r.tripped).toBe(true);
    expect(backdrop.isDisabled()).toBe(true);
    expect(backdrop.forcedReason()).toMatch(/consecutive/);
    backdrop.setDisabled(false);                 // must NOT undo the breaker
    expect(backdrop.isDisabled()).toBe(true);
  });

  it('forceDisable(reason) records the reason and cannot be reversed', () => {
    backdrop.forceDisable('manual test');
    expect(backdrop.forcedReason()).toBe('manual test');
    backdrop.setDisabled(false);
    expect(backdrop.isDisabled()).toBe(true);
    // Off-platform the platform check answers first (same order as the native
    // module's own _unsupported), so assert the outcome, not the label.
    expect(backdrop.setShape({ id: 1 }, {}).ok).toBe(false);
    expect(backdrop.diagnostics().forcedOff).toBe(true);
  });
});

describe('lib/backdrop.js loads silently when the addon is absent', () => {
  // CI installs with --ignore-scripts, so the .node is guaranteed missing.
  // A warning on every launch of every non-Windows dev machine would train
  // people to ignore the log that is supposed to explain a real failure.
  const noisy = [];
  const orig = {};
  beforeEach(() => {
    noisy.length = 0;
    for (const m of ['log', 'warn', 'error', 'info']) {
      orig[m] = console[m];
      console[m] = (...a) => { noisy.push([m, a.join(' ')]); };
    }
  });
  afterEach(() => {
    for (const m of ['log', 'warn', 'error', 'info']) console[m] = orig[m];
  });

  it('prints nothing at require time', () => {
    delete require.cache[require.resolve(path.join(DESKTOP, 'lib', 'backdrop.js'))];
    delete require.cache[require.resolve(path.join(DESKTOP, 'native', 'qm-backdrop', 'index.js'))];
    require(path.join(DESKTOP, 'lib', 'backdrop.js'));
    expect(noisy).toEqual([]);
  });

  it('prints nothing while answering isNativeShape / diagnostics', () => {
    delete require.cache[require.resolve(path.join(DESKTOP, 'lib', 'backdrop.js'))];
    const backdrop = require(path.join(DESKTOP, 'lib', 'backdrop.js'));
    backdrop.isNativeShape({ id: 1 });
    backdrop.diagnostics();
    backdrop.setShape({ id: 1 }, {});
    expect(noisy).toEqual([]);
  });
});

// ── no segment may move the shape backwards ──────────────────────────────────
//
// Reported as the close being "wonky" / "not as smooth as the artifact". The
// cause was an easing, not the geometry: a time-mirrored curve can carry a
// negative y, and a negative y means the value leaves in the WRONG DIRECTION
// before heading for its target. Mercury now sidesteps mirroring entirely —
// `collapseEasing` replays the authored ease-out [0.3, 0.88, 0.28, 1] on every
// collapse segment — so BOTH modes must stay inside [0, 1]: no backing up
// (y < 0) and no overshoot (y > 1) in either direction.
describe('mercury never backs up mid-segment', () => {
  const PILL = { x: 697, y: 809, w: 134, h: 48 };
  const PANEL = { x: 570, y: 100, w: 397, h: 723 };
  const WORK = { x: 0, y: 0, width: 1512, height: 982 };

  const framesFor = (mode) => {
    const [from, to] = mode === 'collapse' ? [PANEL, PILL] : [PILL, PANEL];
    const st = geom.morphStageRect(from, to, WORK, { character: 'mercury' });
    return geom.mercuryKeyframes(from, to, {
      stage: { x: st.x, y: st.y, w: st.width, h: st.height },
      mode, fromRadius: 24, toRadius: 24, character: 'mercury',
    });
  };

  for (const mode of ['expand', 'collapse']) {
    it(`${mode}: every segment's curve stays >= 0 for the whole segment`, () => {
      for (const f of framesFor(mode).glass) {
        if (!f.easing) continue;
        for (let t = 0; t <= 1.0001; t += 0.02) {
          const y = geom.bezierY(f.easing, t);
          expect(y, `${mode} @${f.at} easing ${JSON.stringify(f.easing)} is ${y.toFixed(3)} at t=${t.toFixed(2)}`)
            .toBeGreaterThan(-0.002);
        }
      }
    });

    it(`${mode}: no segment overshoots the target — the settle is deceleration, not a bounce`, () => {
      // The bloom reaches the panel and STOPS; it never floods past it. Every
      // segment's curve must therefore stay AT OR BELOW 1 for the whole segment —
      // a value above 1 would move the glass edge past the panel and settle back
      // WHILE the content fades in over it, which is the jitter this removes.
      for (const f of framesFor(mode).glass) {
        if (!Array.isArray(f.easing)) continue;
        for (let t = 0; t <= 1.0001; t += 0.02) {
          const y = geom.bezierY(f.easing, t);
          expect(y, `${mode} @${f.at} easing ${JSON.stringify(f.easing)} is ${y.toFixed(3)} at t=${t.toFixed(2)}`)
            .toBeLessThanOrEqual(1.002);
        }
      }
    });
  }

  it('the motion is ONE continuous burst — no surge-stall-surge', () => {
    // THE regression that shipped: two moving segments under a strong per-segment
    // ease-out produced two distinct motion bursts separated by a ~100ms stall
    // (the "double expansion"). Sample the reconstructed width at 60fps and count
    // how many times motion STARTS: it must start exactly once per morph.
    for (const mode of ['expand', 'collapse']) {
      const { frames } = framesFor(mode);
      let bursts = 0;
      let moving = false;
      let prev = geom.mercuryAt(frames, 0).w;
      for (let i = 1; i <= 60; i++) {
        const w = geom.mercuryAt(frames, i / 60).w;
        const m = Math.abs(w - prev) > 1.5;          // a real step, not settle noise
        if (m && !moving) bursts++;
        moving = m;
        prev = w;
      }
      expect(bursts, `${mode} must be one burst of motion, not surge-stall-surge`).toBe(1);
    }
  });

  it('the collapse HOLDS on the panel through the reveal — no anticipation bulge', () => {
    // Mercury no longer floods, so a collapse no longer opens with a 4% bulge.
    // Frame 1 of a collapse is the mirror of the expand's reach-and-hold frame,
    // which IS the panel — so the box sits STATIC on the panel from frame 0 through
    // the reveal (content fades out over a motionless surface) and only then necks.
    const k = framesFor('collapse');
    const g = k.glass;
    expect(g[1].w).toBe(g[0].w);
    expect(g[1].h).toBe(g[0].h);
    // …and that hold spans the reveal: the box has not moved by the time the
    // content is gone.
    expect(g[1].at).toBeGreaterThanOrEqual(k.reveal);
  });
});

describe('surfaceGeometry morph characters — Mercury ships, Swell is switchable', () => {
  const mk = (character) => {
    const stage = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea);
    return geom.mercuryKeyframes(MERC.from, MERC.to, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode: 'expand', fromRadius: MERC.fromRadius, toRadius: MERC.toRadius, character,
    });
  };

  it('mercury is the default and unknown names fall back to it', () => {
    expect(geom.CHARACTER_NAMES).toEqual(expect.arrayContaining(['glide', 'mercury', 'swell']));
    expect(geom.DEFAULT_CHARACTER).toBe('mercury');
    // An unknown name resolves to whatever the DEFAULT resolves to — mercury.
    expect(geom.characterFor('nonsense')).toBe(geom.characterFor('mercury'));
    // No character arg → mercury: same frames as asking for it by name.
    expect(mk(undefined).frames).toEqual(mk('mercury').frames);
    expect(mk('glide').ms).toBe(360);
    expect(mk('mercury').ms).toBe(520);
    // Glide has NO neck and NO overshoot — it reaches the panel early and HOLDS
    // (so content fades onto a motionless box, no edge jitter). Every frame is
    // between the pill and the panel, never a thin column and never past the
    // target; and the box is fully settled at the reveal point.
    const glide = mk('glide'), merc = mk('mercury');
    expect(glide.frames.every((f) => f.w <= MERC.to.width + 0.5)).toBe(true);
    // The box is static from the reveal onward: the frame at/after reveal equals
    // the final panel frame.
    const last = glide.frames[glide.frames.length - 1];
    const atReveal = glide.frames.find((f) => f.at >= glide.reveal - 1e-6);
    expect([atReveal.w, atReveal.h]).toEqual([last.w, last.h]);
    // …and it still reaches containment sooner than Mercury.
    expect(glide.reveal).toBeLessThan(merc.reveal);
  });

  it('swell is the gentler sibling — 500ms, one bulge, content sooner', () => {
    const merc = mk('mercury'), swell = mk('swell');
    expect(swell.ms).toBe(500);
    // Swell gathers then bulges just past the panel and settles, reaching
    // containment EARLIER than Mercury's bloom — so its content reveals sooner.
    expect(swell.reveal).toBeLessThan(merc.reveal);
    // Its easing has no overshoot (every control point in [0,1]) — Windows
    // Composition never has to clamp it, unlike Mercury's 1.3.
    for (const c of swell.easing) { expect(c).toBeGreaterThanOrEqual(0); expect(c).toBeLessThanOrEqual(1); }
  });

  it('windowManager selects the character from QM_MORPH, default glide', () => {
    const wm = readFileSync(path.join(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    expect(wm).toMatch(/QM_MORPH/);
    // The character is resolved once, up front, and passed to BOTH the stage and
    // the key-frame call (shorthand `character,`) so the two agree.
    expect(wm).toMatch(/const character = o\.character \|\| _morphCharacter\(\)/);
    // …and the stage call also carries the live screen anchor, so the stage and
    // the key frames hang off the same anchor point.
    expect(wm).toMatch(/morphStageRect\(f, t, workArea, \{ character, anchor: _pillAnchor\(\) \}\)/);
    expect(wm).toMatch(/CHARACTER_NAMES\.includes/);
    // The unrecognised-QM_MORPH fallback is the module's own DEFAULT_CHARACTER
    // (now mercury), never a hardcoded name.
    expect(wm).toMatch(/surfaceGeometry\.DEFAULT_CHARACTER/);
  });
});
