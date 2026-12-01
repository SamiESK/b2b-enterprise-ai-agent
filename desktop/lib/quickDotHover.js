'use strict';

/**
 * quickDotHover.js — is the cursor on the collapsed QuickDot? Answered by main,
 * from the REAL cursor, on Windows.
 *
 * The collapsed dot lives in a click-through window (setIgnoreMouseEvents with
 * moves forwarded), and its page opened the picker on the dot's mouseenter.
 * On Windows those events cannot be trusted through a click-through window in
 * the Electron we ship (43): the dot did not open under the cursor (2026-10-29,
 * "when I hover over it, it doesn't expand it"). The pill and the strip learned
 * this first (lib/windowManager.js, "Pill hover open/close"): their hover is the
 * real cursor, hit-tested by main and pushed to the page. The dot now does the
 * same; its page runs the same enter/leave it ran on mouseenter/mouseleave.
 *
 * ONE RULE FOR WHERE THE DOT IS. `dotCentre` is the collapsed dot's centre on
 * screen for the window's bounds and the corner it sits in (magic-dot.html: a
 * 20×20 box 6px in from the top/left corner, 8px from a bottom corner). The
 * hover and the click-away test (a mouseup on the dot is not a click away)
 * both use it, so they never disagree about where the dot is.
 */

const DOT_HOVER_POLL_MS = 20;   // the pill's clock (windowManager PILL_HOVER_POLL_MS)
const DOT_HOVER_HALF = 12;      // the 20px dot, which grows to 23px on hover, plus a pixel

// `corner` is { flip, flipx }: flip = the dot in a BOTTOM corner (the picker
// opens upward), flipx = in a RIGHT corner (it opens leftward).
function dotCentre(bounds, corner) {
  const flip = !!(corner && corner.flip), flipx = !!(corner && corner.flipx);
  const inset = flip ? 18 : 16;   // 8 + 10 from a bottom corner, 6 + 10 from a top one
  return {
    x: flipx ? bounds.x + bounds.width - inset : bounds.x + inset,
    y: flip ? bounds.y + bounds.height - inset : bounds.y + inset,
  };
}

function overDot(cursor, bounds, corner, half = DOT_HOVER_HALF) {
  const c = dotCentre(bounds, corner);
  return Math.abs(cursor.x - c.x) <= half && Math.abs(cursor.y - c.y) <= half;
}

/**
 * The hover as transitions: tick() answers 'enter', 'leave' or null.
 *
 * start(cursor) when a dot appears (or moves under a still cursor): a cursor
 * already resting on it does not count until it moves, as a pointer never
 * enters an element it has not moved over — the page's mouseenter never fired
 * for a dot that appeared under a still cursor either.
 */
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

/**
 * Watch one dot window: every DOT_HOVER_POLL_MS, hit-test the cursor and call
 * send(win, true|false) on a change. Stops itself once getWindow() no longer
 * answers that window (closed, or replaced by the next dot). paused() holds it
 * while the picker is open, a prompt runs, or the dot is hidden for a scroll.
 */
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
    // The dot moved (a scroll re-anchor): a cursor resting where it landed
    // has not hovered it yet.
    restart() { hover.start(getCursor()); },
  };
}

module.exports = { DOT_HOVER_POLL_MS, DOT_HOVER_HALF, dotCentre, overDot, createDotHover, watchDotHover };
