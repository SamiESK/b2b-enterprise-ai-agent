'use strict';

const OLD_TINT_DEFAULTS = Object.freeze({
  glassTintMac: Object.freeze([0.86, 0.6, 0.5]),
  glassTint: Object.freeze([0.349, 0, 0.6]),
});

const TINT_FLOOR = Object.freeze({ glassTint: 0.7, glassTintMac: 0 });

function tintFloor(key) { return TINT_FLOOR[key] || 0; }

function effectiveTint(key, stored, chosen, def) {
  const floor = tintFloor(key);
  const n = Number(stored);
  if (stored === undefined || stored === null || stored === '' || !Number.isFinite(n)) return Math.max(floor, def);
  if (!chosen && (OLD_TINT_DEFAULTS[key] || []).some((d) => Math.abs(d - n) < 1e-9)) return Math.max(floor, def);
  return Math.min(1, Math.max(floor, n));
}

module.exports = { OLD_TINT_DEFAULTS, TINT_FLOOR, tintFloor, effectiveTint };
