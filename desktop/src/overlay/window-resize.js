
const api = window.electronAPI || {};
let dragging = null;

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
