'use strict';

const OLD_TINT_DEFAULTS = Object.freeze({
  glassTintMac: Object.freeze([0.86, 0.6, 0.5]),
  glassTint: Object.freeze([0.349, 0, 0.6]),
});

const TINT_FLOOR = Object.freeze({ glassTint: 0.7, glassTintMac: 0 });

function tintFloor(key) { return TINT_FLOOR[key] || 0; }

const WIN_CSS_BASE = Object.freeze({ main: 0.3, stripSolid: 0.88 });

function winCssAlpha(a, base) {
  const floor = tintFloor('glassTint');
  const n = Number(a);
  const t = Number.isFinite(n) ? Math.min(1, Math.max(0, (n - floor) / (1 - floor))) : 0;
  return Math.round((base + t * (1 - base)) * 1000) / 1000;
}

function effectiveTint(key, stored, chosen, def) {
  const floor = tintFloor(key);
  const n = Number(stored);
  if (stored === undefined || stored === null || stored === '' || !Number.isFinite(n)) return Math.max(floor, def);
  if (!chosen && (OLD_TINT_DEFAULTS[key] || []).some((d) => Math.abs(d - n) < 1e-9)) return Math.max(floor, def);
  return Math.min(1, Math.max(floor, n));
}

module.exports = { OLD_TINT_DEFAULTS, TINT_FLOOR, WIN_CSS_BASE, tintFloor, winCssAlpha, effectiveTint };
