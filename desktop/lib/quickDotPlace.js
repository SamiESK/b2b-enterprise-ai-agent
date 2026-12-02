'use strict';


const LINE_SLACK = 40;
const CLICK_REACH = 600;

function _inside(p, r, m = 0) {
  return p.x >= r.x - m && p.x <= r.x + r.width + m && p.y >= r.y - m && p.y <= r.y + r.height + m;
}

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

const MULTILINE_DY = 12;

function dragEnd(from, to) {
  if (!from) return to || null;
  if (!to) return from;
  if (Math.abs(to.y - from.y) > MULTILINE_DY) return to.y > from.y ? to : from;
  return to.x >= from.x ? to : from;
}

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
