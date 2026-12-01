'use strict';

/**
 * A GLASS TINT NOBODY CHOSE IS THE DEFAULT.
 *
 * "Make the default tint be 0 … for all" (2026-10-09). Every sign-in writes
 * every default into the store (ipc/settings.js resetUserSettings), and the
 * next push sends them to the cloud, so nearly every account holds the
 * default OF ITS DAY as if it had been picked: a new default would have
 * reached new accounts only.
 *
 * So a stored value equal to an old default reads as today's default until
 * the slider is moved (glassTintChosen, which syncs with the tint). Any other
 * stored value was a choice, and stands. The old defaults: on macOS 0.86, then
 * 60, then 50; on Windows the acrylic's own 0.349, then 0 (today's is 60).
 */
const OLD_TINT_DEFAULTS = Object.freeze({
  glassTintMac: Object.freeze([0.86, 0.6, 0.5]),
  glassTint: Object.freeze([0.349, 0, 0.6]),
});

/**
 * THE WINDOWS FLOOR: 70. "If I put the tint all the way to 0 … this is behind
 * the white background. That makes absolutely no sense. … 70% is the minimum,
 * and the max can go to 100" (2026-11-08, with a screenshot of the main
 * window washed out to unreadable over a white page). Windows' acrylic, under
 * a thin shade, lets a bright window behind it through, so below 70 the
 * text has nothing to stand on. A stored value below it (anyone who chose 0,
 * or a default of an earlier day) reads as 70. macOS keeps 0 to 100: its 0 is
 * the bare liquid glass, chosen on purpose.
 */
const TINT_FLOOR = Object.freeze({ glassTint: 0.7, glassTintMac: 0 });

/** The lowest tint `key`'s platform may show. */
function tintFloor(key) { return TINT_FLOOR[key] || 0; }

/**
 * The tint to show. Pure.
 * @param {'glassTintMac'|'glassTint'} key  this platform's key
 * @param {*} stored   what the store holds for it
 * @param {boolean} chosen  whether the slider was ever moved (glassTintChosen)
 * @param {number} def  today's default for the key
 */
function effectiveTint(key, stored, chosen, def) {
  const floor = tintFloor(key);
  const n = Number(stored);
  if (stored === undefined || stored === null || stored === '' || !Number.isFinite(n)) return Math.max(floor, def);
  if (!chosen && (OLD_TINT_DEFAULTS[key] || []).some((d) => Math.abs(d - n) < 1e-9)) return Math.max(floor, def);
  return Math.min(1, Math.max(floor, n));
}

module.exports = { OLD_TINT_DEFAULTS, TINT_FLOOR, tintFloor, effectiveTint };
