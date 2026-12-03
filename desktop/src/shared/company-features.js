
export function featureOff(name) {
  try {
    const b = window.qmBrand && window.qmBrand.get();
    return !!(b && b.enterprise && Array.isArray(b.off) && b.off.includes(name));
  } catch { return false; }
}

export const FEATURE_VIEWS = Object.freeze({
  meetingsView: 'meetings', quickDotView: 'quickDot',
  dictationsView: 'voice', dictionaryView: 'voice', snippetsView: 'voice',
});

export function viewOff(viewId) {
  const f = FEATURE_VIEWS[viewId];
  return !!(f && featureOff(f));
}
