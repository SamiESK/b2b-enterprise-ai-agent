/* ══ STRIP SIZE — WHAT THE SLIDER SAYS vs WHAT THE WINDOW DOES ══
 *
 * The window is sized by a FACTOR of the design size (PANEL_W x PANEL_H), and
 * that factor is a terrible thing to put in front of someone. "80% to 140%"
 * asks the reader to hold a hidden reference in their head and then reason
 * about a range that is neither symmetric about it nor bounded by anything
 * they can see. It reads as arbitrary because, as a label, it is.
 *
 * So the slider speaks in POSITION: 0% is as small as the strip goes, 100% is
 * as large. That is a scale with its own meaning, and both ends are things the
 * user can actually verify by dragging to them.
 *
 * One consequence worth knowing: the design size (factor 1.0) is not the
 * midpoint of the range, so it does not land on 50%. Nothing marks it, and
 * nothing needs to — it stopped being a landmark the moment the numbers
 * stopped being factors.
 *
 * THE RANGE LIVES HERE, ONCE. windowManager clamps to the same two numbers,
 * and a test asserts the pair still match — a renderer that converts against a
 * range main does not share would silently mis-seed the slider forever.
 */

/** Smallest window the strip can be, as a factor of the design size. */
export const SCALE_MIN = 0.8;
/** Largest. The display cap in _panelSize still has the last word on a small
 *  screen — this is the ceiling of intent, not a promise about pixels.
 *  Tuned by feel across four passes (x1.5, -25%, -25%, +15%), settling at
 *  1.358 — within a hair of the original 1.4, which is its own small lesson.
 *  The slider reads 0-100 throughout; position, not factor, is the whole
 *  point — the label survives every range change untouched, and stored
 *  percents keep meaning "this far along". */
export const SCALE_MAX = 1.358;

const clamp01 = (v) => Math.min(100, Math.max(0, v));

/**
 * Slider position (0-100) → the factor the window is sized by.
 * @param {number} percent
 * @returns {number}
 */
export function scaleFromPercent(percent) {
  const p = clamp01(Number(percent));
  if (!Number.isFinite(p)) return 1;
  return SCALE_MIN + (p / 100) * (SCALE_MAX - SCALE_MIN);
}

/**
 * The factor → the slider position that produces it. Rounded, because the
 * slider is integer-stepped and a fractional value would snap on seed and
 * report a number the user never chose.
 * @param {number} scale
 * @returns {number}
 */
export function percentFromScale(scale) {
  const s = Number(scale);
  if (!Number.isFinite(s)) return Math.round(percentFromScale(1));
  return Math.round(clamp01(((s - SCALE_MIN) / (SCALE_MAX - SCALE_MIN)) * 100));
}
