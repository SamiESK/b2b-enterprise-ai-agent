import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { detectActiveMeeting, BROWSER_MIC } = require_(path.resolve(DESKTOP, 'lib', 'micUsage.js'));

describe('detectActiveMeeting — the one rule for "is a meeting happening"', () => {
  it('a meeting app holding the mic is a meeting, whatever its window is called (Zoom Phone)', () => {
    expect(detectActiveMeeting({}, { micApp: 'Zoom', titleApp: null, browserMic: false })).toBe('Zoom');
    expect(detectActiveMeeting({}, { micApp: 'Microsoft Teams', titleApp: 'Google Meet', browserMic: false })).toBe('Microsoft Teams');
  });

  it('a call-titled window is NOT a meeting on its own — the lobby, an idle Zoom window', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: 'Google Meet', browserMic: false })).toBeNull();
    expect(detectActiveMeeting({}, { micApp: null, titleApp: 'Zoom', browserMic: false })).toBeNull();
    expect(detectActiveMeeting({}, { micApp: null, titleApp: 'Slack Huddle', browserMic: false })).toBeNull();
  });

  it('a call-titled window WHILE a browser holds the mic is a browser-hosted call', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: 'Google Meet', browserMic: true })).toBe('Google Meet');
    expect(detectActiveMeeting({}, { micApp: null, titleApp: 'Zoom', browserMic: true })).toBe('Zoom');
  });

  it('a browser holding the mic with no call-titled window is not a meeting (voice memo, dictation field)', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: null, browserMic: true })).toBeNull();
  });

  it('nothing → null', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: null, browserMic: false })).toBeNull();
  });

  it('recognises the browser processes that actually capture on each OS, and none of the meeting apps', () => {
    for (const k of ['C:#Program Files#Google#Chrome#Application#chrome.exe', 'C:#…#msedge.exe', 'com.google.Chrome.helper',
      'com.microsoft.edgemac.helper', 'com.brave.Browser.helper', 'com.apple.WebKit.GPU', 'org.mozilla.firefox']) {
      expect(BROWSER_MIC.test(k), k).toBe(true);
    }
    for (const k of ['C:#Program Files#Zoom#bin#Zoom.exe', 'us.zoom.xos', 'com.microsoft.teams2', 'com.tinyspeck.slackmacgap']) {
      expect(BROWSER_MIC.test(k), k).toBe(false);
    }
  });
});

describe('ipc/meeting.js uses the gate — for the prompt and for staying alive', () => {
  const src = read('ipc', 'meeting.js');

  it('the prompt poller asks detectActiveMeeting, never the title detector alone', () => {
    const poller = src.slice(src.indexOf('function _startMeetingDetectPoller'), src.indexOf('function _stopMeetingDetectPoller'));
    expect(poller).toContain('const app = detectActiveMeeting(state);');
    expect(poller).toContain('_notifiedApp = detectActiveMeeting(state) || _notifiedApp;');
    expect(poller).not.toMatch(/getMicMeetingApp\(state\) \|\| detectMeetingApp\(state\)/);
  });

  it('the auto-stop watcher treats "the app still holds the mic" as still in the call (Zoom Phone)', () => {
    const watcher = src.slice(src.indexOf('function _startMeetingAppWatcher'), src.indexOf('function _stopMeetingAppWatcher'));
    expect(watcher).toContain('if (getMicMeetingApp(state) === appContext) stillRunning = true;');
    expect(watcher.indexOf('getMicMeetingApp(state) === appContext')).toBeLessThan(watcher.indexOf("isInCallTitle(appContext, w.title)"));
  });
});
