'use strict';

/**
 * The size the main window opens at (lib/windowManager.js). Pure, for the tests.
 *
 * Most of the screen it is on, capped at DEFAULT_WINDOW_BOUNDS and never under
 * the 720×500 floor: on a 14-inch MacBook that is about 1330×822. Before this,
 * the main window took the sign-up window's bounds at the handoff (scaled down
 * to fit with a 120px margin, about 1080×750 there) and kept them, so it never
 * grew past sign-up size.
 */

// Default main window size. Change width/height and run npm start.
const DEFAULT_WINDOW_BOUNDS = { width: 1500, height: 1050 };
const MIN_WINDOW = { width: 720, height: 500 };
const SCREEN_SHARE = { width: 0.88, height: 0.94 };

function defaultMainWindowSize(workArea) {
  const fit = (key) => Math.max(MIN_WINDOW[key],
    Math.min(DEFAULT_WINDOW_BOUNDS[key], Math.round(workArea[key] * SCREEN_SHARE[key]))) & ~1;
  return { width: fit('width'), height: fit('height') };
}

/** `size`, centred where `bounds` is centred, kept inside `workArea`. */
function centeredWithin(bounds, size, workArea) {
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const x = Math.round(Math.min(Math.max(cx - width / 2, workArea.x), workArea.x + workArea.width - width));
  const y = Math.round(Math.min(Math.max(cy - height / 2, workArea.y), workArea.y + workArea.height - height));
  return { x, y, width, height };
}

/** Bounds at least the default size, about the same centre, or null when the
 *  window is already that big. A dimension already larger is kept. */
function grownMainWindowBounds(bounds, workArea) {
  const d = defaultMainWindowSize(workArea);
  if (bounds.width >= d.width && bounds.height >= d.height) return null;
  return centeredWithin(bounds, { width: Math.max(bounds.width, d.width), height: Math.max(bounds.height, d.height) }, workArea);
}

module.exports = { DEFAULT_WINDOW_BOUNDS, MIN_WINDOW, defaultMainWindowSize, centeredWithin, grownMainWindowBounds };
