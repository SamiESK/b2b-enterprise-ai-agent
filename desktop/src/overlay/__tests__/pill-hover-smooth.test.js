/**
 * The silent sliver opening into the hover pill, smoothly.
 *
 * 2026-10-25: "from when it's silent to when it semi expands to show the
 * command button, dictation or the focused app… the frame rate is slow… it's
 * laggy." Measured on the real page (mini-strip.html in Chromium, CDP trace):
 * the renderer was fine — ~2.5ms of main-thread work a frame — and three
 * other things were not.
 *
 *   1. The ladder's curve. `.surface` eased over .50s on an ease-out-quint
 *      that put 60 of the hover's 80px into six frames (up to 12px a frame)
 *      and then crept under a pixel a frame for 200ms. Few frames carried the
 *      motion, then a long creep: on Windows the pixel-snapped edge rings step
 *      through the creep, which IS a low frame rate to the eye. Now a gentler
 *      .30s ease-out of its own (--qm-ladder-ease): no frame over 10px, still
 *      by ~280ms, four creep frames.
 *   2. The glass's clock on Windows. The capsule you see on glass is the native
 *      clip, and the Windows compositor cannot animate its corner radius, so
 *      the hover's glass rode a 16ms main-process setInterval — not aligned to
 *      the display, and 31ms ticks under a light load (measured). Now main
 *      asks the renderer (glass:ladder-live) to report the box every rAF on
 *      every collapsed rung, a frame ahead while growing, and snaps the mask to
 *      it: the glass is the exact stadium of each frame's box, on the
 *      display's clock. macOS animates the radius itself and keeps its
 *      compositor key frames.
 *   3. Nothing moved for 140ms after the cursor arrived (the intent dwell).
 *      Now 100 (pill-hover-clock.test.js).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
const G = require(path.join(D, 'lib', 'surfaceGeometry.js'));

const MORPH_CSS = read('css', 'surface-morph.css');
const PILL_CSS = read('css', 'collapsed-pill.css');
const WM = read('lib', 'windowManager.js');
const SS = read('surface-state.js');

/** The ladder as the CSS declares it: duration (ms) and the curve's points. */
function cssLadder() {
  const rule = MORPH_CSS.slice(MORPH_CSS.indexOf('.surface {'));
  const decl = rule.slice(0, rule.indexOf('}'));
  const w = decl.match(/width\s+(\d*\.?\d+)s\s+var\((--[\w-]+)\)/);
  const ease = MORPH_CSS.match(new RegExp(`${w[2]}:\\s*cubic-bezier\\(([^)]+)\\)`));
  return { ms: Math.round(parseFloat(w[1]) * 1000), varName: w[2], points: ease[1].split(',').map((v) => parseFloat(v)) };
}

/** The box's width per 60Hz frame for a bar → pill hover on the CSS ladder. */
function hoverFrames() {
  const { ms, points } = cssLadder();
  const from = G.RUNGS.bar.w, to = G.RUNGS.pill.w;
  const widths = [from];
  for (let t = 1000 / 60; t < ms + 1000 / 60; t += 1000 / 60) {
    widths.push(from + (to - from) * G.bezierY(points, Math.min(1, t / ms)));
  }
  return widths;
}

describe('the ladder spreads the hover\'s growth over its frames', () => {
  it('has its own curve, mirrored by the glass', () => {
    const l = cssLadder();
    expect(l.varName).toBe('--qm-ladder-ease');
    expect(WM).toMatch(new RegExp(`const LADDER_MS = ${l.ms};`));
    const m = WM.match(/const LADDER_EASE = \[([^\]]+)\];/);
    expect(m, 'windowManager must declare the ladder curve').toBeTruthy();
    expect(m[1].split(',').map((v) => parseFloat(v))).toEqual(l.points);
    // The content fades and the panel's rise keep the old curve.
    expect(MORPH_CSS).toMatch(/--qm-ease:\s*cubic-bezier\(\.22, 1, \.36, 1\)/);
    expect(MORPH_CSS).toMatch(/\.surface > \.layer \{[^}]*transition: opacity \.22s var\(--qm-ease\)/);
  });

  it('no frame moves more than 10px, and it does not creep', () => {
    const w = hoverFrames();
    const steps = w.slice(1).map((v, i) => v - w[i]);
    const settledAt = w.findIndex((v) => Math.abs(v - G.RUNGS.pill.w) < 0.5);
    expect(Math.max(...steps)).toBeLessThanOrEqual(10);
    // Sub-pixel frames before the landing: the creep the edge rings step through.
    expect(steps.slice(0, settledAt).filter((s) => s > 0 && s < 1).length).toBeLessThanOrEqual(5);
    // …and it is done inside 300ms (frame 18 at 60Hz).
    expect(settledAt).toBeLessThanOrEqual(18);
  });

  it('the icons finish fading with the box, not after it', () => {
    const l = cssLadder();
    const m = PILL_CSS.match(/#regionIdle \{\s*transition: opacity ([\d.]+)s/);
    expect(m).toBeTruthy();
    expect(Math.round(parseFloat(m[1]) * 1000)).toBeLessThanOrEqual(l.ms);
  });

  // 2026-10-25, the way back: "we need to improve it when it slides back to
  // being a silent pill". Measured on the real page: the three controls do not
  // shrink with the box (36px circles, flex-basis fixed), so the closing box
  // sliced 10–20px off their right end while they were still 15–35% visible,
  // for five frames. They now fade out in .12s and recede toward the centre.
  it('on the way back the icons are gone before the box can slice them', () => {
    const rest = PILL_CSS.slice(PILL_CSS.indexOf('.pill.collapsed #regionIdle.visible {'));
    const decl = rest.slice(0, rest.indexOf('}'));
    expect(decl).toMatch(/opacity: 0;/);
    const d = decl.match(/transition-duration: ([\d.]+)s, ([\d.]+)s;/);
    expect(d, 'the collapsed state sets its own, quicker fade').toBeTruthy();
    expect(Math.round(parseFloat(d[1]) * 1000)).toBeLessThanOrEqual(120);
    // …and the open pill is back at full size.
    expect(PILL_CSS).toMatch(/\.pill:not\(\.collapsed\) #regionIdle\.visible \{ opacity: 1; transform: none; \}/);
  });

  // The three controls are 112px with their padding; the capsule is narrower
  // than that for the first ~130ms of an open and the last ~130ms of a close.
  // Laid out left to right, the box sliced the right-hand control alone (20px
  // at 66% opacity, measured). Centred and scaled on the box's own curve, the
  // row fits the box at every instant of both.
  it('the row is centred and scales on the ladder\'s curve, so it fits the box at every frame', () => {
    const layout = PILL_CSS.slice(PILL_CSS.indexOf('/* ── IDLE REGION: 3-circle layout ── */'));
    const rule = layout.slice(layout.indexOf('#regionIdle {'), layout.indexOf('}', layout.indexOf('#regionIdle {')));
    expect(rule).toMatch(/justify-content: center;/);
    expect(rule).toMatch(/gap: 10px;/);
    expect(rule).not.toMatch(/space-between/);
    // opacity on --ease, transform on the LADDER's curve and clock.
    const tr = PILL_CSS.match(/#regionIdle \{\s*transition: opacity [\d.]+s var\(--ease\), transform ([\d.]+)s var\(--qm-ladder-ease\);/);
    expect(tr).toBeTruthy();
    const l = cssLadder();
    expect(Math.round(parseFloat(tr[1]) * 1000)).toBe(l.ms);
    const rest = PILL_CSS.slice(PILL_CSS.indexOf('.pill.collapsed #regionIdle.visible {'));
    const s0 = parseFloat(rest.slice(0, rest.indexOf('}')).match(/transform: scale\(([\d.]+)\);/)[1]);
    // 112·scale(e) ≤ box(e) on the shared curve, for every eased value e —
    // including the rest (e = 0) and the landing (e = 1).
    const ROW = 36 + 28 + 36 + 12;
    for (let i = 0; i <= 60; i++) {
      const e = G.bezierY(l.points, i / 60);
      const box = G.RUNGS.bar.w + (G.RUNGS.pill.w - G.RUNGS.bar.w) * e;
      const scale = s0 + (1 - s0) * e;
      expect(ROW * scale, `at ${Math.round((i / 60) * l.ms)}ms`).toBeLessThanOrEqual(box + 0.01);
    }
    expect(ROW * s0).toBeLessThanOrEqual(G.RUNGS.bar.w);
  });
});

// ── the glass believes a live sample between the two ends of a rung change ──
describe('surfaceGeometry.liveBox', () => {
  const BAR = G.RUNGS.bar, PILL = G.RUNGS.pill;
  const CAP = { w: 292, h: 122 };   // the 300x130 window, 8px in

  it('a hover: samples between the bar and the pill are the glass, a lead is clamped at the landing', () => {
    expect(G.liveBox({ w: 63.7, h: 16 }, BAR, PILL, CAP)).toEqual({ w: 64, h: 16 });
    expect(G.liveBox({ w: 118, h: 41 }, BAR, PILL, CAP)).toEqual({ w: 118, h: 41 });
    // reported a frame ahead, past the pill: the landing, not the overshoot
    expect(G.liveBox({ w: 141, h: 49 }, BAR, PILL, CAP)).toEqual({ w: 132, h: 46 });
  });

  it('THE COLLAPSE: samples on the way back to the bar are believed too (the bug)', () => {
    // Judged against the bar alone, 125x44 is "implausible for the bar" and the
    // glass snapped to the sliver at frame one. The box the glass is LEAVING is
    // the other end of the band.
    expect(G.liveBox({ w: 125, h: 44 }, PILL, BAR, CAP)).toEqual({ w: 125, h: 44 });
    expect(G.liveBox({ w: 68, h: 18 }, PILL, BAR, CAP)).toEqual({ w: 68, h: 18 });
    expect(G.liveBox({ w: 52, h: 11 }, PILL, BAR, CAP)).toEqual({ w: 52, h: 11 });
    // …and from a wide measured rung (a toast, a busy label) back to the bar.
    expect(G.liveBox({ w: 240, h: 46 }, { w: 300, h: 46 }, BAR, CAP)).toEqual({ w: 240, h: 46 });
  });

  it('refuses what was not read on this ladder', () => {
    expect(G.liveBox({ w: 1, h: 1 }, BAR, PILL, CAP)).toBe(null);          // before layout
    expect(G.liveBox({ w: 397, h: 723 }, PILL, BAR, CAP)).toBe(null);      // the panel
    expect(G.liveBox({ w: 0, h: 46 }, BAR, PILL, CAP)).toBe(null);
    expect(G.liveBox(null, BAR, PILL, CAP)).toBe(null);
  });

  it('a side dock: the bar stands on end, so both axes have two ends', () => {
    const vbar = { w: BAR.h, h: BAR.w };   // 11x52
    expect(G.liveBox({ w: 60, h: 50 }, vbar, PILL, CAP)).toEqual({ w: 60, h: 50 });
    expect(G.liveBox({ w: 11, h: 52 }, PILL, vbar, CAP)).toEqual({ w: 11, h: 52 });
  });

  it('never past the window', () => {
    expect(G.liveBox({ w: 310, h: 46 }, { w: 320, h: 46 }, BAR, CAP)).toEqual({ w: 292, h: 46 });
  });
});

// ── the glass rides the box, where main asks for it ──────────────────────────
describe('surface-state reports the box frame by frame when the glass asks', () => {
  let calls, rafQ, box;
  const frame = () => { const q = rafQ.splice(0); for (const fn of q) fn(performance.now()); };

  beforeEach(() => {
    vi.useFakeTimers();   // the converge/hold timers stay parked; only rAF is driven
    document.body.className = '';
    document.body.innerHTML = `
      <div id="collapsedView"><div class="pill-wrap">
        <div class="pill surface is-bar collapsed" id="pill">
          <div class="region" id="regionIdle"></div>
          <div class="region" id="regionListening"></div>
          <div class="region" id="regionProcessing"></div>
          <div class="region" id="regionBusy"></div>
          <div class="region" id="regionError"></div>
          <div class="region" id="regionNotify"></div>
          <div class="bar-edge"></div>
        </div>
      </div></div>
      <div class="strip layer" id="strip"></div>`;
    box = { w: 52, h: 11 };
    const pill = document.getElementById('pill');
    Object.defineProperty(pill, 'offsetWidth', { get: () => box.w, configurable: true });
    Object.defineProperty(pill, 'offsetHeight', { get: () => box.h, configurable: true });
    calls = [];
    rafQ = [];
    window.requestAnimationFrame = (fn) => { rafQ.push(fn); return rafQ.length; };
    window.floatAPI = { reportRung: (rung, w, h, live) => calls.push({ rung, w, h, live: !!live }) };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    window.eval(SS);   // the real engine, as mini-strip.html loads it
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete window.QMSurface; delete window.floatAPI; delete window.requestAnimationFrame;
  });

  const live = () => calls.filter((c) => c.live);
  const PATH = [63.7, 74.5, 84.1, 92.5, 99.8, 105.9, 111, 115.2, 118.6, 121.3, 123.6, 125.4, 128, 130.2, 131.5, 132, 132, 132, 132];

  it('a declared rung is NOT tracked until main asks (macOS keeps its key frames)', () => {
    window.QMSurface.setState('pill');
    for (const w of PATH) { box = { w, h: 11 + (w - 52) * (35 / 80) }; frame(); }
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ rung: 'pill', live: false });
    expect(window.QMSurface.ladderLive).toBe(false);
  });

  it('asked, it reports every frame of the hover a frame ahead, then trues up and stops', () => {
    window.QMSurface.setLadderLive(true);
    window.QMSurface.setState('pill');
    const seen = [];
    for (const w of PATH) {
      box = { w, h: Math.round((11 + (w - 52) * (35 / 80)) * 10) / 10 };
      frame();
      seen.push({ ...box });
    }
    const L = live();
    expect(L.length).toBeGreaterThanOrEqual(15);
    // Each sample is this frame's box plus the step it just took (growing).
    // The first has no step to add; the rest lead by exactly the last delta.
    expect(L[0].w).toBe(seen[0].w);
    for (let i = 1; i < 15; i++) {
      const lead = seen[i].w - seen[i - 1].w;
      expect(L[i].w).toBeCloseTo(seen[i].w + lead, 5);
      expect(L[i].h).toBeCloseTo(seen[i].h + (seen[i].h - seen[i - 1].h), 5);
    }
    // Landed: three still frames, one true-up at the exact box, and no more.
    const last = L[L.length - 1];
    expect(last).toMatchObject({ rung: 'pill', w: 132, live: true });
    const n = calls.length;
    for (let i = 0; i < 6; i++) frame();
    expect(calls.length).toBe(n);
    expect(rafQ.length).toBe(0);
  });

  it('shrinking, it never leads — the lagging mask is already the larger one', () => {
    window.QMSurface.setLadderLive(true);
    window.QMSurface.setState('pill');
    box = { w: 132, h: 46 }; frame(); frame(); frame(); frame(); frame();
    calls.length = 0;
    window.QMSurface.setState('bar');
    const down = [120, 104, 88, 74, 63, 56, 53, 52, 52, 52, 52];
    const seen = [];
    for (const w of down) { box = { w, h: Math.round((11 + (w - 52) * (35 / 80)) * 10) / 10 }; frame(); seen.push({ ...box }); }
    const L = live();
    expect(L.length).toBeGreaterThanOrEqual(7);
    for (let i = 0; i < 7; i++) expect(L[i].w).toBe(seen[i].w);
  });

  it('the panel is the morph engines\' and is never tracked', () => {
    window.QMSurface.setLadderLive(true);
    window.QMSurface.setState('panel');
    box = { w: 300, h: 400 }; frame(); frame();
    expect(live().length).toBe(0);
  });
});

// ── main's half ──────────────────────────────────────────────────────────────
describe('main shapes the glass to the live box, on the engine that needs it', () => {
  it('asks only where the compositor cannot animate the corner, with every glass flag', () => {
    expect(WM).toMatch(/function _ladderLiveWanted\(\) \{[\s\S]*?animatesCornerRadius/);
    // Sent with each `strip-glass: true` (the collapsed path, the expand, the
    // repeat open), and cleared with it — a reloaded renderer gets both.
    expect((WM.match(/_sendWhenLoaded\(win, 'glass:ladder-live', [^)]*_ladderLiveWanted\(\)\)/g) || []).length).toBeGreaterThanOrEqual(3);
    const clear = WM.slice(WM.indexOf('function _clearGlassFlag('), WM.indexOf('function refreshPillGlass('));
    expect(clear).toMatch(/_sendWhenLoaded\(win, 'glass:ladder-live', false\)/);
    // …through the preload, to the engine.
    expect(read('preload-strip.js')).toMatch(/onGlassLadderLive: \(cb\) => ipcRenderer\.on\("glass:ladder-live"/);
    expect(read('src', 'strip', 'ipc-handlers.js')).toMatch(/onGlassLadderLive\?\.\(\(on\) => \{ try \{ window\.QMSurface\?\.setLadderLive\?\.\(on\);/);
  });

  it('a live sample of a declared rung is the shape, between the box it leaves and the rung it goes to', () => {
    const shape = WM.slice(WM.indexOf('function _collapsedGlassShape('), WM.indexOf('// ── THE STRIP\'S EDGE, DRAWN BY THE GLASS'));
    expect(shape).toMatch(/function _collapsedGlassShape\(bounds, opts\)/);
    // The band's far end is remembered when a (non-live) report changes the
    // rung: the glass's last box, lead off. Without it the collapse snapped.
    expect(shape).toMatch(/if \(!\(opts && opts\.live\) && r && r\.rung !== state\._liveRung\) \{/);
    expect(shape).toMatch(/state\._liveFrom = g \? \{ w: Math\.max\(0, g\.w - 2\), h: Math\.max\(0, g\.h - 2\) \} : null;/);
    expect(shape).toMatch(/state\._liveRung = r\.rung;/);
    // …and the pure, tested band decides (surfaceGeometry.liveBox above).
    expect(shape).toMatch(/if \(opts && opts\.live && known && !measured && r\.live\) \{/);
    expect(shape).toMatch(/const decl = surfaceGeometry\.shapeForRung\(rung, bounds, \{ anchor: _pillAnchor\(\) \}\);/);
    expect(shape).toMatch(/surfaceGeometry\.liveBox\(\{ w: r\.w, h: r\.h \}, state\._liveFrom \|\| decl, decl, \{ w: capW, h: capH \}\)/);
    expect(WM).not.toMatch(/_ladderLiveBand/);
    // The caller says whether the report was live.
    const glass = WM.slice(WM.indexOf('function _setCollapsedGlass('), WM.indexOf('function _applyCollapsedGlass('));
    expect(glass).toMatch(/_collapsedGlassShape\(boundsOverride \|\| win\.getBounds\(\), \{ live: !!\(opts && opts\.snapLive\) \}\)/);
    // Declared with the rest of the glass state.
    expect(read('lib', 'appState.js')).toMatch(/_liveFrom: null,/);
    expect(read('lib', 'appState.js')).toMatch(/_liveRung: null,/);
  });

  it('a live sample takes over from the stepper, and a settled hairline does not restart it', () => {
    const glass = WM.slice(WM.indexOf('function _setCollapsedGlass('), WM.indexOf('function _applyCollapsedGlass('));
    const snap = glass.slice(glass.indexOf('if (opts && opts.snapLive) {'), glass.indexOf('return !!(liveRes && liveRes.ok);'));
    expect(snap.indexOf('clearInterval(state._ladderStepTimer);')).toBeGreaterThan(-1);
    expect(snap.indexOf('clearInterval(state._ladderStepTimer);')).toBeLessThan(snap.indexOf('backdrop.setShape(win, shape)'));
    expect(glass).toMatch(/const _moved = \(k\) => Math\.abs\(_prev\[k\] - shape\[k\]\) > 1;/);
    expect(glass).toMatch(/&& \(_moved\('w'\) \|\| _moved\('h'\) \|\| _moved\('x'\) \|\| _moved\('y'\)\)/);
    // The stepper itself stays: it is the fallback for a renderer that never
    // heard the flag.
    expect(glass).toMatch(/_ladderStep\(win, _from, shape, _rungMs\)/);
  });
});
