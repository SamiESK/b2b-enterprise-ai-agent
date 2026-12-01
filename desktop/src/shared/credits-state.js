/* ══ PREMIUM CREDITS: WHEN TO OFFER PACKS ══
 *
 * The Subscription card used to show three credit-pack buttons to every paying
 * user, at 21% used as much as at 99%. It read as an upsell to people nowhere
 * near a limit. Now the card stays quiet until it matters:
 *
 *   ok    under 80% used   usage bar and reset date, no packs
 *   near  80–99%           a one-line notice with an "Add credits" link
 *   out   100%             the notice says so and the packs are open
 *
 * `used` and `available` are the server's own numbers (routes/subscription.js
 * creditBreakdown): available is the plan pool plus bought credits carried in,
 * the same allowance planGate.allowPremium enforces with.
 *
 * Pure, so it is tested directly (desktop/src/overlay/__tests__/credits-state.test.js).
 */

export const NEAR_AT = 0.8;

/** 'ok' | 'near' | 'out', and the fraction used (0..1). */
export function creditState({ used = 0, available = 0 } = {}) {
  const u = Math.max(0, Number(used) || 0);
  const a = Math.max(0, Number(available) || 0);
  if (a <= 0) return { state: 'ok', frac: 0 };
  const frac = Math.min(1, u / a);
  if (u >= a) return { state: 'out', frac: 1 };
  if (frac >= NEAR_AT) return { state: 'near', frac };
  return { state: 'ok', frac };
}

/** "Oct 12" for a billing-period end, or null when there is none. */
export function resetDayLabel(periodEnd, { locale, timeZone } = {}) {
  if (!periodEnd) return null;
  const d = new Date(periodEnd);
  if (!Number.isFinite(d.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone }).format(d);
}
