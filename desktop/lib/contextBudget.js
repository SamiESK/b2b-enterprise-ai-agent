'use strict';


const SCREEN_TEXT_MAX = 200_000;

const PER_SOURCE_MIN = 20_000;

function perSourceLimit(count) {
  const n = Math.max(1, Math.floor(Number(count)) || 1);
  return Math.max(PER_SOURCE_MIN, Math.floor(SCREEN_TEXT_MAX / n));
}

function cutWithNote(text, limit) {
  if (typeof text !== 'string' || !(limit > 0) || text.length <= limit) return text;
  const left = String(text.length - limit).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${text.slice(0, limit)}\n\n[… context truncated: ${left} more characters were not included]`;
}

function screenContextBudget() {
  return SCREEN_TEXT_MAX;
}

function trimScreenContext(ctx) {
  return cutWithNote(ctx, SCREEN_TEXT_MAX);
}

module.exports = { SCREEN_TEXT_MAX, PER_SOURCE_MIN, perSourceLimit, cutWithNote, screenContextBudget, trimScreenContext };
