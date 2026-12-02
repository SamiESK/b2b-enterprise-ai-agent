
export const TAKES_MOUSE = [
  '.strip',
  '.settings-panel',
  '.qm-dlg-backdrop',
  '.qm-lightbox',
  '.qm-img-lightbox',
  '.qm-draft-menu',
  '.qm-scm',
].join(', ');

export function takesMouse(el) {
  try { return !!(el && el.closest && el.closest(TAKES_MOUSE)); } catch { return false; }
}
