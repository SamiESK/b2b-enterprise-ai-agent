/* ══ WINDOW RESIZE HANDLES ══
 *
 * The overlay is a frameless window, so the OS offers only a few pixels at
 * each edge for resizing — and the topbar/sidebar drag regions used to cover
 * even those at the top. The `.win-gutter` strips (overlay.html) are 8px
 * bands on every edge and corner. A drag on one resizes the window through
 * the main process: the renderer reports how far the pointer has moved in
 * screen space, main grows or moves the window from the bounds it captured
 * when the drag began. Pointer capture keeps the drag alive when the cursor
 * outruns the strip.
 */

const api = window.electronAPI || {};
let dragging = null;   // { edge, sx, sy, raf, dx, dy }

function begin(e) {
  const edge = e.currentTarget.dataset.edge;
  if (!edge || e.button !== 0 || !api.windowResizeBegin) return;
  e.preventDefault();
  e.currentTarget.setPointerCapture(e.pointerId);
  dragging = { edge, sx: e.screenX, sy: e.screenY, raf: 0, dx: 0, dy: 0, target: e.currentTarget };
  api.windowResizeBegin(edge);
}

function move(e) {
  if (!dragging) return;
  dragging.dx = e.screenX - dragging.sx;
  dragging.dy = e.screenY - dragging.sy;
  // one bounds update per frame, whatever the pointer event rate
  if (!dragging.raf) dragging.raf = requestAnimationFrame(() => {
    if (!dragging) return;
    dragging.raf = 0;
    api.windowResizeMove?.(dragging.dx, dragging.dy);
  });
}

function end(e) {
  if (!dragging) return;
  try { dragging.target.releasePointerCapture(e.pointerId); } catch {}
  if (dragging.raf) cancelAnimationFrame(dragging.raf);
  api.windowResizeMove?.(e.screenX - dragging.sx, e.screenY - dragging.sy);
  api.windowResizeEnd?.();
  dragging = null;
}

export function initWindowResize() {
  for (const el of document.querySelectorAll('.win-gutter[data-edge]')) {
    el.addEventListener('pointerdown', begin);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
}

initWindowResize();
