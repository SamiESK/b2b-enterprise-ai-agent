'use strict';


const MEETING_MIC = [
  { re: /zoom/i,                     name: 'Zoom' },
  { re: /teams|ms-teams/i,           name: 'Microsoft Teams' },
  { re: /slack/i,                    name: 'Slack Huddle' },
  { re: /webex|cisco-systems\.spark/i, name: 'Webex' },
  { re: /discord/i,                  name: 'Discord' },
];
const SELF = require('./ownApp').anyRe();

function getMicMeetingApp(state) {
  try {
    if (process.platform === 'win32') {
      const { getActiveMicApps } = require('./winMic');
      for (const appKey of getActiveMicApps()) {
        if (SELF.test(appKey)) continue;
        for (const m of MEETING_MIC) if (m.re.test(appKey)) return m.name;
      }
      return null;
    }
    if (process.platform === 'darwin') {
      const { getActiveMicApps, isInputInUse } = require('./macMic');

      const apps = getActiveMicApps();
      if (apps !== null) {
        for (const bundleId of apps) {
          if (SELF.test(bundleId)) continue;
          for (const m of MEETING_MIC) if (m.re.test(bundleId)) return m.name;
        }
        return null;
      }

      if (!isInputInUse()) return null;
      for (const a of (state && state.recentApps) || []) {
        const hay = ((a.displayName || a.name || '') + ' ' + (a.appName || '') + ' ' + (a.exePath || '')).toLowerCase();
        if (SELF.test(hay)) continue;
        for (const m of MEETING_MIC) if (m.re.test(hay)) return m.name;
      }
      return null;
    }
  } catch { }
  return null;
}

const BROWSER_MIC = /chrome|chromium|msedge|edgemac|brave|vivaldi|opera|webkit|safari|firefox/i;

function isBrowserMicActive(state) {
  try {
    if (process.platform === 'win32') {
      const { getActiveMicApps } = require('./winMic');
      return getActiveMicApps().some((k) => !SELF.test(k) && BROWSER_MIC.test(k));
    }
    if (process.platform === 'darwin') {
      const { getActiveMicApps, isInputInUse } = require('./macMic');
      const apps = getActiveMicApps();
      if (apps !== null) return apps.some((b) => !SELF.test(b) && BROWSER_MIC.test(b));
      return !!isInputInUse();
    }
  } catch { }
  return false;
}

function detectActiveMeeting(state, deps = {}) {
  const micApp = deps.micApp !== undefined ? deps.micApp : getMicMeetingApp(state);
  if (micApp) return micApp;
  const titleApp = deps.titleApp !== undefined ? deps.titleApp : require('./meetingCapture').detectMeetingApp(state);
  const browserMic = deps.browserMic !== undefined ? deps.browserMic : isBrowserMicActive(state);
  if (!browserMic) return null;
  if (titleApp) return titleApp;
  const urlApp = deps.urlApp !== undefined ? deps.urlApp : require('./browserCallTabs').current(_browserMicApps());
  return urlApp || null;
}

function _browserMicApps() {
  try {
    if (process.platform !== 'darwin') return [];
    const apps = require('./macMic').getActiveMicApps();
    return (apps || []).filter((b) => !SELF.test(b) && BROWSER_MIC.test(b));
  } catch { return []; }
}

module.exports = { getMicMeetingApp, isBrowserMicActive, detectActiveMeeting, BROWSER_MIC };
