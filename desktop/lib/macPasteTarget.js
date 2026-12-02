'use strict';


const OWN = require('./ownApp').exactRe();

function _appOf(entry) {
  const name = entry && String(entry.appName || entry.name || '').trim();
  return name && !OWN.test(name) ? name : '';
}

function appToActivate(label, { recentApps, lastFocusedApp } = {}) {
  const l = String(label || '').trim();
  const apps = Array.isArray(recentApps) ? recentApps.filter(Boolean) : [];
  if (l) {
    const owner = apps.find((a) => a.displayName === l || a.name === l || a.appName === l);
    const app = _appOf(owner);
    if (app) return app;
  }
  const last = lastFocusedApp && typeof lastFocusedApp.app === 'string' ? lastFocusedApp.app.trim() : '';
  if (last && !OWN.test(last)) return last;
  for (const a of apps) {
    const app = _appOf(a);
    if (app) return app;
  }
  return '';
}

function pasteFailureReason(errText) {
  const s = String(errText || '');
  if (/-1743\b|not authori[sz]ed to send apple ?events/i.test(s)) {
    return 'macOS blocked app control — enable it in Settings → Permissions (Automation).';
  }
  if (/-1719\b|-25211\b|assistive access/i.test(s)) {
    return 'The paste keystroke was blocked (check Accessibility permission).';
  }
  if (/-1728\b|-10814\b|-600\b|can.t get application|isn.t running/i.test(s)) {
    return 'QuickMind couldn\'t bring that app to the front.';
  }
  return 'The paste didn\'t go through.';
}

module.exports = { appToActivate, pasteFailureReason };
