'use strict';

/**
 * surfaceGeometry — the pure maths behind the pill ⇄ panel surface.
 *
 * NO `electron` IMPORT, NO MODULE STATE, NO I/O. Every function here is a pure
 * function of its arguments, which is the entire point: `lib/windowManager.js`
 * cannot be unit-tested (it needs BrowserWindow/screen at module load, so its
 * suite is source-shape assertions), and the shape maths is exactly the part
 * that is worth testing for real. CLAUDE.md asks for this split explicitly —
 * extract the pure core into a small module, unit-test it, and leave a
 * source-shape assertion for the wiring.
 *
 * ── WHY THIS EXISTS AT ALL ──────────────────────────────────────────────────
 * Today the morph animates the OS WINDOW's bounds: native acrylic paints the
 * whole window rect, so the window has to *be* the shape. `native/qm-backdrop`
 * removes that constraint — the backdrop is a composition visual with an
 * animatable rounded-rect clip, so the window can hold still and only the CLIP
 * moves. But the clip is expressed in WINDOW-relative coordinates, whereas
 * every rect windowManager computes (`_barRect`, `_surfaceRect`,
 * `_panelBoundsFromPill`) is in SCREEN coordinates. `toWindowSpace()` is that
 * conversion, and `shapeForRung()` produces the same screen rects the existing
 * ladder produces, so the two engines can be compared frame for frame.
 *
 * ── UNITS ───────────────────────────────────────────────────────────────────
 * Everything here is in DIPs — the units Electron's getBounds() and CSS use,
 * and the default `units: 'logical'` of qm-backdrop's setShape/animateShape.
 * Nothing here knows about DPI; the native layer applies the live scale.
 *
 * ── RECT SHAPES ─────────────────────────────────────────────────────────────
 * Inputs accept EITHER Electron's `{ x, y, width, height }` or the native
 * module's `{ x, y, w, h }`; outputs are always `{ x, y, w, h }`, because the
 * consumer is `bd.setShape()/bd.animateShape()`. Mixing the two silently (a
 * `width` read as `undefined`) is the kind of bug that shows up as "the glass
 * is a 0-wide sliver", so the reader below is deliberate rather than incidental.
 */

// ── the size ladder ─────────────────────────────────────────────────────────
//
// These MUST stay in lockstep with three other places, all of which were read
// to write them and none of which can import this file:
//   · css/surface-morph.css   `.surface.is-*` — the CSS ladder that actually
//     paints today (bar 46x7; pill, dictation, command, processing and error
//     all one 132x46 capsule;
//     panel 100vw x calc(100vh - 8px), radius 999px collapsed / 24px panel).
//   · lib/windowManager.js    `_barRect()` (46x7, pad 8) and `_surfaceRect()`
//     (the live rung, clamped to the pill window, same bottom-centring).
//   · src/surface-state.js    the rung names reported over the `pill-rung` IPC.
//
// If the CSS ladder changes and this does not, the glass and the content drift
// apart — see `inflate()` for why that direction of drift matters.
const RUNGS = Object.freeze({
  bar:        { w: 52,  h: 11 },
  // The hovered pill is the SAME 132x46 as every state it leads to (the CSS
  // ladder's `.is-pill` note): "can we standardize it?" A click changes what
  // is in the capsule, never its size.
  pill:       { w: 132, h: 46 },
  dictation:  { w: 132, h: 46 },
  command:    { w: 132, h: 46 },
  // FIXED at the dictation width, by request: the "Polishing…" pill is the same
  // capsule as the active recording pill (132x46), not a label-measured rung
  // that grows to its text. It carries only "Polishing…"/"Transcribing…", both
  // of which fit — so it is off MEASURED_RUNGS below and this 132 is the real
  // width, not a fallback. (The model narration that must grow — "Using Gemini
  // Pro…" — is a BUSY label and stays measured.)
  processing: { w: 132, h: 46 },
  // BUSY has no declared width in CSS — surface-state.js sets it inline per
  // phase label (paintBusyWidth). Callers pass the measured width via
  // `opts.w`; the 132 here is only the resting fallback (the CSS floor too).
  busy:       { w: 132, h: 46 },
  // NOTIFY — the pill-hosted toast (`.pill.is-notify`, radius 999px like every
  // other collapsed rung). Sized entirely by lib/pillNotify.js from the card's
  // own text, in BOTH axes, so 150x46 here is only the unmeasured fallback.
  //
  // It has to be ON the ladder even though nothing reads its declared size: a
  // rung the ladder does not recognise has its measurements thrown away with
  // its name (see _collapsedGlassShape), and a toast whose glass fell back to
  // the 46x7 bar would be a sentence of text on bare desktop.
  notify:     { w: 150, h: 46 },
  // ERROR — the 2.4s glyph. It was MISSING here, and this table's own note
  // above says what that costs: "a rung the ladder does not recognise has its
  // measurements thrown away with its name". So `shapeForRung('error')` fell
  // through to `RUNGS.bar` and clipped the glass to a 46x7 sliver while the DOM
  // painted a 135x44 capsule — an unglassed ghost with the × floating in it,
  // which is exactly what the field screenshot shows.
  error:      { w: 132, h: 46 },
});

/**
 * THE JS-SIZED RUNGS — the ones whose width comes from measured content rather
 * than from a declared box.
 *
 * This was the string `rung === 'busy' || rung === 'notify'`, written out three
 * times in two files (windowManager's shape maths, its clipping warning, and
 * ipc/pill's rung mirror) and implied by a fourth (surface-state's "leave the
 * inline width" exception). Adding a third measured rung meant finding all four
 * — and a rung that main measures but does not MIRROR silently freezes the
 * glass capsule at the first label's width, which is a bug this codebase has
 * already shipped twice.
 *
 *   busy       phase narration, sized to the phase label
 *   notify     a toast, sized to its own sentence
 *   processing dictation/transcription, sized to "Polishing…"
 *
 * A rung in here MUST also drop its declared `width` in surface-morph.css and
 * be excluded from surface-state.js's inline-size clear, or the two halves
 * disagree about who owns the box. `RUNGS` above still carries a size for each
 * one: that is the fallback for a report that arrives with no measurement.
 */
const MEASURED_RUNGS = Object.freeze(['busy', 'notify']);
const isMeasuredRung = (rung) => MEASURED_RUNGS.indexOf(rung) >= 0;

/**
 * …AND ONLY ONE OF THEM IS MEASURED IN BOTH AXES.
 *
 * `busy` and `processing` are 46 tall by CSS and carry ONE line; only `notify`
 * grows vertically, and only when its sentence wraps. That distinction is not
 * cosmetic — it is what makes the height report trustworthy:
 *
 * `surface-state` clears the inline HEIGHT for busy/processing (the class owns
 * it) and keeps only the inline width, so `reportSize` falls back to
 * `offsetHeight` for the height — which mid-transition is the box it is easing
 * OUT of. The field log shows it plainly:
 *
 *     discarding implausible processing measurement 186x7
 *
 * 186 is the correct width; 7 is the BAR's height, still animating. Reading the
 * height for these rungs at all is asking a question whose answer is known from
 * the ladder, and throwing away a good width because of a stale height is worse
 * than not asking.
 */
const measuresHeight = (rung) => rung === 'notify';

/**
 * `#collapsedView { padding-bottom: 8px }`.
 *
 * The surface is bottom-anchored inside the pill window with 8px of padding
 * below it, so the bar's true on-screen rect sits 8px ABOVE the window's bottom
 * edge — which is why `_barRect()` subtracts it. Dropping the pad to share the
 * panel's bottom edge trades 8px of slow drift for an 8px JUMP at the hand-off
 * between the morphing window and the resting pill window, and the jump is far
 * more visible. Keep it.
 */
const COLLAPSED_PAD = 8;

// ── THE ANCHOR ───────────────────────────────────────────────────────────────
//
// Where the pill LIVES on screen, and therefore where every derived shape hangs
// from: the bar/pill's spot inside its window, the panel the strip blooms into,
// the morph stage, every key frame's position, and the renderer's pinned layer.
// One value, eight legal combinations (centre+middle is not a screen edge):
//
//     {h: 'left'|'center'|'right', v: 'top'|'middle'|'bottom'}
//
// Expressed as FRACTIONS (fx, fy) of a rect: the anchor point of rect R is
// (R.x + fx·R.w, R.y + fy·R.h). Everything below places rects so their anchor
// points coincide — which is precisely what the old code did for the one
// hard-wired case (fx = 0.5, fy = 1: bottom-centre). The default reproduces the
// old numbers EXACTLY; the other seven are the same maths pointed elsewhere.
const ANCHOR_H = Object.freeze({ left: 0, center: 0.5, right: 1 });
const ANCHOR_V = Object.freeze({ top: 0, middle: 0.5, bottom: 1 });
const DEFAULT_ANCHOR = Object.freeze({ h: 'center', v: 'bottom' });

/** Normalise an anchor object to fractions; anything malformed is the default. */
function anchorFrac(anchor) {
  const a = anchor && typeof anchor === 'object' ? anchor : DEFAULT_ANCHOR;
  const fx = ANCHOR_H[a.h] !== undefined ? ANCHOR_H[a.h] : ANCHOR_H[DEFAULT_ANCHOR.h];
  const fy = ANCHOR_V[a.v] !== undefined ? ANCHOR_V[a.v] : ANCHOR_V[DEFAULT_ANCHOR.v];
  return { fx, fy };
}

/** The anchor POINT of a rect, in the rect's own coordinate space. */
function anchorPoint(rect, anchor) {
  const r = readRect(rect);
  const { fx, fy } = anchorFrac(anchor);
  return { x: r.x + fx * r.w, y: r.y + fy * r.h };
}

/**
 * The pill's ORIENTATION at an anchor. At the two side-centre anchors
 * (middle-left / middle-right) the resting bar and the hover pill stand
 * VERTICAL — a horizontal capsule floating beside a screen edge reads as lost,
 * a vertical one reads as docked to it. Corners stay horizontal (they hug the
 * top/bottom edge, where horizontal reads right). TEXT-BEARING rungs (busy,
 * processing, notify — the ones that carry a label or a toast) stay horizontal
 * at every anchor — sideways text is not a design, it is a bug — growing
 * inward off the anchored edge instead.
 */
function anchorOrientation(anchor) {
  const a = anchor && typeof anchor === 'object' ? anchor : DEFAULT_ANCHOR;
  return (a.v === 'middle' && (a.h === 'left' || a.h === 'right')) ? 'vertical' : 'horizontal';
}

/** The rungs that ROTATE with a vertical anchor — ONLY the resting bar.
 *
 *  A side dock is vertical when it is ASLEEP and horizontal the moment it does
 *  anything. At rest the app is a thin 7x46 line against the screen edge, like
 *  a bookmark; hover it, dictate, or run a command and it opens out of that
 *  edge as the normal horizontal capsule — the same shape it has at every other
 *  anchor, so its controls sit where the muscle memory expects and its labels
 *  read left-to-right.
 *
 *  Everything else is therefore 46 tall, whatever the anchor. That is what
 *  makes every transition on this ladder a pure WIDTH ease (7x46 → 132x46,
 *  and on to a label's width): the sliver widening out of the edge and back, never an
 *  orientation flip that has to be cut. See surface-state's TALL/WIDE rule and
 *  _setCollapsedGlass's flip test — both are still in place, and both are
 *  correctly inert while this list has one member. */
const VERTICAL_RUNGS = Object.freeze(['bar']);

/** CSS `border-radius` per rung: 999px reads as a stadium at every collapsed
 *  size once clamped; the panel's own radius is 24px (surface-morph.css). */
const RUNG_RADIUS = Object.freeze({
  bar: 999, pill: 999, dictation: 999, command: 999, processing: 999, busy: 999,
  notify: 999,
  panel: 24,
});

// ── helpers ─────────────────────────────────────────────────────────────────

const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);
const atLeast0 = (v) => (v > 0 ? v : 0);

/** Read a rect written either Electron-style ({width,height}) or native-style
 *  ({w,h}). Missing fields read as 0 rather than NaN, so one bad field cannot
 *  poison every downstream number. */
function readRect(r) {
  const o = r && typeof r === 'object' ? r : {};
  return {
    x: num(o.x),
    y: num(o.y),
    w: num(o.w !== undefined ? o.w : o.width),
    h: num(o.h !== undefined ? o.h : o.height),
  };
}

// ── exports ─────────────────────────────────────────────────────────────────

/**
 * Convert a SCREEN rect into coordinates relative to a window's top-left.
 *
 * qm-backdrop's clip lives in the window's client space, but every rect the
 * app already computes is in screen space (and on Windows a display left of or
 * above the primary one has a NEGATIVE origin, so both operands can be
 * negative). Plain subtraction handles that correctly — the reason this is a
 * named function rather than three inline subtractions is the clamp:
 *
 * A negative x/y/w/h is not a smaller shape, it is an INVALID one. The native
 * `RectangleClip` takes left/top/right/bottom, so a negative width flips the
 * rect inside out and the clip collapses — the backdrop vanishes and looks
 * exactly like the addon failing to load. Clamping to 0 degrades to "nothing
 * visible in that axis" instead, which is at least honest.
 *
 * NOTE: this does NOT clamp to the window's extent. A rect that pokes out of
 * the window is legal (the native side clips it), and clamping it here would
 * silently hide a genuine placement bug.
 *
 * @param {{x,y,width|w,height|h}} screenRect
 * @param {{x,y,width|w,height|h}} winBounds
 * @returns {{x:number,y:number,w:number,h:number}}
 */
function toWindowSpace(screenRect, winBounds) {
  const r = readRect(screenRect);
  const b = readRect(winBounds);
  return {
    x: atLeast0(r.x - b.x),
    y: atLeast0(r.y - b.y),
    w: atLeast0(r.w),
    h: atLeast0(r.h),
  };
}

/**
 * The bottom-centred SCREEN rect for a size rung, mirroring
 * `windowManager._surfaceRect()` / `_barRect()` exactly.
 *
 * The surface is centred horizontally in the pill window and pinned to its
 * bottom edge less `pad`. Both are ROUNDED, because a half-pixel here becomes a
 * shimmering edge once the shape animates.
 *
 * Unknown rungs — and `'panel'` — fall back to the BAR, which is what
 * `_surfaceRect()` does: the panel's box is the strip window itself
 * (`_panelBoundsFromPill`), not a rung of the collapsed ladder, and the bar is
 * also the genuinely-resting case when no rung has been reported yet.
 *
 * The result is clamped to the pill window: a rung wider than the window it
 * lives in would push the shape outside the client area, where the clip cannot
 * paint it anyway.
 *
 * @param {string} rung  bar|pill|dictation|command|processing|busy|panel
 * @param {{x,y,width|w,height|h}} pillRect  the FULL pill window rect (screen)
 * @param {{w?:number,h?:number,pad?:number}} [opts]  measured overrides — `w`
 *        is how the busy pill reports its per-phase width.
 * @returns {{x:number,y:number,w:number,h:number}}
 */
function shapeForRung(rung, pillRect, opts) {
  const p = readRect(pillRect);
  const o = opts && typeof opts === 'object' ? opts : {};
  const base = RUNGS[rung] || RUNGS.bar;

  const pad = Number.isFinite(o.pad) ? o.pad : COLLAPSED_PAD;
  // At a VERTICAL anchor (middle-left/right) the geometry-only rungs stand on
  // end: the ladder's declared box is swapped. Measured overrides (a busy
  // label's width, a toast's box) are text and always land as reported —
  // horizontal — whatever the anchor.
  const rot = anchorOrientation(o.anchor) === 'vertical' && VERTICAL_RUNGS.indexOf(rung) >= 0;
  const baseW = rot ? base.h : base.w;
  const baseH = rot ? base.w : base.h;
  const wantW = Number.isFinite(o.w) && o.w > 0 ? o.w : baseW;
  const wantH = Number.isFinite(o.h) && o.h > 0 ? o.h : baseH;

  const w = Math.min(Math.round(wantW), Math.round(p.w));
  const h = Math.min(Math.round(wantH), Math.round(p.h));
  // Anchored inside the window: the pad hugs the ANCHORED edge(s), a centred
  // axis is centred. The default (centre, bottom) is the historical
  // bottom-centred-8px-up placement, digit for digit.
  const { fx, fy } = anchorFrac(o.anchor);
  const place = (span, size, f) => (
    f === 0 ? pad : f === 1 ? span - pad - size : (span - size) / 2
  );
  return {
    x: Math.round(p.x + place(p.w, w, fx)),
    y: Math.round(p.y + place(p.h, h, fy)),
    w: atLeast0(w),
    h: atLeast0(h),
  };
}

/**
 * The radius to hand the compositor for a rung at a given size.
 *
 * Same ceiling rule as CSS `border-radius` and as the native module: a radius
 * larger than `min(w,h)/2` does nothing, so 999px on a 46x7 bar is really 3.5px.
 * Clamping HERE rather than relying on the native clamp means the number in a
 * log line is the number that painted — the spike lost time to "why does 200
 * look like 120".
 *
 * `rung` may also be a plain number, meaning "this radius, clamped".
 *
 * @param {string|number} rung
 * @param {number} w
 * @param {number} h
 * @returns {number}
 */
function radiusFor(rung, w, h) {
  const want = Number.isFinite(rung)
    ? rung
    : (RUNG_RADIUS[rung] !== undefined ? RUNG_RADIUS[rung] : RUNG_RADIUS.pill);
  const ceiling = Math.min(num(w), num(h)) / 2;
  return atLeast0(Math.min(num(want), ceiling));
}

/**
 * Grow a rect by `px` on every side (negative shrinks it).
 *
 * ── WHY THIS EXISTS: the glass must LEAD the content ─────────────────────────
 * The backdrop clip and the CSS box are driven by two different animators — one
 * on the DWM compositor thread, one in Blink — on the same curve but not the
 * same clock. They WILL disagree by a pixel or so mid-morph, and the two
 * directions of disagreement are not symmetric:
 *
 *   glass slightly LARGER than the content  → a hairline of extra acrylic just
 *     outside the panel edge. It reads as a deliberate frosted rim, and it is
 *     the look every native Windows surface already has.
 *
 *   content slightly LARGER than the glass  → the outermost pixels of the strip
 *     (text, borders, the composer's edge) are painted onto the BARE DESKTOP,
 *     with whatever happens to be behind the window showing through. That is
 *     not a subtle artefact; it flickers, and on a light wallpaper white text
 *     on white desktop simply disappears.
 *
 * So the shape sent to the backdrop is inflated by ~1px relative to the CSS
 * box: the cheap failure mode is chosen on purpose. This is a one-line function
 * so that the reasoning has somewhere to live and so the fudge is never a bare
 * `+1` buried in a call site that a later reader "cleans up".
 *
 * Width/height clamp at 0 — deflating past nothing yields an empty rect, not an
 * inside-out one.
 *
 * @param {{x,y,width|w,height|h}} rect
 * @param {number} px
 * @returns {{x:number,y:number,w:number,h:number}}
 */
function inflate(rect, px) {
  const r = readRect(rect);
  const d = num(px);
  return {
    x: r.x - d,
    y: r.y - d,
    w: atLeast0(r.w + 2 * d),
    h: atLeast0(r.h + 2 * d),
  };
}

// ════════════════════════════════════════════════════════════════════════════
// MERCURY — the pill ⇄ panel character, on the composition path
// ════════════════════════════════════════════════════════════════════════════
//
// ── WHAT MERCURY IS ─────────────────────────────────────────────────────────
// Five key frames over 620ms: the box NECKS into a tall narrow column, CLIMBS,
// FLOODS 4% past the target, and SETTLES. It is a shape with something in the
// middle, which is the whole reason it cannot be a CSS transition or a two-key-
// frame `animateShape` — both can only describe a start and an end.
//
// ── WHY THE MATHS IS HERE AND NOT IN windowManager.js ───────────────────────
// Two animators have to walk this curve in lockstep: the DWM compositor (the
// backdrop's RectangleClip, via `native/qm-backdrop`) and Blink (a `clip-path`
// WAAPI animation on `.surface`). If they are derived independently they WILL
// drift, and drift in one direction paints strip text onto the bare desktop.
// So the numbers are computed ONCE, here, and both engines are handed the same
// resolved list — `glass` to the compositor, `css` to the renderer. This module
// is pure and executed for real by the test suite; windowManager.js is not (it
// needs BrowserWindow/screen at module load), which is exactly the split
// CLAUDE.md asks for.
//
// ── THE STAGE ───────────────────────────────────────────────────────────────
// The composition clip is WINDOW-RELATIVE and cannot paint outside the client
// rect, and Mercury's silhouette is not monotonic: it necks NARROWER than the
// pill and TALLER than it, then floods PAST the target. So the OS window is
// sized ONCE, to a rect that contains every key frame — the STAGE — and is not
// touched again until the morph settles. That is the inverse of the old model,
// where the window *was* the shape and was resized 25-38 times per morph.
//
// ── WHY A COLLAPSE PLAYS THE TIMELINE BACKWARDS ─────────────────────────────
// Run the table forwards from the panel and the neck is `panelH × 2.40` —
// 1440px for a 600px strip, 400px off the top of a 1080p screen. Evaluating it
// from the PILL end and mirroring the timeline (t → 1−t) keeps the neck at
// `pillH × 2.40 ≈ 110px` in both directions, makes the stage IDENTICAL for
// expand and collapse (so an interrupt needs no `setBounds` at all), and reads
// correctly: the panel drains into the column, the column collapses into the
// pill.

/** ~1px of glass lead. See `inflate()` for why the glass is biased LARGER. */
const GLASS_LEAD = 1;

/** cubic-bezier(.30, .88, .28, 1) — a premium ease-out: prompt pickup, then a
 *  long soft-landing tail. NO y > 1: the box reaches the panel and STOPS, it
 *  never floods past it, so the "settle" is the easing decelerating to rest —
 *  not a geometric bounce. A bounce would move the glass edge WHILE the content
 *  fades in over it, which is the exact jitter this rewrite removes. Staying
 *  y ≤ 1 also means Windows Composition never clamps it. */
const MERCURY_EASING = Object.freeze([0.30, 0.88, 0.28, 1]);

const MERCURY = Object.freeze({
  ms: 520,
  easing: MERCURY_EASING,
  /** The SAME curve, spelled the way CSS spells it — RENDERED from the array
   *  rather than typed a second time, because two spellings of one curve is
   *  exactly the drift this module exists to prevent. */
  cssEasing: `cubic-bezier(${MERCURY_EASING.join(', ')})`,
  /** An interrupt re-runs a SHORTENED Mercury — the eye has already been shown
   *  the beginning of the character, and replaying it at full length reads as
   *  the app ignoring the second click. */
  resumeMs: 340,
});

/**
 * The character, as multipliers. The table always runs SMALL → BIG (see the
 * collapse note above), so `wOf: 'from'` means "of the pill end" and
 * `wOf: 'to'` means "of the panel end", whichever direction the morph runs.
 *
 * `approach: true` marks the two frames that take the box AWAY from the target
 * before bringing it back — the neck and the climb. Both are dropped together
 * on an interrupt (`skipApproach`): a re-expand caught 40% into a collapse is
 * already a near-panel-sized box, and re-running either would pinch it back to
 * 44% (the neck) or 70% (the climb) of its own width before opening. What is
 * left is the flood and the settle, which is the right character for a change
 * of mind: surge to the target, overshoot slightly, settle.
 *
 * `easing` is the COMPOSITION easing: it governs the segment ENDING at this key
 * frame (qm-backdrop README gotcha 15). CSS is shifted by one and that shift is
 * applied in `mercuryKeyframes` — do not do it again at a call site.
 */
const MERCURY_STEPS = Object.freeze([
  Object.freeze({ at: 0.00, wOf: 'from', wk: 1.00, hOf: 'from', hk: 1.00, radius: 'from' }),
  // BLOOM — width and height open TOGETHER, in ONE segment. There is NO neck
  // (the box is never narrower than the pill or taller than the panel), and —
  // just as deliberately — NO mid key frame. The easing applies PER SEGMENT
  // (each key frame's inbound segment replays the whole curve), so a strong
  // ease-out over TWO moving segments read as surge → stall → surge: measured
  // on screen as two distinct motion bursts separated by a ~100ms dead stall —
  // the "double expansion". One moving segment = one continuous curve, velocity
  // strictly decelerating from first frame to the landing. The liquid feel
  // comes from the radius riding the same single segment (stadium → 24px), not
  // from a mid shape the box would have to stall at.
  //
  // REACH THE PANEL AND HOLD — no overshoot. The box lands on the exact panel
  // rect at 0.80 and SITS there (identical frame at 1.0). Content reveals at
  // THIS point — the first instant the box contains it — onto a motionless
  // surface. No moving edge behind static text = no jitter.
  Object.freeze({ at: 0.80, wOf: 'to', wk: 1.00, hOf: 'to', hk: 1.00, radius: 'to' }),
  Object.freeze({ at: 1.00, wOf: 'to', wk: 1.00, hOf: 'to', hk: 1.00, radius: 'to' }),
]);

// ── SWELL — the artifact's daily-driver, character #06 ───────────────────────
//
// "Mercury with the drama removed. One gentle bulge past the target and a soft
// settle." The reference's own note: *"If you want Mercury as the everyday
// motion, ship this. Same vocabulary at a third of the amplitude — it survives
// being seen fifty times a day, which Mercury will not."*
//
// The difference that MATTERS here is the gather: 82% width × 150% height, not
// Mercury's 44% × 240%. A box that stays 82% as wide as it gathers never
// becomes a thin column, so it reaches near-panel width MUCH earlier — which
// means the content can be present for far more of the morph instead of waiting
// out a long empty-glass neck. That is the exact "glass moves, then content
// appears" complaint, answered by the shape rather than by reveal-timing tricks.
// 500ms, and an easing with no overshoot (Windows never clamps it).
const SWELL_STEPS = Object.freeze([
  Object.freeze({ at: 0.00, wOf: 'from', wk: 1.00, hOf: 'from', hk: 1.00, radius: 'from' }),
  Object.freeze({ at: 0.22, wOf: 'from', wk: 0.82, hOf: 'from', hk: 1.50, radius: 'stadium', approach: true }),
  Object.freeze({ at: 0.72, wOf: 'to',   wk: 1.03, hOf: 'to',   hk: 1.04, radius: 'to+5' }),
  Object.freeze({ at: 1.00, wOf: 'to',   wk: 1.00, hOf: 'to',   hk: 1.00, radius: 'to' }),
]);

// ── GLIDE — the default. Clean, fast, no drama. ──────────────────────────────
//
// Mercury and Swell are the artifact's SHOWCASE characters: they look great in
// a tiny isolated demo and do not translate to a real app, where the glass is a
// separate native layer behind a heavy live UI. Their whole idea is a deforming
// neck the box passes THROUGH — narrower/taller than either end — and on the
// real surface that reads as the glass doing something the content can't follow.
//
// Glide keeps only the ONE bit of life that actually reads: a small overshoot
// past the target, then a settle. No neck, no gather — the box never becomes a
// shape narrower or taller than its endpoints, so there is nothing for the
// content to disagree with. It grows confidently to ~5% past the panel by 60%
// of the timeline (which also lets the content reveal EARLY — the box contains
// it well before the end) and eases onto the exact rect. 360ms: fast enough
// that the unavoidable "glass first, content second" seam of a two-layer design
// is over before the eye can pick it apart. The easing is a premium ease-out
// with no y>1, so Windows Composition never clamps it.
const GLIDE_STEPS = Object.freeze([
  Object.freeze({ at: 0.00, wOf: 'from', wk: 1.00, hOf: 'from', hk: 1.00, radius: 'from' }),
  // REACH THE PANEL EARLY, THEN HOLD. No overshoot at all — an overshoot means
  // the box shrinks BACK onto the panel while the content is already fading in
  // over it, and that edge motion behind static text is exactly the jitter.
  // Instead the box grows to the panel by 70% of the timeline and then SITS
  // there (identical key frame at 1.0), so by the time the content reveals — at
  // this same point, the first instant the box contains it — the box is
  // completely still. The content then fades onto a motionless surface: nothing
  // for the eye to catch. The 30% "hold" costs nothing; the ease-out has already
  // spent almost all the distance by 70% anyway.
  Object.freeze({ at: 0.70, wOf: 'to',   wk: 1.00, hOf: 'to',   hk: 1.00, radius: 'to' }),
  Object.freeze({ at: 1.00, wOf: 'to',   wk: 1.00, hOf: 'to',   hk: 1.00, radius: 'to' }),
]);

// The selectable character set. GLIDE is the default and what ships; Mercury and
// Swell are the showier alternates. windowManager reads QM_MORPH and passes the
// name in — the pure module stays free of env/state, it just looks the name up.
const DEFAULT_CHARACTER = 'mercury';
const CHARACTERS = Object.freeze({
  glide:   Object.freeze({ steps: GLIDE_STEPS,   ms: 360, easing: Object.freeze([0.22, 1, 0.36, 1]), resumeMs: 240 }),
  // `collapseEasing`: the curve for the MIRRORED (collapse) timeline. The exact
  // time-mirror of a strong ease-out is an extreme ease-IN ([0.72, 0, 0.7, 0.12]
  // — 94% of the motion crammed into the segment's tail), which on screen is
  // "glass sits still, then lurches": half of the measured double-collapse. A
  // close should FEEL like the open — prompt start, soft landing — so the
  // collapse plays the authored ease-out too. Geometry still mirrors (the hold
  // now leads: content fades out over a static panel BEFORE motion starts), so
  // the reveal contract is untouched.
  mercury: Object.freeze({ steps: MERCURY_STEPS, ms: 520, easing: MERCURY_EASING, collapseEasing: MERCURY_EASING, resumeMs: 340 }),
  swell:   Object.freeze({ steps: SWELL_STEPS,   ms: 500, easing: Object.freeze([0.28, 0.96, 0.26, 1]), resumeMs: 320 }),
});
const CHARACTER_NAMES = Object.freeze(Object.keys(CHARACTERS));
const characterFor = (name) => CHARACTERS[name] || CHARACTERS[DEFAULT_CHARACTER];

const _r2 = (v) => Math.round(num(v) * 100) / 100;
const _r4 = (v) => Math.round(num(v) * 10000) / 10000;
const _clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

/** CSS keyword easings, as bezier control points. */
const EASING_POINTS = Object.freeze({
  linear:        Object.freeze([0, 0, 1, 1]),
  ease:          Object.freeze([0.25, 0.1, 0.25, 1]),
  'ease-in':     Object.freeze([0.42, 0, 1, 1]),
  'ease-out':    Object.freeze([0, 0, 0.58, 1]),
  'ease-in-out': Object.freeze([0.42, 0, 0.58, 1]),
});

/** Reversing a keyword flips its direction; reversing a bezier reflects it
 *  through (0.5, 0.5). Needed because a mirrored timeline plays every segment
 *  backwards, and an `ease-in` played backwards is an `ease-out`. */
const REVERSE_KEYWORD = Object.freeze({
  linear: 'linear', ease: 'ease',
  'ease-in': 'ease-out', 'ease-out': 'ease-in', 'ease-in-out': 'ease-in-out',
});

function reverseEasing(e) {
  if (typeof e === 'string') return REVERSE_KEYWORD[e] || e;
  if (Array.isArray(e) && e.length >= 4) {
    const m = [_r4(1 - e[2]), _r4(1 - e[3]), _r4(1 - e[0]), _r4(1 - e[1])];
    // A MIRRORED CURVE THAT LEAVES THE VALUE AXIS MOVES THE SHAPE BACKWARDS.
    //
    // Mercury's curve overshoots on purpose (y1 = 1.3: shoot past the target,
    // settle back). Its exact mirror is [0.5, 0, 0.66, -0.3], and a NEGATIVE y
    // means the opposite thing: for the first HALF of the segment the value goes
    // the WRONG WAY before heading for the target.
    //
    //   t     0.1    0.2    0.3    0.4    0.5
    //   y   -0.004 -0.013 -0.025 -0.030 -0.015
    //
    // On a collapse that lands on THREE consecutive segments, so the shape backs
    // up and catches up three times — read in the field as the close being
    // "wonky" and "not as smooth as the artifact".
    //
    // It is the correct time-reverse, and that is exactly the problem: the
    // GEOMETRY table already carries the direction (the collapse opens with a 4%
    // anticipation bulge, the mirror of the flood). Mirroring the curve as well
    // gives the move TWO anticipations where the authored character has one.
    //
    // So a mirror is used only while it stays inside [0,1]; otherwise the
    // authored curve is kept. Keywords still mirror properly (ease-in ↔
    // ease-out) — they cannot leave the axis.
    const inRange = m[1] >= 0 && m[1] <= 1 && m[3] >= 0 && m[3] <= 1;
    return inRange ? m : e.slice(0, 4).map(_r4);
  }
  return e;
}

/** `[x1,y1,x2,y2]` → `cubic-bezier(...)`; a keyword passes through. */
function cssEasing(e) {
  if (typeof e === 'string') return e;
  if (Array.isArray(e) && e.length >= 4) return `cubic-bezier(${e[0]}, ${e[1]}, ${e[2]}, ${e[3]})`;
  return MERCURY.cssEasing;
}

/**
 * Solve a cubic-bezier timing function for y at progress x.
 *
 * Same Newton-Raphson shape as windowManager's `_ease`, generalised to any
 * control points — this one has to evaluate the neck's `ease-in` as well as the
 * Mercury curve, and it must tolerate the y > 1 overshoot control point without
 * clamping (clamping is precisely what would flatten the flood).
 */
function bezierY(points, x) {
  const p = Array.isArray(points) && points.length >= 4
    ? points
    : (EASING_POINTS[points] || MERCURY.easing);
  const [x1, y1, x2, y2] = p;
  const t = _clamp(num(x), 0, 1);
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const fx = (u) => ((ax * u + bx) * u + cx) * u;
  const dfx = (u) => (3 * ax * u + 2 * bx) * u + cx;
  let u = t;
  for (let i = 0; i < 6; i++) {
    const d = fx(u) - t;
    const g = dfx(u);
    if (Math.abs(d) < 1e-5 || Math.abs(g) < 1e-6) break;
    u -= d / g;
  }
  return ((ay * u + by) * u + cy) * u;
}

/** The widest and tallest any key frame gets, from the table itself — so the
 *  stage and the frames can never disagree about how big Mercury gets. */
function _extent(small, big, steps) {
  // Sized for the ACTUAL character that will run — a stage built for Mercury's
  // 1.04 flood is 1px too narrow for Glide's 1.05, and the clip pokes out. The
  // caller passes the character's own step table (windowManager knows it; a
  // test passes it explicitly); default to the shipped character.
  const table = Array.isArray(steps) && steps.length ? steps : CHARACTERS[DEFAULT_CHARACTER].steps;
  let w = 0, h = 0;
  for (const s of table) {
    w = Math.max(w, (s.wOf === 'from' ? small.w : big.w) * s.wk);
    h = Math.max(h, (s.hOf === 'from' ? small.h : big.h) * s.hk);
  }
  return { w, h };
}

/**
 * The STAGE: the one window rect that contains every Mercury key frame.
 *
 * ORDER-INDEPENDENT BY CONSTRUCTION — it picks the smaller-area rect as the
 * pill end regardless of which argument it arrived in, so an expand and the
 * collapse that undoes it produce the same stage and an interrupt can reuse it
 * without touching the window's bounds.
 *
 * ANCHORED TO THE BIG END'S CENTRE AND BOTTOM. The renderer pins the panel at
 * `left: 50%; bottom: 0` inside the surface, and the surface IS the stage — so
 * a stage centred anywhere other than the panel's own centre would displace the
 * content by half the difference. Where the two bottoms genuinely differ (a
 * strip the user dragged elsewhere, collapsing back into the pill) the stage
 * takes the lower of them and reports the shortfall as `lift`, which the
 * renderer applies as a transform.
 *
 * NO BOTTOM LEAD, deliberately. The bottom edge is the one edge that is
 * stationary in both engines (`_barRect`'s pad-8 invariant and
 * `_panelBoundsFromPill`'s `pillBottom - h`), so it has no drift to hide — and
 * a lead there would push the stage 1px below the shared edge and put the
 * layer's `bottom: 0` anchor 1px off.
 *
 * @param {{x,y,width|w,height|h}} a  one end of the morph (either order)
 * @param {{x,y,width|w,height|h}} b  the other end
 * @param {{x,y,width|w,height|h}} [workArea]  the display's work area — the
 *        stage is clamped into it, and the key frames are then resolved against
 *        the CLAMPED stage, never the reverse.
 * @param {{lead?:number}} [opts]
 * @returns {{x:number,y:number,width:number,height:number,lift:{x:number,y:number}}}
 */
function morphStageRect(a, b, workArea, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const lead = Number.isFinite(o.lead) ? o.lead : GLASS_LEAD;
  const ra = readRect(a), rb = readRect(b);
  const aFirst = ra.w * ra.h <= rb.w * rb.h;
  const small = aFirst ? ra : rb;
  const big = aFirst ? rb : ra;
  // The stage must contain the character that will actually run. `o.character`
  // names it (windowManager passes the resolved one); default is the shipped
  // character. Passing the wrong table under-sizes the stage and the clip pokes.
  const ext = _extent(small, big, characterFor(o.character).steps);

  // ANCHOR-POINT SPACE. Every key frame is placed by the lerped anchor point
  // (ax − fx·w, ay − fy·h) — see mercuryKeyframes — so the stage is the box
  // containing a rect as large as `ext` placed anywhere between the two ends'
  // anchor points. For the default (centre, bottom) this reproduces the old
  // centre-x/bottom formula digit for digit in every ordinary morph.
  const { fx, fy } = anchorFrac(o.anchor);
  const aS = { x: small.x + fx * small.w, y: small.y + fy * small.h };
  const aB = { x: big.x + fx * big.w, y: big.y + fy * big.h };
  const left = Math.min(aS.x, aB.x) - fx * ext.w;
  const right = Math.max(aS.x, aB.x) + (1 - fx) * ext.w;
  const top = Math.min(aS.y, aB.y) - fy * ext.h;
  const bot = Math.max(aS.y, aB.y) + (1 - fy) * ext.h;

  // Glass lead on the NON-anchored sides only. An anchored edge is the shared,
  // stationary edge the whole illusion hangs off (the old "NO BOTTOM LEAD,
  // deliberately" — generalized to whichever edge the anchor pins).
  const leadL = fx === 0 ? 0 : lead, leadR = fx === 1 ? 0 : lead;
  const leadT = fy === 0 ? 0 : lead, leadB = fy === 1 ? 0 : lead;
  let x = Math.round(left - leadL);
  let width = Math.round(right - left) + leadL + leadR;
  let y = Math.round(top - leadT);
  let height = Math.ceil(bot - top) + leadT + leadB;

  const wa = workArea ? readRect(workArea) : null;
  if (wa && wa.w > 0 && wa.h > 0) {
    const waX = Math.round(wa.x), waY = Math.round(wa.y);
    const waR = waX + Math.round(wa.w), waB = waY + Math.round(wa.h);
    // Clamp every side into the work area. Any shift this causes lands in
    // `lift` (computed AFTER the clamp), so the pinned layer still sits exactly
    // on the big end wherever the stage ends up.
    const L = Math.max(x, waX), R = Math.min(x + width, waR);
    const T = Math.max(y, waY), B = Math.min(y + height, waB);
    x = L; width = Math.max(1, R - L);
    y = T; height = Math.max(1, B - T);
  }

  // LIFT, two-dimensional and SIGNED: how far the big end's anchor point sits
  // from the STAGE's own anchor point, per axis. The renderer pins the panel
  // layer at the stage's anchor (per-anchor CSS) and then translates by
  // (lift.x, lift.y) — zero in every ordinary morph (both ends share the
  // anchor), non-zero only when they don't (a strip dragged elsewhere, or a
  // stage clamped by the work area).
  const lift = {
    x: Math.round(aB.x - (x + fx * width)),
    y: Math.round(aB.y - (y + fy * height)),
  };
  return { x, y, width, height, lift };
}

/** Mirror a forward (small → big) key-frame list into reverse playback. */
function _mirrorFrames(fwd) {
  const n = fwd.length;
  const out = [];
  for (let j = 0; j < n; j++) {
    const src = fwd[n - 1 - j];
    const f = { at: _r4(1 - src.at), x: src.x, y: src.y, w: src.w, h: src.h, radius: src.radius, easing: null };
    // out[j]'s INBOUND segment is the forward segment inbound to fwd[n-j],
    // played backwards — so it carries that frame's easing, reversed.
    if (j > 0) f.easing = reverseEasing(fwd[n - j].easing);
    out.push(f);
  }
  return out;
}

/**
 * The first progress at which the box contains `box` on BOTH axes.
 *
 * This is the whole content-fade contract: Mercury's silhouette does not
 * contain the panel until roughly 80% of the way through, and revealing the
 * strip before that clips it to a 66px column. It MOVES with the rung and with
 * the user's saved strip size, so it is computed per morph and never hardcoded.
 *
 * Linear within a segment: the real curve overshoots (the flood), so it reaches
 * a given size no LATER than the straight line does — which makes this estimate
 * conservative in the safe direction.
 */
function contentRevealAt(frames, box) {
  if (!Array.isArray(frames) || frames.length < 2) return 1;
  const b = readRect(box);
  const cross = (key, target) => {
    if (!(target > 0)) return 0;
    if (frames[0][key] >= target) return frames[0].at;
    for (let i = 1; i < frames.length; i++) {
      const lo = frames[i - 1], hi = frames[i];
      if (hi[key] >= target && lo[key] < target) {
        const span = hi[key] - lo[key];
        const k = span > 0 ? (target - lo[key]) / span : 0;
        return lo.at + (hi.at - lo.at) * k;
      }
    }
    return frames[frames.length - 1].at;
  };
  return Math.max(cross('w', b.w), cross('h', b.h));
}

/**
 * Resolve Mercury for one morph.
 *
 * @param {{x,y,width|w,height|h}} from  the morph's START, SCREEN space
 * @param {{x,y,width|w,height|h}} to    the morph's END, SCREEN space
 * @param {object} opts
 *   - `stage`      the rect from `morphStageRect` (required — every returned
 *                  box is expressed relative to it)
 *   - `mode`       'expand' | 'collapse'; a collapse mirrors the timeline
 *   - `fromRadius` / `toRadius`  the endpoint corner radii, in px
 *   - `content`    the box the content is pinned at (defaults to the big end) —
 *                  what `reveal` is measured against
 *   - `skipApproach` drop the two frames that lead AWAY from the target (the
 *                  neck and the climb) — an interrupt already past them must
 *                  not pinch back down
 *   - `ms`         override the duration
 *   - `lead`       glass lead in px (default 1)
 * @returns {{ms,easing,cssEasing,stage,frames,glass,css,fade,reveal}}
 *   `frames` — the canonical list: CSS-box geometry, COMPOSITION easing.
 *   `glass`  — `frames` inflated by `lead`, for `backdrop.animateShape`.
 *   `css`    — `frames` with the easing shifted one key frame earlier, for
 *              `element.animate()`. Never re-shift it.
 */
function mercuryKeyframes(from, to, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const f = readRect(from), t = readRect(to);
  const stage = readRect(o.stage || { x: 0, y: 0, w: 0, h: 0 });
  const lead = Number.isFinite(o.lead) ? o.lead : GLASS_LEAD;
  const collapse = o.mode === 'collapse';
  // The morph CHARACTER — Mercury by default, or whatever windowManager passed
  // from QM_MORPH. It carries the key-frame table, the duration and the easing,
  // so switching characters is one word here and everything downstream (the
  // glass frames, the CSS frames, the content reveal) follows automatically.
  const character = characterFor(o.character);
  const steps0 = character.steps;
  const defEasing = character.easing;
  const ms = Number.isFinite(o.ms) && o.ms > 0 ? o.ms : character.ms;

  // The table always runs pill → panel; a collapse is that table mirrored.
  const small = collapse ? t : f;
  const big = collapse ? f : t;
  const smallR = num(collapse ? o.toRadius : o.fromRadius);
  const bigR = num(collapse ? o.fromRadius : o.toRadius);

  // ── THE CHARACTER IS ANCHORED, THE ENDPOINTS ARE NOT ────────────────────────
  //
  // Mercury's neck is `0.44w × 2.40h`, and until now that multiplied the LIVE
  // small end — so the thin liquid column was `0.44 ×` whatever the box happened
  // to be when the morph fired. From the 132px resting pill it is a 58px column
  // (right); from the 46px bar it is a 20px SPECK that reads as an explosion
  // from a dot; from a 220px busy pill it is a 97px near-square that barely
  // necks at all. Three different animations wearing one name — exactly the
  // "sometimes it looks like Mercury, mostly it looks linear" the field logs
  // show (neck [60,112] vs [22,19] vs [92,112] across three runs).
  //
  // So the APPROACH frames (the neck and the climb — the ones that define the
  // column) resolve their `from` dimensions against a FIXED reference pill, not
  // the live one. Frame 0 still starts at the real box and the flood/settle
  // still land on the real target, so the morph begins and ends exactly where it
  // must — only the shape of the column in between is now constant. A bar-start
  // grows 46→58 into the column; a busy-start pinches 220→58 into it; both are
  // the same Mercury.
  const ref = readRect(o.neckRef || RUNGS.pill);
  const refBig = readRect(o.floodRef || big);

  const steps = o.skipApproach ? steps0.filter((s) => !s.approach) : steps0;

  // Positions ride ANCHOR-POINT space: each frame is placed so its anchor
  // point sits on the straight line between the two ends' anchor points. For
  // the default (centre, bottom) this IS the proven (centre-x, bottom) space —
  // the box grows straight up out of a stationary bottom edge; for a top
  // anchor it grows straight down out of a stationary top edge, and so on.
  const { fx: afx, fy: afy } = anchorFrac(o.anchor);
  const fromA = { x: f.x + afx * f.w, y: f.y + afy * f.h };
  const toA = { x: t.x + afx * t.w, y: t.y + afy * t.h };

  const fwd = steps.map((s, i) => {
    // Approach frames read the reference column; everything else reads the real
    // endpoints. A `to`-anchored dimension on an approach frame (the climb's
    // height) rides the real panel, so tall content still lands correctly.
    const sw = s.approach ? ref.w : small.w;
    const sh = s.approach ? ref.h : small.h;
    const bw = s.approach ? refBig.w : big.w;
    const bh = s.approach ? refBig.h : big.h;
    const w = atLeast0((s.wOf === 'from' ? sw : bw) * s.wk);
    const h = atLeast0((s.hOf === 'from' ? sh : bh) * s.hk);
    // Where on the MORPH's own timeline this step sits.
    const p = collapse ? 1 - s.at : s.at;
    const ax = fromA.x + (toA.x - fromA.x) * p;
    const ay = fromA.y + (toA.y - fromA.y) * p;
    let r;
    const toPlus = typeof s.radius === 'string' && /^to\+\d+$/.test(s.radius);
    if (s.radius === 'from') r = smallR;
    else if (s.radius === 'to') r = bigR;
    else if (toPlus) r = bigR + Number(s.radius.slice(3));
    else if (s.radius === 'stadium') r = Math.min(w, h) / 2;
    else r = Math.min(w, h) * num(s.radius);
    return {
      at: s.at,
      x: _r2(ax - afx * w - stage.x),
      y: _r2(ay - afy * h - stage.y),
      w: _r2(w),
      h: _r2(h),
      radius: _r2(radiusFor(r, w, h)),
      // The frame at 0 gets NO easing: there is no segment before it, and
      // composition would otherwise be handed a curve for nothing.
      easing: i === 0 ? null : (s.easing || defEasing),
    };
  });

  const frames = collapse ? _mirrorFrames(fwd) : fwd;
  // The character can pin the MIRRORED timeline's curve. The exact time-mirror
  // of a strong ease-out is an extreme ease-in — motion crammed into each
  // segment's tail, on screen "sit still, then lurch" — and a close should feel
  // like the open: prompt start, soft landing. Geometry still mirrors; only the
  // velocity profile is re-authored. (See CHARACTERS.mercury.collapseEasing.)
  if (collapse && character.collapseEasing) {
    for (let i = 1; i < frames.length; i++) frames[i].easing = character.collapseEasing;
  }

  // Measured on the FORWARD table (pill → panel) whichever way the morph runs,
  // then mirrored — containment is gained on the way out and lost on the way
  // back at the same point of the character.
  const contentBox = o.content ? readRect(o.content) : big;
  // CONTENT_LEAD pulls the reveal EARLIER than the strict "box fully contains
  // the content" point. That strict point is ~80% of the timeline — so content
  // was absent for four-fifths of every morph and only appeared at the very
  // end, which reads as "the glass moves, THEN the strip appears", however nice
  // its entrance. Now content starts rising while the box is still flooding to
  // full: the renderer starts it SMALL and FADED (scaled well inside the glass)
  // and it grows + fades up into place as the box lands, so the two are one
  // motion. The lead is safe precisely because the renderer's scale keeps the
  // content inside the glass until it is opaque — see `_mercStart`.
  // Reveal AT the strict containment point — the first instant the box is wide
  // AND tall enough to sit fully behind the content. Content is opacity-only
  // now (see `_mercStart`), so it fades in at full size: showing it one frame
  // before the glass reaches it would flash text onto the bare desktop. A
  // gentler character (Swell) reaches that point earlier on its own, which is
  // how it feels more coupled — not by revealing before the box is ready.
  const fwdReveal = _clamp(contentRevealAt(fwd, contentBox), 0.05, 0.95);
  const reveal = _r4(collapse ? 1 - fwdReveal : fwdReveal);

  const glass = frames.map((f2) => {
    const g = inflate({ x: f2.x, y: f2.y, w: f2.w, h: f2.h }, lead);
    const out = {
      at: f2.at, x: _r2(g.x), y: _r2(g.y), w: _r2(g.w), h: _r2(g.h),
      radius: _r2(radiusFor(f2.radius + lead, g.w, g.h)),
    };
    if (f2.easing) out.easing = f2.easing;
    return out;
  });

  // CSS/WAAPI timing governs the segment STARTING at a key frame; composition
  // governs the one ENDING at it. They are shifted by one — qm-backdrop README
  // gotcha 15, and the one thing that silently desyncs the glass from the DOM.
  const css = frames.map((f2, i) => {
    const next = frames[i + 1];
    const out = { at: f2.at, x: f2.x, y: f2.y, w: f2.w, h: f2.h, radius: f2.radius };
    if (next) out.easing = cssEasing(next.easing || defEasing);
    return out;
  });

  // NEVER REVEAL CONTENT INTO A BOX THAT CANNOT CONTAIN IT YET. During the neck
  // the box is 44% of the pill's width; anything visible there is sliced.
  const fade = collapse
    ? [{ at: 0, opacity: 1, easing: 'ease-in' }, { at: reveal, opacity: 0 }, { at: 1, opacity: 0 }]
    : [{ at: 0, opacity: 0 }, { at: reveal, opacity: 0, easing: 'ease-out' }, { at: 1, opacity: 1 }];

  return {
    ms,
    easing: defEasing,
    cssEasing: `cubic-bezier(${defEasing.join(', ')})`,
    stage: { x: stage.x, y: stage.y, w: stage.w, h: stage.h },
    frames, glass, css, fade, reveal,
  };
}

/**
 * The box a resolved key-frame list is showing at progress `t`.
 *
 * The native module can only WRITE a shape — `metrics()` reports the client rect
 * and the DPI and nothing else — so an interrupt has to RECONSTRUCT where the
 * clip got to from the spec that was issued. (A `readShape()` export would make
 * this exact rather than reconstructed; noted as a follow-up.) The reconstructed
 * value seeds the replacement's geometry and the renderer; it is never written
 * back, because the compositor continues from its own live value the moment the
 * key frame at 0 is omitted.
 *
 * @param {Array} frames  a `frames` list from `mercuryKeyframes` (COMPOSITION
 *        easing — the easing on a frame governs the segment ENDING at it)
 * @param {number} t  0..1
 */
function mercuryAt(frames, t) {
  if (!Array.isArray(frames) || !frames.length) return null;
  const pick = (f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, radius: f.radius });
  const p = _clamp(num(t), 0, 1);
  if (p <= frames[0].at) return pick(frames[0]);
  for (let i = 1; i < frames.length; i++) {
    const lo = frames[i - 1], hi = frames[i];
    if (p > hi.at) continue;
    const span = hi.at - lo.at;
    const k = span > 0 ? (p - lo.at) / span : 1;
    const e = bezierY(hi.easing || MERCURY.easing, k);
    const mix = (a, b) => _r2(a + (b - a) * e);
    return { x: mix(lo.x, hi.x), y: mix(lo.y, hi.y), w: atLeast0(mix(lo.w, hi.w)), h: atLeast0(mix(lo.h, hi.h)), radius: atLeast0(mix(lo.radius, hi.radius)) };
  }
  return pick(frames[frames.length - 1]);
}

// ── THE CORNER CLIP (Windows) ────────────────────────────────────────────────
//
// Field report: "when it is doing that animation of expanding and minimizing,
// the borders are sharp and not rounded." Windows' RectangleClip cannot
// animate its corner radius (qm-backdrop gotcha 18), and a radius over half
// the box folds the clip into a lens (build 26200 does not clamp it), so a
// morph rides ONE radius legal against every frame: the sliver's ~4.5px, the
// smallest box in the morph. The panel went near-square for the whole open
// and close; the edge the glass now draws made it plain to see.
//
// The fix keeps every number on the compositor. A SECOND clip carries the
// corner: its frames are the box inflated, about its centre, to at least twice
// the full radius R, so R is legal against every one of them — and against
// every instant between, since a box between two boxes no smaller than 2R is
// no smaller either. The glass is where the two clips overlap. Wherever the
// box is itself at least 2R the corner clip IS the box, so the corners are
// rounded by R; only where the box is smaller — the last stretch into the
// sliver — does the corner clip stand off, leaving the box clip's small
// radius, which is what a box that small should wear anyway.
//
// "IS the box" needs a key frame where the box crosses 2R: between two frames
// the two clips interpolate on one curve, so they coincide only on segments
// whose ends coincide. The segment is split there EXACTLY — the bezier is cut
// at that point (de Casteljau) and each half renormalised to a unit box — so
// the box's path is unchanged; it simply gains a key frame.

const _r6 = (v) => Math.round(num(v) * 1e6) / 1e6;

/** `[x1,y1,x2,y2]` for an easing given as control points or a CSS keyword. */
function easingPoints(e) {
  if (Array.isArray(e) && e.length >= 4) return e.slice(0, 4).map((v) => num(v));
  if (typeof e === 'string' && EASING_POINTS[e]) return EASING_POINTS[e].slice();
  return MERCURY.easing.slice();
}

/** The unit cubic bezier (0,0) (x1,y1) (x2,y2) (1,1) at parameter s → [x, y]. */
function _bez(p, s) {
  const m = 1 - s;
  const b1 = 3 * m * m * s, b2 = 3 * m * s * s, b3 = s * s * s;
  return [b1 * p[0] + b2 * p[2] + b3, b1 * p[1] + b2 * p[3] + b3];
}

/**
 * Cut an easing where it reaches the eased value `e` (0 < e < 1). Returns the
 * time progress there (`u`), the eased value actually reached (`e`), and the
 * two halves, each renormalised to a unit box so either is an easing in its
 * own right — played back to back over [0,u] and [u,1] they trace the
 * original exactly. Pure.
 */
function splitEasing(easing, e) {
  const p = easingPoints(easing);
  // y(s) rises through e once for every curve this app uses (none overshoots).
  let lo = 0, hi = 1;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (_bez(p, mid)[1] < e) lo = mid; else hi = mid;
  }
  const s = (lo + hi) / 2;
  const at = (a, b) => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
  const P0 = [0, 0], P1 = [p[0], p[1]], P2 = [p[2], p[3]], P3 = [1, 1];
  const A = at(P0, P1), B = at(P1, P2), C = at(P2, P3);
  const D = at(A, B), E = at(B, C);
  const [u, v] = at(D, E);
  return {
    u,
    e: v,
    head: [A[0] / u, A[1] / v, D[0] / u, D[1] / v].map(_r6),
    tail: [(E[0] - u) / (1 - u), (E[1] - v) / (1 - v), (C[0] - u) / (1 - u), (C[1] - v) / (1 - v)].map(_r6),
  };
}

/**
 * The morph's key frames with the 2R crossings split in, and the corner clip's
 * frames to match: the same `at`s and easings, each box inflated about its
 * centre to at least 2R, every radius R. Pure.
 *
 * @param {Array} frames  a `glass` list (COMPOSITION easing: a frame's easing
 *        governs the segment ENDING at it), stage px
 * @param {number} R      the full corner radius — the roundest end's
 * @returns {{frames: Array, corner: Array}}
 */
function cornerClipFrames(frames, R) {
  const list = Array.isArray(frames) ? frames : [];
  const D = 2 * num(R);
  const small = (f) => f.w < D || f.h < D;
  const out = list.length ? [{ ...list[0] }] : [];
  for (let i = 1; i < list.length; i++) {
    const lo = list[i - 1], hi = list[i];
    // Where along the segment's eased value the box crosses 2R: growing, the
    // instant its last short side gets there; shrinking, the instant its first
    // side drops to it.
    let e = null;
    if (D > 0 && small(lo) && !small(hi)) {
      e = 0;
      for (const k of ['w', 'h']) if (lo[k] < D) e = Math.max(e, (D - lo[k]) / (hi[k] - lo[k]));
    } else if (D > 0 && !small(lo) && small(hi)) {
      e = 1;
      for (const k of ['w', 'h']) if (hi[k] < D) e = Math.min(e, (lo[k] - D) / (lo[k] - hi[k]));
    }
    if (e != null && e > 1e-4 && e < 1 - 1e-4) {
      const cut = splitEasing(hi.easing || MERCURY.easing, e);
      if (cut.u > 1e-4 && cut.u < 1 - 1e-4) {
        const mix = (a, b) => _r2(a + (b - a) * cut.e);
        out.push({
          at: _r6(lo.at + (hi.at - lo.at) * cut.u),
          x: mix(lo.x, hi.x), y: mix(lo.y, hi.y), w: mix(lo.w, hi.w), h: mix(lo.h, hi.h),
          radius: mix(lo.radius, hi.radius),
          easing: cut.head,
        });
        out.push({ ...hi, easing: cut.tail });
        continue;
      }
    }
    out.push({ ...hi });
  }
  const corner = out.map((f) => {
    const w = Math.max(f.w, D), h = Math.max(f.h, D);
    const c = { at: f.at, x: _r2(f.x - (w - f.w) / 2), y: _r2(f.y - (h - f.h) / 2), w: _r2(w), h: _r2(h), radius: num(R) };
    if (f.easing) c.easing = f.easing;
    return c;
  });
  return { frames: out, corner };
}

/**
 * The glass for a LIVE sample of the box.
 *
 * The renderer reports the surface's rendered size every frame of a rung
 * change (surface-state._trackBoxToGlass) and the mask is snapped to it. The
 * box is somewhere between the rung it is leaving (`from`) and the one it is
 * going to (`to`), so a sample is believed only inside that band: a box read
 * before layout (1x1) or while the surface stood in for the panel (397x723)
 * was not read on this ladder and is refused (null), as _collapsedGlassShape
 * refuses an implausible measured report. BOTH ends matter — judged against
 * the destination alone, a collapse's first sample (125 wide, on its way to
 * the 52 bar) was refused and the glass snapped to the sliver at frame one
 * while the box took the whole ladder.
 *
 * Growing, a sample arrives a frame AHEAD (the renderer adds the step it just
 * took), so it is clamped to the larger end: the lead stops at the landing.
 * `cap` is the window's own limit. Pure.
 *
 * @param {{w,h}} sample  the reported box
 * @param {{w,h}} from    the box the glass is leaving
 * @param {{w,h}} to      the rung's own size
 * @param {{w,h}} [cap]   the window's limit
 * @returns {{w:number,h:number}|null}
 */
function liveBox(sample, from, to, cap) {
  const s = readRect(sample), f = readRect(from), t = readRect(to);
  const lo = { w: Math.min(f.w, t.w), h: Math.min(f.h, t.h) };
  const hi = { w: Math.max(f.w, t.w), h: Math.max(f.h, t.h) };
  if (!(s.w > 0) || !(s.h > 0)) return null;
  if (s.w < lo.w / 2 || s.h < lo.h / 2) return null;
  if (s.w > hi.w * 2 || s.h > hi.h * 2) return null;
  const c = cap ? readRect(cap) : { w: 0, h: 0 };
  return {
    w: atLeast0(Math.min(Math.round(s.w), hi.w, c.w > 0 ? c.w : Infinity)),
    h: atLeast0(Math.min(Math.round(s.h), hi.h, c.h > 0 ? c.h : Infinity)),
  };
}

module.exports = {
  toWindowSpace,
  shapeForRung,
  radiusFor,
  inflate,
  liveBox,
  // Mercury — the composition-path morph. One source of truth for the duration,
  // the easing and the key frames; windowManager hands `glass` to the
  // compositor and `css` to the renderer so neither derives its own numbers.
  morphStageRect,
  mercuryKeyframes,
  mercuryAt,
  cornerClipFrames,
  splitEasing,
  easingPoints,
  contentRevealAt,
  bezierY,
  reverseEasing,
  cssEasing,
  // Exported so tests and callers pin the SAME numbers rather than re-typing
  // them, and so a drift against the CSS ladder is one diff instead of six.
  RUNGS,
  RUNG_RADIUS,
  MEASURED_RUNGS,
  isMeasuredRung,
  measuresHeight,
  COLLAPSED_PAD,
  // The anchor model — where the pill lives on screen and everything hangs from.
  ANCHOR_H,
  ANCHOR_V,
  DEFAULT_ANCHOR,
  anchorFrac,
  anchorPoint,
  anchorOrientation,
  VERTICAL_RUNGS,
  MERCURY,
  MERCURY_STEPS,
  CHARACTERS,
  CHARACTER_NAMES,
  characterFor,
  DEFAULT_CHARACTER,
  GLASS_LEAD,
  EASING_POINTS,
};
