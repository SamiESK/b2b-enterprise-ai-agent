'use strict';


const MEETING_CAPTURE_ENABLED = process.env.MEETING_CAPTURE_ENABLED !== 'false';

async function captureSystemAudio() {
  if (process.platform === 'win32') {
    return { sourceId: 'screen:0:0' };
  }
  if (process.platform === 'darwin') {
    return null;
  }
  return null;
}

function warmupSystemSource() {}

function checkSupport() {
  if (!MEETING_CAPTURE_ENABLED) {
    return { supported: false, reason: 'Meeting capture is disabled (MEETING_CAPTURE_ENABLED=false)' };
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return { supported: false, reason: 'Meeting capture is only available on Windows and macOS' };
  }
  return { supported: true };
}

const MEET_URL   = /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i;
const MEET_TITLE = /\bmeet\b[\s\u2010-\u2015-]+[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i;

const IN_CALL_TITLE = Object.freeze({
  'Zoom':            (t) => /\bzoom\b/.test(t)   && /\b(meeting|webinar)\b/.test(t),
  'Microsoft Teams': (t) => /\bteams?\b/.test(t) && /\b(meeting|call|huddle)\b/.test(t),
  'Slack Huddle':    (t) => /\bslack\b/.test(t)  && /huddle/.test(t),
  'Google Meet':     (t) => MEET_URL.test(t) || MEET_TITLE.test(t),
});

function isInCallTitle(appName, title) {
  const fn = IN_CALL_TITLE[appName];
  if (!fn) return false;
  return fn(String(title || '').toLowerCase());
}

function detectMeetingApp(state) {
  const apps = state.recentApps || [];

  for (const a of apps) {
    const title = (a.displayName || a.name || '').toLowerCase();
    const exe   = (a.exePath || '').toLowerCase();
    if (isInCallTitle('Zoom', title)
        || (/zoom\.exe|zoom\.us/.test(exe) && /\b(meeting|webinar)\b/.test(title))) return 'Zoom';
    if (isInCallTitle('Microsoft Teams', title)
        || (/teams\.exe|ms-teams/.test(exe) && /\b(meeting|call|huddle)\b/.test(title))) return 'Microsoft Teams';
    if (isInCallTitle('Slack Huddle', title)
        || (/slack\.exe/.test(exe) && /huddle/.test(title))) return 'Slack Huddle';
  }

  for (const a of apps) {
    if (isInCallTitle('Google Meet', a.displayName || a.name || '')) return 'Google Meet';
  }

  return null;
}

module.exports = {
  captureSystemAudio, checkSupport, detectMeetingApp, warmupSystemSource,
  MEETING_CAPTURE_ENABLED,
  isInCallTitle, IN_CALL_TITLE,
  MEET_URL,
};
