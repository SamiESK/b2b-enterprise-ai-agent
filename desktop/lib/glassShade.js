'use strict';
const DARK = Object.freeze({ r: 18, g: 18, b: 18 });
const T_MIN = 0;
const LIQUID_KNEE_T = 0.6;
const LIQUID_KNEE_A = 0.33;
const LIQUID_MAX_A = 0.92;

const round3 = (n) => Math.round(n * 1000) / 1000;

function clampT(t) {
  const n = Number(t);
  if (t === null || t === undefined || t === '' || !Number.isFinite(n)) return null;
  return Math.max(T_MIN, Math.min(1, n));
}

function shade(t, { liquid = false } = {}) {
  const x = clampT(t);
  if (x === null) return null;
  let a = x;
  if (liquid) {
    a = x <= LIQUID_KNEE_T
      ? x * (LIQUID_KNEE_A / LIQUID_KNEE_T)
      : LIQUID_KNEE_A + ((x - LIQUID_KNEE_T) / (1 - LIQUID_KNEE_T)) * (LIQUID_MAX_A - LIQUID_KNEE_A);
  }
  a = round3(a);
  return { ...DARK, a, darkA: a };
}

function css(t, opts) {
  const s = shade(t, opts);
  return s ? `rgba(${s.r},${s.g},${s.b},${s.a})` : null;
}

const READ_TOTAL_AT_KNEE = 0.62;
const READ_PLATE_MAX = round3(1 - (1 - READ_TOTAL_AT_KNEE) / (1 - LIQUID_KNEE_A));
const READ_PLATE_SLOPE = Math.round((READ_PLATE_MAX / LIQUID_KNEE_A) * 10000) / 10000;

function readPlate(t, { liquid = false } = {}) {
  if (!liquid) return 0;
  const s = shade(t, { liquid: true });
  if (!s) return 0;
  return round3(Math.min(READ_PLATE_MAX, s.darkA * READ_PLATE_SLOPE));
}

function readPlateCss(t, opts) {
  const a = readPlate(t, opts);
  return a > 0 ? `rgba(${DARK.r},${DARK.g},${DARK.b},${a})` : 'transparent';
}

module.exports = {
  T_MIN, LIQUID_KNEE_T, LIQUID_KNEE_A, LIQUID_MAX_A, clampT, shade, css,
  READ_TOTAL_AT_KNEE, READ_PLATE_MAX, READ_PLATE_SLOPE, readPlate, readPlateCss,
};
