'use strict';

/**
 * quickDotPlace.js — is a reported selection END where the user's gesture says
 * the selection is?
 *
 * QuickDot sits just past the end of the selected text, and the end comes from
 * the OS: UI Automation, IAccessible2, the caret or a text search on Windows,
 * the Accessibility API on macOS. Each of them can answer with a confident
 * point somewhere else: a stale selection in another pane, the caret in a
 * chat's message box, an Electron app's odd geometry, a search hit on another
 * message ("sometimes it'll be in the middle of the screen", 2026-10-29). The
 * gesture that made the selection bounds where its end can be:
 *
 *   1. on a display, and inside the app's window when that is known;
 *   2. a DRAG: between where it started and where it ended, give or take a
 *      line (the end is on the last line the drag reached, or the first, for a
 *      drag upward);
 *   3. a DOUBLE-CLICK: on the clicked line, within reach of the click.
 *
 * Select-all has no gesture to compare with, so only (1). One rule for both
 * platforms; the caller passes every point in ONE space (physical px from the
 * Windows probes and uiohook, DIP from macOS's AX).
 */

const LINE_SLACK = 40;     // a line's height, either side
const CLICK_REACH = 600;   // how far along its line a double-clicked word can end

function _inside(p, r, m = 0) {
  return p.x >= r.x - m && p.x <= r.x + r.width + m && p.y >= r.y - m && p.y <= r.y + r.height + m;
}

/**
 * Why `end` ({x, y}) cannot be where the selection ends, or null if it can.
 * ctx: {
 *   source:   'mouse' (a drag or double-click) | 'ctrla' | 'scroll',
 *   bounds:   {leftX, rightX, topY, bottomY} of a drag, or null,
 *   gesture:  {x, y} of the click / release, or null,
 *   displays: [{x, y, width, height}] in the same space, or null (not checked),
 *   window:   {x, y, width, height} of the app's window, or null (not checked),
 * }
 */
function implausibleEnd(end, ctx = {}) {
  if (!end || !Number.isFinite(end.x) || !Number.isFinite(end.y)) return 'has no position';
  const { source, bounds, gesture, displays, window: win } = ctx;
  if (Array.isArray(displays) && displays.length && !displays.some((d) => _inside(end, d))) return 'is off every display';
  if (win && !_inside(end, win, 4)) return 'is outside the app window';
  if (source === 'ctrla' || source === 'scroll') return null;
  if (bounds) {
    if (end.y < bounds.topY - LINE_SLACK || end.y > bounds.bottomY + LINE_SLACK) return 'is away from the drag';
  } else if (gesture) {
    if (Math.abs(end.y - gesture.y) > LINE_SLACK || Math.abs(end.x - gesture.x) > CLICK_REACH) return 'is away from the click';
  }
  return null;
}

/**
 * The first answer that passes, in the order given. `answers` is a list of
 * {end: {x, y}, via} (nulls skipped); returns {pick, rejected: [{via, why}]}.
 */
function firstPlausible(answers, ctx) {
  const rejected = [];
  for (const a of answers) {
    if (!a || !a.end) continue;
    const why = implausibleEnd(a.end, ctx);
    if (!why) return { pick: a, rejected };
    rejected.push({ via: a.via, why });
  }
  return { pick: null, rejected };
}

// A drag whose ends are further apart than this, up or down, crossed a line.
const MULTILINE_DY = 12;

/**
 * Where a DRAG selection ends: at whichever end of the drag comes later in
 * reading order — the lower one, or on one line the one further right. Not
 * the corner of the drag's box: a drag from the right of one line to the left
 * of a lower one ends at the left, and a drag upward ends where it started.
 */
function dragEnd(from, to) {
  if (!from) return to || null;
  if (!to) return from;
  if (Math.abs(to.y - from.y) > MULTILINE_DY) return to.y > from.y ? to : from;
  return to.x >= from.x ? to : from;
}

/**
 * macOS: where the dot goes for an Accessibility answer (lib/macSelection.js),
 * or null to leave it to the fallbacks.
 *
 *   ax: { via: 'range' | 'marker', endX, centerY, box: {x, y, w, h} }
 *   g:  { source, from, to (the drag's press and release), window }
 *
 * 'range' (text views, editable fields) measured the LAST CHARACTER: exact.
 * 'marker' (web content: browsers, and Slack, Discord, Teams, all Electron)
 * gives only the selection's BOUNDING BOX. Its right edge is where the text
 * ends on one line; across lines it is the end of the widest line, and the
 * middle is between the lines. Chat lines are ~22px, so a two-line selection
 * (44px) passed the "one line" test (under 60px), and taller ones had no end
 * at all, and the dot went to the mouse pointer ("in the middle of the
 * screen", 2026-10-29). So: a drag across lines ends where the drag ended in
 * reading order; Ctrl+A, with no gesture, at the bottom right of the box as
 * far as the window shows it — near where the visible text ends, never where
 * the pointer happens to be.
 */
function macSelectionEnd(ax, g = {}) {
  if (!ax) return null;
  const has = (p) => !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const exact = Number.isFinite(ax.endX) && Number.isFinite(ax.centerY) ? { x: ax.endX, y: ax.centerY } : null;
  if (ax.via !== 'marker') return exact ? { ...exact, via: 'ax' } : null;
  if (g.source === 'mouse' && has(g.from) && has(g.to) && Math.abs(g.to.y - g.from.y) > MULTILINE_DY) {
    const e = dragEnd(g.from, g.to);
    return { x: e.x, y: e.y, via: 'drag-end' };
  }
  if (exact) return { ...exact, via: 'ax' };
  const b = ax.box;
  if (g.source === 'ctrla' && b && [b.x, b.y, b.w, b.h].every(Number.isFinite)) {
    let right = b.x + b.w, bottom = b.y + b.h;
    const w = g.window;
    if (w) { right = Math.min(right, w.x + w.width); bottom = Math.min(bottom, w.y + w.height); }
    return { x: Math.round(right - 4), y: Math.round(bottom - 14), via: 'box-corner' };
  }
  return null;
}

module.exports = { LINE_SLACK, CLICK_REACH, MULTILINE_DY, implausibleEnd, firstPlausible, dragEnd, macSelectionEnd };
