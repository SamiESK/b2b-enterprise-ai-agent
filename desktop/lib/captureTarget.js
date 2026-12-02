'use strict';

function pickRetargetHwnd({ lastFocusedApp, recentApps, isOwn = () => false } = {}) {
  const usable = (h) => !!h && String(h) !== '0' && !isOwn(h);
  const last = lastFocusedApp && lastFocusedApp.platform === 'win32' ? lastFocusedApp.hwnd : null;
  if (usable(last)) return String(last);
  for (const a of Array.isArray(recentApps) ? recentApps : []) {
    if (a && usable(a.hwnd)) return String(a.hwnd);
  }
  return 0;
}

module.exports = { pickRetargetHwnd };
