const DARK = Object.freeze({ r: 18, g: 18, b: 18 });
export const T_MIN = 0;
const LIQUID_KNEE_T = 0.6;
const LIQUID_KNEE_A = 0.33;
const LIQUID_MAX_A = 0.92;

const round3 = (n) => Math.round(n * 1000) / 1000;

export function clampT(t) {
  const n = Number(t);
  if (t === null || t === undefined || t === '' || !Number.isFinite(n)) return null;
  return Math.max(T_MIN, Math.min(1, n));
}

export function shade(t, { liquid = false } = {}) {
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

export function css(t, opts) {
  const s = shade(t, opts);
  return s ? `rgba(${s.r},${s.g},${s.b},${s.a})` : null;
}

