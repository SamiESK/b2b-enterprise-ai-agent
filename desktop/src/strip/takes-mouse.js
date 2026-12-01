/* ══ WHAT KEEPS THE OPEN STRIP TAKING THE MOUSE ══
 *
 * The expanded strip's window is click-through wherever the mouse is not over
 * the strip itself, so the app behind it gets those clicks (strip-init.js asks
 * main on every move). "Over the strip" is the element under the pointer or
 * one of its ancestors matching TAKES_MOUSE.
 *
 * Anything the strip shows OUTSIDE `.strip` (a menu or dialog added to
 * <body>) must be listed here, or the mouse passes straight through it: its
 * buttons do nothing and a scroll goes to the app behind. That is how the
 * draft card's ▾ menu broke, and then the screen-context menu in a company's
 * app ("I can't scroll. I can't do anything. It's, like, frozen.",
 * 2026-11-07).
 */

export const TAKES_MOUSE = [
  '.strip',
  '.settings-panel',
  '.qm-dlg-backdrop',     // the strip's dialogs
  '.qm-lightbox',         // one image
  '.qm-img-lightbox',     // the photo gallery
  '.qm-draft-menu',       // a new email's ▾ (shared/draft-card.js)
  '.qm-scm',              // the screen-context menu (shared/screen-context-menu.js)
].join(', ');

/** True when the mouse over `el` belongs to the strip, not to the app behind it. */
export function takesMouse(el) {
  try { return !!(el && el.closest && el.closest(TAKES_MOUSE)); } catch { return false; }
}
