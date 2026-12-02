
export const SCALE_MIN = 0.8;
export const SCALE_MAX = 1.358;

const clamp01 = (v) => Math.min(100, Math.max(0, v));

export function scaleFromPercent(percent) {
  const p = clamp01(Number(percent));
  if (!Number.isFinite(p)) return 1;
  return SCALE_MIN + (p / 100) * (SCALE_MAX - SCALE_MIN);
}

export function percentFromScale(scale) {
  const s = Number(scale);
  if (!Number.isFinite(s)) return Math.round(percentFromScale(1));
  return Math.round(clamp01(((s - SCALE_MIN) / (SCALE_MAX - SCALE_MIN)) * 100));
}
