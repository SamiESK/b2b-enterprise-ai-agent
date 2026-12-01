'use strict';

/**
 * uiScale.js — how big the main window's UI should be on THIS display.
 *
 * ── THE PROBLEM ─────────────────────────────────────────────────────────────
 * The overlay is laid out entirely in CSS pixels (every one of the ~30 stylesheets
 * under css/overlay/ is px, not rem), so on a 34" ultrawide or a 42" 4K running
 * at 1x the whole interface renders at the same pixel size it does on a laptop
 * — which is physically tiny. Rewriting thousands of px values into a scalable
 * unit is a huge, risky refactor for a problem the compositor can solve exactly:
 * `webContents.setZoomFactor()` scales layout, type, spacing and borders
 * together, which is precisely "make the UI bigger", and it costs one call.
 *
 * ── THE SIGNAL: DIP EXTENT, NOT PIXELS AND NOT INCHES ────────────────────────
 * No API reports a monitor's physical size, and raw pixel count is the wrong
 * question anyway — a 5K 27" has enormous pixel counts and perfectly readable
 * text. What actually makes type feel small is how MUCH FITS on the screen,
 * and that is exactly what the display's DIP (device-independent pixel) extent
 * measures, because the OS scale factor is already divided out:
 *
 *   MacBook 14" (1512x982 @2x)   → 1802 DIP diagonal → normal
 *   1080p 24"   (1920x1080 @1x)  → 2203              → normal
 *   1440p 27"   (2560x1440 @1x)  → 2937              → normal
 *   Ultrawide 34" (3440x1440 @1x)→ 3729              → bigger
 *   4K 32-42"   (3840x2160 @1x)  → 4406              → biggest
 *   4K 32" on Windows @150%      → 2937 DIP          → normal (already scaled)
 *   5K 27"      (2560x1440 @2x)  → 2937              → normal (dense, not huge)
 *
 * The last two are why this works: a display the OS has already scaled up
 * reports a small DIP extent and is correctly left alone. Only the displays
 * that genuinely cram a lot of interface into a lot of inches get zoomed.
 *
 * This module is deliberately pure — no electron import — so the thresholds
 * can be unit-tested against real display geometries instead of eyeballed.
 */

/** Never let a stored preference produce an unusable window. */
const UI_SCALE_MIN = 0.8;
const UI_SCALE_MAX = 1.6;
const UI_SCALE_AUTO = 'auto';

// DIP-diagonal → zoom. Ordered largest-first; the first match wins.
const LADDER = [
  { minDiag: 4100, zoom: 1.30 },   // 4K and wider at 1x — 32"/42" panels
  { minDiag: 3500, zoom: 1.20 },   // 34" ultrawide (3440x1440)
  { minDiag: 3000, zoom: 1.10 },   // 30"-ish / 3008-wide territory
];
const ZOOM_NONE = 1;

function _clamp(n) {
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, n));
}

/**
 * The automatic zoom for one display.
 *
 * @param {{size?:{width:number,height:number}, workAreaSize?:object, scaleFactor?:number}} display
 *        an Electron Display (or anything with a `size`)
 * @returns {number} 1 when the display needs no help
 */
function zoomForDisplay(display) {
  const size = display && display.size;
  const w = Number(size && size.width);
  const h = Number(size && size.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return ZOOM_NONE;
  // `size` is already in DIP, so an OS that has scaled the display up has
  // shrunk this number — which is the behaviour we want, not a bug to correct.
  const diag = Math.hypot(w, h);
  for (const rung of LADDER) {
    if (diag >= rung.minDiag) return rung.zoom;
  }
  return ZOOM_NONE;
}

/**
 * What zoom to actually apply, given the user's preference.
 *
 * @param {'auto'|number|string|null|undefined} mode  stored preference
 * @param {object} display  the display the window is currently on
 */
function resolveZoom(mode, display) {
  if (mode === undefined || mode === null || mode === '' || mode === UI_SCALE_AUTO) {
    return zoomForDisplay(display);
  }
  const n = Number(mode);
  // A stored value we cannot read is not a reason to render at some arbitrary
  // size — fall back to the automatic answer, which is always sensible.
  if (!Number.isFinite(n) || n <= 0) return zoomForDisplay(display);
  return _clamp(n);
}

module.exports = {
  zoomForDisplay,
  resolveZoom,
  UI_SCALE_MIN,
  UI_SCALE_MAX,
  UI_SCALE_AUTO,
};
