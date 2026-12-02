'use strict';


const DOT_HOVER_POLL_MS = 20;
const DOT_HOVER_HALF = 12;

function dotCentre(bounds, corner) {
  const flip = !!(corner && corner.flip), flipx = !!(corner && corner.flipx);
  const inset = flip ? 18 : 16;
  return {
    x: flipx ? bounds.x + bounds.width - inset : bounds.x + inset,
    y: flip ? bounds.y + bounds.height - inset : bounds.y + inset,
  };
}

function overDot(cursor, bounds, corner, half = DOT_HOVER_HALF) {
  const c = dotCentre(bounds, corner);
  return Math.abs(cursor.x - c.x) <= half && Math.abs(cursor.y - c.y) <= half;
}

function createDotHover({ half = DOT_HOVER_HALF } = {}) {
  let over = false;
  let restingAt = null;
  return {
    start(cursor) {
      over = false;
      restingAt = cursor ? { x: cursor.x, y: cursor.y } : null;
    },
    tick(cursor, bounds, corner) {
      if (restingAt) {
        if (cursor.x === restingAt.x && cursor.y === restingAt.y) return null;
        restingAt = null;
      }
      const now = overDot(cursor, bounds, corner, half);
      if (now === over) return null;
      over = now;
      return now ? 'enter' : 'leave';
    },
    get over() { return over; },
  };
}

function watchDotHover({ getWindow, getCorner, getCursor, paused = () => false, send, pollMs = DOT_HOVER_POLL_MS }) {
  const hover = createDotHover();
  hover.start(getCursor());
  const timer = setInterval(() => {
    const win = getWindow();
    if (!win || win.isDestroyed()) { clearInterval(timer); return; }
    if (paused()) return;
    let bounds, cursor;
    try { bounds = win.getBounds(); cursor = getCursor(); } catch { return; }
    const t = hover.tick(cursor, bounds, getCorner());
    if (t) send(win, t === 'enter');
  }, pollMs);
  return {
    stop() { clearInterval(timer); },
    restart() { hover.start(getCursor()); },
  };
}

module.exports = { DOT_HOVER_POLL_MS, DOT_HOVER_HALF, dotCentre, overDot, createDotHover, watchDotHover };
