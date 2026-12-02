import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');

const require = createRequire(import.meta.url);
const geom = require(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));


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

  it('handles a display left of primary (negative origin) — both operands negative', () => {
    const r = geom.toWindowSpace(
      { x: -1800, y: -120, width: 150, height: 46 },
      { x: -1920, y: -200, width: 300, height: 130 },
    );
    expect(r).toEqual({ x: 120, y: 80, w: 150, h: 46 });
  });

  it('handles a rect at exactly the window origin on a negative display', () => {
    expect(geom.toWindowSpace({ x: -1920, y: -1080, w: 46, h: 7 }, { x: -1920, y: -1080, w: 300, h: 130 }))
      .toEqual({ x: 0, y: 0, w: 46, h: 7 });
  });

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
  const PILL = { x: 810, y: 950, width: 300, height: 130 };

  const LADDER = [
    ['bar', 52, 11],
    ['pill', 132, 46],
    ['dictation', 132, 46],
    ['command', 132, 46],
    ['processing', 132, 46],
    ['error', 132, 46],
  ];

  it('ONE size for the open pill, 132x46: hover, dictation, command, processing, error', () => {
    const open = ['pill', 'dictation', 'command', 'processing', 'error'];
    for (const rung of open) expect(geom.RUNGS[rung], rung).toEqual({ w: 132, h: 46 });
    expect(geom.RUNGS.busy).toEqual({ w: 132, h: 46 });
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
    expect(r.x + r.w / 2).toBeCloseTo(PILL.x + PILL.width / 2, 5);
  });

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
    expect(geom.shapeForRung('panel', PILL)).toEqual(bar);
    expect(geom.shapeForRung('nonsense', PILL)).toEqual(bar);
    expect(geom.shapeForRung(undefined, PILL)).toEqual(bar);
  });

  it('honours a measured width override — how the busy pill reports its phase label', () => {
    const r = geom.shapeForRung('busy', PILL, { w: 214 });
    expect(r.w).toBe(214);
    expect(r.h).toBe(46);
    expect(r.x).toBe(Math.round(PILL.x + (PILL.width - 214) / 2));
    expect(r.y + r.h).toBe(PILL.y + PILL.height - 8);
  });

  it('clamps a rung larger than its window (mirrors _surfaceRect min())', () => {
    const tiny = { x: 0, y: 0, width: 100, height: 20 };
    const r = geom.shapeForRung('command', tiny);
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
    expect(geom.radiusFor('bar', 52, 11)).toBe(5.5);
    expect(geom.radiusFor('pill', 132, 46)).toBe(23);
    expect(geom.radiusFor('command', 150, 46)).toBe(23);
  });

  it('makes a collapsed rung a true stadium — radius is exactly half the short side', () => {
    for (const [rung, w, h] of [['bar', 52, 11], ['pill', 132, 46], ['dictation', 132, 46]]) {
      expect(geom.radiusFor(rung, w, h)).toBe(Math.min(w, h) / 2);
    }
  });

  it('leaves the panel radius alone when it is under the ceiling', () => {
    expect(geom.radiusFor('panel', 450, 600)).toBe(24);
  });

  it('clamps the panel radius on a box too small to carry it', () => {
    expect(geom.radiusFor('panel', 52, 11)).toBe(5.5);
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
    expect(geom.inflate(base, 100).w).toBeGreaterThan(geom.inflate(base, 0).w);
  });

  it('the inflated glass strictly CONTAINS the content box — the whole point', () => {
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


const MERC = {
  from: { x: 885, y: 986, width: 150, height: 46 },
  to: { x: 735, y: 432, width: 450, height: 600 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  fromRadius: 23,
  toRadius: 24,
};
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
    expect(s.width).toBeGreaterThanOrEqual(MERC.to.width);
    expect(s.height).toBeGreaterThanOrEqual(MERC.to.height);
    expect(s.width).toBeLessThanOrEqual(MERC.to.width + 4);
    expect(s.height).toBeLessThanOrEqual(MERC.to.height + 4);
  });

  it('shares the pill\'s bottom edge and the panel\'s centre — the layer\'s two anchors', () => {
    const s = geom.morphStageRect(MERC.from, MERC.to, MERC.workArea, { character: 'mercury' });
    expect(s.y + s.height).toBe(MERC.from.y + MERC.from.height);
    expect(s.x + s.width / 2).toBe(MERC.to.x + MERC.to.width / 2);
    expect(s.lift).toEqual({ x: 0, y: 0 });
  });

  it('reports a lift when the two ends do NOT share a bottom (a dragged strip)', () => {
    const dragged = { x: 100, y: 40, width: 450, height: 600 };
    const s = geom.morphStageRect(dragged, MERC.from, MERC.workArea);
    expect(s).toEqual({ x: 99, y: 39, width: 1087, height: 993, lift: { x: -317, y: -392 } });
    expect(s.y + s.height).toBe(MERC.from.y + MERC.from.height);
    expect(s.lift.y).toBe((dragged.y + dragged.height) - (s.y + s.height));
    expect(s.lift.x).toBe(Math.round((dragged.x + dragged.width / 2) - (s.x + s.width / 2)));
    expect(s.lift.y).toBeLessThan(0);
    expect(s.lift.x).toBeLessThan(0);
  });

  it('never leaves the work area, and the key frames are resolved against the CLAMP', () => {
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

describe('the screen anchor — 8 positions, one maths', () => {
  it('anchorFrac: the default is bottom-centre, and anything malformed collapses to it', () => {
    expect(geom.anchorFrac()).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac(geom.DEFAULT_ANCHOR)).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac({ h: 'left', v: 'top' })).toEqual({ fx: 0, fy: 0 });
    expect(geom.anchorFrac({ h: 'right', v: 'middle' })).toEqual({ fx: 1, fy: 0.5 });
    expect(geom.anchorFrac(null)).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac('bottom-left')).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac({ h: 'weird', v: 42 })).toEqual({ fx: 0.5, fy: 1 });
    expect(geom.anchorFrac({})).toEqual({ fx: 0.5, fy: 1 });
  });

  it('shapeForRung places the bar by the anchor: pad on anchored edges, centred axes centred', () => {
    const win = { x: 0, y: 0, width: 300, height: 130 };
    expect(geom.shapeForRung('bar', win)).toEqual({ x: 124, y: 111, w: 52, h: 11 });
    expect(geom.shapeForRung('bar', win, { anchor: { h: 'left', v: 'top' } }))
      .toEqual({ x: 8, y: 8, w: 52, h: 11 });
    expect(geom.shapeForRung('bar', win, { anchor: { h: 'right', v: 'bottom' } }))
      .toEqual({ x: 240, y: 111, w: 52, h: 11 });
    expect(geom.shapeForRung('bar', win, { anchor: { h: 'center', v: 'middle' } }))
      .toEqual({ x: 124, y: 60, w: 52, h: 11 });
  });

  it('the side-centre anchors are VERTICAL; every other anchor is horizontal', () => {
    expect(geom.anchorOrientation({ h: 'left', v: 'middle' })).toBe('vertical');
    expect(geom.anchorOrientation({ h: 'right', v: 'middle' })).toBe('vertical');
    expect(geom.anchorOrientation({ h: 'left', v: 'top' })).toBe('horizontal');
    expect(geom.anchorOrientation({ h: 'right', v: 'bottom' })).toBe('horizontal');
    expect(geom.anchorOrientation({ h: 'center', v: 'top' })).toBe('horizontal');
    expect(geom.anchorOrientation(geom.DEFAULT_ANCHOR)).toBe('horizontal');
    expect(geom.anchorOrientation(undefined)).toBe('horizontal');
  });

  it('at a vertical anchor the geometry-only rungs stand on end; text rungs never rotate', () => {
    const win = { x: 0, y: 370, width: 300, height: 300 };
    const A = { h: 'left', v: 'middle' };
    expect(geom.shapeForRung('bar', win, { anchor: A }))
      .toEqual({ x: 8, y: 494, w: 11, h: 52 });
    const p = geom.shapeForRung('pill', win, { anchor: A });
    expect([p.w, p.h]).toEqual([132, 46]);
    expect(geom.VERTICAL_RUNGS).toEqual(['bar']);
    const busy = geom.shapeForRung('busy', win, { anchor: A });
    expect(busy.h).toBe(46);
    const dict = geom.shapeForRung('dictation', win, { anchor: A });
    expect([dict.w, dict.h]).toEqual([132, 46]);
    expect(dict.x).toBe(8);
    const cmd = geom.shapeForRung('command', win, { anchor: A });
    expect([cmd.w, cmd.h]).toEqual([132, 46]);
    const meas = geom.shapeForRung('notify', win, { w: 120, h: 60, anchor: A });
    expect([meas.w, meas.h]).toEqual([120, 60]);
  });

  const SCREEN_ANCHORS = [];
  for (const h of ['left', 'center', 'right']) {
    for (const v of ['top', 'middle', 'bottom']) {
      if (h === 'center' && v === 'middle') continue;
      SCREEN_ANCHORS.push({ h, v });
    }
  }

  const WA = { x: 0, y: 0, width: 1920, height: 1040 };
  const PANEL_W = 430, PANEL_H = 470;
  const clampTo = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

  const runPipeline = (anchor, fx, fy) => {
    const win = { x: Math.round(fx * (WA.width - 300)), y: Math.round(fy * (WA.height - 130)), width: 300, height: 130 };
    const bar = anchor ? geom.shapeForRung('bar', win, { anchor }) : geom.shapeForRung('bar', win);
    const barRect = { x: bar.x, y: bar.y, width: bar.w, height: bar.h };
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

      expect(Object.keys(stage.lift).sort()).toEqual(['x', 'y']);
      expect(Math.abs(stage.lift.x), `${name}: lift.x`).toBe(0);
      expect(Math.abs(stage.lift.y), `${name}: lift.y`).toBe(0);

      for (const [dir, k] of [['expand', expand], ['collapse', collapse]]) {
        for (const f of k.frames) {
          expect(f.x, `${name} ${dir} frame ${f.at} pokes out left`).toBeGreaterThanOrEqual(-0.01);
          expect(f.y, `${name} ${dir} frame ${f.at} pokes out top`).toBeGreaterThanOrEqual(-0.01);
          expect(f.x + f.w, `${name} ${dir} frame ${f.at} pokes out right`).toBeLessThanOrEqual(stage.width + 0.01);
          expect(f.y + f.h, `${name} ${dir} frame ${f.at} pokes out bottom`).toBeLessThanOrEqual(stage.height + 0.01);
        }
      }

      const edgeX = (f) => (fx === 0 ? f.x : fx === 1 ? f.x + f.w : f.x + f.w / 2);
      const edgeY = (f) => (fy === 0 ? f.y : fy === 1 ? f.y + f.h : f.y + f.h / 2);
      const xs = expand.frames.map(edgeX);
      const ys = expand.frames.map(edgeY);
      expect(Math.max(...xs) - Math.min(...xs), `${name}: anchored x-edge drifts`).toBeLessThanOrEqual(0.75);
      expect(Math.max(...ys) - Math.min(...ys), `${name}: anchored y-edge drifts`).toBeLessThanOrEqual(0.75);

      const last = expand.frames[expand.frames.length - 1];
      expect(Math.abs(last.x - (panel.x - stage.x)), `${name}: landing x`).toBeLessThanOrEqual(0.01);
      expect(Math.abs(last.y - (panel.y - stage.y)), `${name}: landing y`).toBeLessThanOrEqual(0.01);
      expect(Math.abs(last.w - panel.width), `${name}: landing w`).toBeLessThanOrEqual(0.01);
      expect(Math.abs(last.h - panel.height), `${name}: landing h`).toBeLessThanOrEqual(0.01);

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
  it('never becomes narrower than the start or taller than the panel', () => {
    const panel = { x: 735, y: 432, width: 450, height: 600 };
    const wa = { x: 0, y: 0, width: 1920, height: 1040 };
    const starts = [
      { x: 1014, y: 1069, width: 52,  height: 11 },
      { x: 954,  y: 1034, width: 132, height: 46 },
      { x: 885,  y: 986,  width: 150, height: 46 },
      { x: 810,  y: 986,  width: 250, height: 46 },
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
      [0.00, 150, 46, 23],
      [0.80, 450, 600, 24],
      [1.00, 450, 600, 24],
    ]);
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
    const hold = c.frames[1];
    expect(hold.w).toBe(450);
    expect(hold.h).toBe(600);
    expect(c.frames[2]).toMatchObject({ at: 1, w: 150, h: 46 });
    for (const f of c.frames) expect(f.y).toBeGreaterThanOrEqual(0);
  });

  it('the collapse plays the AUTHORED curve, not the time-mirror', () => {
    const stage = geom.morphStageRect(MERC.to, MERC.from, MERC.workArea, { character: 'mercury' });
    const c = geom.mercuryKeyframes(MERC.to, MERC.from, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode: 'collapse', fromRadius: MERC.toRadius, toRadius: MERC.fromRadius, character: 'mercury',
    });
    expect(c.frames[0].easing).toBeNull();
    for (const f of c.frames.slice(1)) {
      expect(f.easing).toEqual([0.3, 0.88, 0.28, 1]);
      expect(f.easing).not.toEqual([0.72, 0, 0.7, 0.12]);
    }
    expect(geom.reverseEasing([0.3, 0.88, 0.28, 1])).toEqual([0.72, 0, 0.7, 0.12]);
    expect(geom.reverseEasing('ease-in')).toBe('ease-out');
    expect(geom.reverseEasing([0.42, 0, 0.58, 1])).toEqual([0.42, 0, 0.58, 1]);
    expect(geom.reverseEasing([0.2, 0.1, 0.7, 0.9])).toEqual([0.3, 0.1, 0.8, 0.9]);
    expect(geom.reverseEasing([0.34, 1.3, 0.5, 1])).toEqual([0.34, 1.3, 0.5, 1]);
  });

  it('the frame at 0 carries NO easing; every other frame carries one explicitly', () => {
    const k = mercExpand();
    expect(k.frames[0].easing).toBeNull();
    expect(k.glass[0].easing).toBeUndefined();
    for (const f of k.frames.slice(1)) expect(f.easing).toBeTruthy();
    for (const f of k.glass.slice(1)) expect(f.easing).toBeTruthy();
  });

  it('shifts the CSS easing one key frame EARLIER than the composition one', () => {
    const k = mercExpand();
    expect(k.frames[1].easing).toEqual([0.3, 0.88, 0.28, 1]);
    expect(k.css[0].easing).toBe(geom.MERCURY.cssEasing);
    expect(k.css[1].easing).toBe(geom.MERCURY.cssEasing);
    expect(k.css[k.css.length - 1].easing).toBeUndefined();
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
      expect(g.radius).toBeGreaterThanOrEqual(c.radius);
    }
  });

  it('the radius rides the single segment — endpoint radii only, no mid stop', () => {
    const k = mercExpand();
    expect(k.frames[1].radius).toBe(MERC.toRadius);
    expect(k.frames[k.frames.length - 1].radius).toBe(MERC.toRadius);
    expect(k.frames[0].radius).toBe(MERC.fromRadius);
  });

  it('skipApproach is a no-op — the single segment has no away-from-target frames to drop', () => {
    const k = mercExpand({ skipApproach: true });
    expect(k.frames).toHaveLength(3);
    expect(k.frames.map((f) => f.at)).toEqual([0, 0.8, 1]);
    expect(k.frames).toEqual(mercExpand().frames);
    expect(k.frames[k.frames.length - 1].at).toBe(1);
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
    expect(geom.contentRevealAt(k.frames, { w: 450, h: 600 })).toBeCloseTo(0.80, 2);
    expect(k.reveal).toBeCloseTo(0.80, 2);
  });

  it('is deep into the timeline — mid-segment the box cannot contain the panel', () => {
    const k = mercExpand();
    expect(k.reveal).toBeGreaterThan(0.45);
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
    expect(c.reveal).toBeCloseTo(0.20, 2);
    const drawInAt = c.frames.find((f) => f.w < 450).at;
    expect(c.reveal, 'the content must be gone before the box shrinks under it').toBeLessThanOrEqual(drawInAt);
  });

  it('is COMPUTED from the frames and the content box — never a constant', () => {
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
    expect(mid.w).toBeGreaterThan(MERC.from.width);
    expect(mid.w).toBeLessThan(MERC.to.width);
    expect(mid.h).toBeGreaterThan(MERC.from.height);
    expect(mid.h).toBeLessThan(MERC.to.height);
  });

  it('applies the SEGMENT\'s easing, not the animation\'s', () => {
    const t = 0.13;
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
    expect(geom.MERCURY.cssEasing).toBe('cubic-bezier(0.3, 0.88, 0.28, 1)');
    expect(geom.MERCURY.cssEasing).toBe(geom.cssEasing(geom.MERCURY.easing));
    expect(geom.MERCURY.easing[1]).toBeLessThanOrEqual(1);
  });

  it('the multipliers live in ONE table — one segment that lands on the panel and holds', () => {
    const steps = geom.MERCURY_STEPS;
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => s.at)).toEqual([0, 0.8, 1]);
    expect(steps.some((s) => s.neck)).toBe(false);
    expect(steps[1]).toMatchObject({ at: 0.8, wOf: 'to', wk: 1.0, hOf: 'to', hk: 1.0 });
    expect(steps[2]).toMatchObject({ at: 1, wOf: 'to', wk: 1.0, hOf: 'to', hk: 1.0 });
    expect(geom.characterFor('mercury').collapseEasing).toEqual(geom.MERCURY.easing);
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

const capsuleFor = (rung, bounds, opts) => {
  const o = opts || {};
  const capW = Math.max(0, Math.round(bounds.width) - 8);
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
    expect(widths).toEqual([54, 134, 134, 134, 134, 134]);
    expect(new Set(widths).size).toBe(2);
  });

  it('lands where the pill actually paints: bottom-centred, 8px up, inside the window', () => {
    for (const rung of ['bar', 'pill', 'dictation', 'command', 'processing']) {
      const c = capsuleFor(rung, WIN);
      expect(Math.abs((c.x + c.w / 2) - WIN.width / 2)).toBeLessThanOrEqual(1);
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
    for (const c of [a, b]) expect(Math.abs((c.x + c.w / 2) - wide.width / 2)).toBeLessThanOrEqual(1);
  });

  it("honours the busy pill's `max-width: calc(100vw - 8px)` cap", () => {
    const wide = { x: 750, y: 950, width: 420, height: 130 };
    const c = capsuleFor('busy', wide, { w: 900, h: 46 });
    expect(c.w).toBe(420 - 8 + 2);
    expect(c.x).toBeGreaterThan(0);
    expect(c.x + c.w).toBeLessThan(wide.width);
  });

  it('an unreported rung is the resting bar, not a full-window slab', () => {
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
    const pkg = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
    expect(pkg.dependencies?.['qm-backdrop']).toBeUndefined();
    expect(pkg.devDependencies?.['qm-backdrop']).toBeUndefined();
  });

  it('honours the SAME kill switch as windowManager (no second switch invented)', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    expect(src).toMatch(/process\.env\.QM_NO_NATIVE_GLASS\s*===\s*['"]1['"]/);
    expect(src).toMatch(/isGlassDisabled/);
    expect(src).toMatch(/disableNativeGlass/);
  });

  it('gates on process.platform, structurally', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib', 'backdrop.js'), 'utf8');
    expect(src.replace(/\s+/g, '')).toMatch(/process\.platform===['"]win32['"]/);
  });
});

describe('lib/backdrop.js on a non-win32 host (this test process)', () => {
  let backdrop;
  beforeEach(() => {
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
    backdrop.setDisabled(false);
    expect(backdrop.isDisabled()).toBe(true);
  });

  it('forceDisable(reason) records the reason and cannot be reversed', () => {
    backdrop.forceDisable('manual test');
    expect(backdrop.forcedReason()).toBe('manual test');
    backdrop.setDisabled(false);
    expect(backdrop.isDisabled()).toBe(true);
    expect(backdrop.setShape({ id: 1 }, {}).ok).toBe(false);
    expect(backdrop.diagnostics().forcedOff).toBe(true);
  });
});

describe('lib/backdrop.js loads silently when the addon is absent', () => {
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
    for (const mode of ['expand', 'collapse']) {
      const { frames } = framesFor(mode);
      let bursts = 0;
      let moving = false;
      let prev = geom.mercuryAt(frames, 0).w;
      for (let i = 1; i <= 60; i++) {
        const w = geom.mercuryAt(frames, i / 60).w;
        const m = Math.abs(w - prev) > 1.5;
        if (m && !moving) bursts++;
        moving = m;
        prev = w;
      }
      expect(bursts, `${mode} must be one burst of motion, not surge-stall-surge`).toBe(1);
    }
  });

  it('the collapse HOLDS on the panel through the reveal — no anticipation bulge', () => {
    const k = framesFor('collapse');
    const g = k.glass;
    expect(g[1].w).toBe(g[0].w);
    expect(g[1].h).toBe(g[0].h);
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
    expect(geom.characterFor('nonsense')).toBe(geom.characterFor('mercury'));
    expect(mk(undefined).frames).toEqual(mk('mercury').frames);
    expect(mk('glide').ms).toBe(360);
    expect(mk('mercury').ms).toBe(520);
    const glide = mk('glide'), merc = mk('mercury');
    expect(glide.frames.every((f) => f.w <= MERC.to.width + 0.5)).toBe(true);
    const last = glide.frames[glide.frames.length - 1];
    const atReveal = glide.frames.find((f) => f.at >= glide.reveal - 1e-6);
    expect([atReveal.w, atReveal.h]).toEqual([last.w, last.h]);
    expect(glide.reveal).toBeLessThan(merc.reveal);
  });

  it('swell is the gentler sibling — 500ms, one bulge, content sooner', () => {
    const merc = mk('mercury'), swell = mk('swell');
    expect(swell.ms).toBe(500);
    expect(swell.reveal).toBeLessThan(merc.reveal);
    for (const c of swell.easing) { expect(c).toBeGreaterThanOrEqual(0); expect(c).toBeLessThanOrEqual(1); }
  });

  it('windowManager selects the character from QM_MORPH, default glide', () => {
    const wm = readFileSync(path.join(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    expect(wm).toMatch(/QM_MORPH/);
    expect(wm).toMatch(/const character = o\.character \|\| _morphCharacter\(\)/);
    expect(wm).toMatch(/morphStageRect\(f, t, workArea, \{ character, anchor: _pillAnchor\(\) \}\)/);
    expect(wm).toMatch(/CHARACTER_NAMES\.includes/);
    expect(wm).toMatch(/surfaceGeometry\.DEFAULT_CHARACTER/);
  });
});
