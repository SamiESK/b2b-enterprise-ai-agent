'use strict';

/**
 * Which windows macOS lists in the Dock icon's menu (and the Window menu).
 *
 * It lists every titled window of the app, and a page without a <title> takes
 * the app's name. So the Dock menu read "QuickMind" twice: the second was the
 * drag grid (anchor-overlay.html), a transparent click-through window that is
 * kept up for the life of the app, one per display. Beside them sat
 * "QuickMind Assistant", the strip.
 *
 * Only the windows a person opens belong in that list: the main window, and
 * the sign-in window before it. Every window that floats (the strip, QuickDot,
 * the drag grid, popups, the permission guides) is kept out with this, right
 * where it is created. It changes nothing else about the window.
 */
function keepOutOfWindowList(win) {
  if (process.platform !== 'darwin' || !win) return win;
  try { win.excludedFromShownWindowsMenu = true; } catch { /* listed, and harmless */ }
  return win;
}

module.exports = { keepOutOfWindowList };
