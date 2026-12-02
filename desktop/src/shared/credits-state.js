
export const NEAR_AT = 0.8;

export function creditState({ used = 0, available = 0 } = {}) {
  const u = Math.max(0, Number(used) || 0);
  const a = Math.max(0, Number(available) || 0);
  if (a <= 0) return { state: 'ok', frac: 0 };
  const frac = Math.min(1, u / a);
  if (u >= a) return { state: 'out', frac: 1 };
  if (frac >= NEAR_AT) return { state: 'near', frac };
  return { state: 'ok', frac };
}

export function resetDayLabel(periodEnd, { locale, timeZone } = {}) {
  if (!periodEnd) return null;
  const d = new Date(periodEnd);
  if (!Number.isFinite(d.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone }).format(d);
}
