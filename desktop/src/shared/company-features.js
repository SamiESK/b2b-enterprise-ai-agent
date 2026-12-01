/* What a company's own app leaves out: meetings and MagicDot
 * (lib/companyFeatures.js, ADR 0037 addendum 2026-11-08).
 *
 * The list comes from main as the brand's `off` (lib/brand.js), and only a
 * company's app has a brand (brand-preload.js). brand-preload.js hides every
 * element marked data-qm-feature="<name>"; this is for what a page decides in
 * code: a view it does not open, a list it does not draw, a sentence it says
 * without meetings. QuickMind's own app has every feature.
 */

/** Is `name` ('meetings' | 'quickDot') left out of this app? */
export function featureOff(name) {
  try {
    const b = window.qmBrand && window.qmBrand.get();
    return !!(b && b.enterprise && Array.isArray(b.off) && b.off.includes(name));
  } catch { return false; }
}

/** The main window's views that belong to a feature. */
export const FEATURE_VIEWS = Object.freeze({ meetingsView: 'meetings', quickDotView: 'quickDot' });

/** Is this main-window view one of a feature this app leaves out? */
export function viewOff(viewId) {
  const f = FEATURE_VIEWS[viewId];
  return !!(f && featureOff(f));
}
