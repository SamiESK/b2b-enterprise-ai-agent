'use strict';


const MIN_PREFIX = 8;

function _norm(v) {
  return String(v == null ? '' : v)
    .replace(/[‒–—―−]/g, '-')
    .replace(/^\(\d+\)\s*/, '')
    .trim()
    .toLowerCase();
}

function tabTitlesMatch(windowTitle, tabTitle) {
  const x = _norm(windowTitle);
  const y = _norm(tabTitle);
  if (!x || !y) return false;
  if (x === y) return true;
  const strip = (v) => v.replace(/(\u2026|\.\.\.)\s*$/, '').trimEnd();
  const [shorter, longer] = x.length <= y.length ? [strip(x), y] : [strip(y), x];
  if (shorter.length < MIN_PREFIX) return false;
  return longer.startsWith(shorter);
}

module.exports = { tabTitlesMatch, MIN_PREFIX };
