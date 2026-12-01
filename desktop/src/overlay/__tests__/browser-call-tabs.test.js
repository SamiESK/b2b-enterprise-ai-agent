import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * FIELD REPORT (2026-09-28): a Google Meet call in Safari was never offered
 * for recording and, recorded by hand, got no names (`app: null`). Safari with
 * a profile titles its window with the PROFILE's name ("Ahmad Al-Essawy US"),
 * so the title detector never saw "Meet - abc-defg-hij". Safari was holding the
 * mic the whole time (com.apple.WebKit.GPU). Now: browser holds the mic + a
 * live call in what it shows = a meeting, named for the prompt and the
 * recording. What it shows is read through Accessibility (2026-10-29), not
 * asked of the browser in AppleScript.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const T = require_(path.join(DESKTOP, 'lib/browserCallTabs.js'));
const { detectActiveMeeting } = require_(path.join(DESKTOP, 'lib/micUsage.js'));

describe('callFromUrls: a call URL, not the product home page', () => {
  it('finds a live Meet, Zoom web or Teams call', () => {
    expect(T.callFromUrls(['https://mail.google.com/', 'https://meet.google.com/wfm-odhw-myr?authuser=1'])).toBe('Google Meet');
    expect(T.callFromUrls(['https://app.zoom.us/wc/81234567890/join'])).toBe('Zoom');
    expect(T.callFromUrls(['https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc'])).toBe('Microsoft Teams');
  });

  it('ignores the home pages and look-alikes', () => {
    expect(T.callFromUrls(['https://meet.google.com/', 'https://meet.google.com/landing'])).toBe(null);
    expect(T.callFromUrls(['https://zoom.us/', 'https://teams.microsoft.com/v2/'])).toBe(null);
    expect(T.callFromUrls(['https://meet.google.com/ab-cdef-ghi'])).toBe(null);
    expect(T.callFromUrls([])).toBe(null);
  });
});

describe('the browser asked is the one holding the mic', () => {
  it('maps the capturing helper to its browser', () => {
    expect(T.browsersForMicApps(['com.apple.WebKit.GPU'])).toEqual(['Safari']);
    expect(T.browsersForMicApps(['com.google.Chrome.helper', 'com.microsoft.edgemac.helper'])).toEqual(['Google Chrome', 'Microsoft Edge']);
    expect(T.browsersForMicApps(['us.zoom.xos'])).toEqual([]);
  });

  it('never asks the browser in AppleScript: no Automation prompt, nothing launched', () => {
    const src = readFileSync(path.join(DESKTOP, 'lib/browserCallTabs.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(src).not.toMatch(/osascript|tell application/);
    expect(T.tabUrlsScript).toBeUndefined();
  });
});

describe('callFromWindows: what the browser shows through Accessibility', () => {
  it('a page at a call\'s address, in any window', () => {
    expect(T.callFromWindows([
      { title: 'Inbox', urls: ['https://mail.google.com/'], tabs: ['Inbox'] },
      { title: 'Ahmad Al-Essawy US', urls: ['https://meet.google.com/abc-defg-hij'], tabs: [] },
    ])).toBe('Google Meet');
  });

  it('a call in a tab behind another one still names itself in the tab strip', () => {
    expect(T.callFromWindows([{ title: 'Project plan - Google Docs', urls: ['https://docs.google.com/x'], tabs: ['Project plan - Google Docs', 'Meet - abc-defg-hij'] }])).toBe('Google Meet');
    expect(T.callFromWindows([{ title: 'Zoom Meeting', urls: [], tabs: [] }])).toBe('Zoom');
  });

  it('a Meet home page, a landing tab or nothing at all is no call', () => {
    expect(T.callFromWindows([{ title: 'Google Meet', urls: ['https://meet.google.com/'], tabs: ['Google Meet'] }])).toBe(null);
    expect(T.callFromWindows([])).toBe(null);
    expect(T.callFromWindows(null)).toBe(null);
    expect(T.callFromWindows([null, 'x'])).toBe(null);
  });
});

describe('current(): answers from a cache, refreshes in the background', () => {
  beforeEach(() => T._reset());

  it('looks at Safari through Accessibility and reports the call', async () => {
    const calls = [];
    const exec = (cmd, args, opts, cb) => { calls.push([cmd, ...args]); cb(null, '4242\n'); };
    const scanned = [];
    const scan = async (pid) => { scanned.push(pid); return { windows: [{ title: 'Ahmad Al-Essawy US', urls: ['https://www.linkedin.com/', 'https://meet.google.com/abc-defg-hij'], tabs: [] }] }; };
    expect(T.current(['com.apple.WebKit.GPU'], { force: true, exec, scan, now: () => 1e12 })).toBe(null); // first call: still looking
    await new Promise((r) => setTimeout(r, 0));
    expect(T.current(['com.apple.WebKit.GPU'], { force: true, exec, scan, now: () => 1e12 })).toBe('Google Meet');
    expect(calls[0]).toEqual(['pgrep', '-x', 'Safari']);
    expect(scanned).toEqual([4242]);
  });

  it('a browser that is not running is never looked at', async () => {
    const exec = (cmd, args, opts, cb) => cb(new Error('exit 1'), '');
    const scan = vi.fn();
    T.current(['com.google.Chrome.helper'], { force: true, exec, scan, now: () => 1e12 });
    await new Promise((r) => setTimeout(r, 0));
    expect(scan).not.toHaveBeenCalled();
  });

  it('says nothing when no browser holds the mic', () => {
    expect(T.current([], { force: true })).toBe(null);
  });
});

describe('detectActiveMeeting uses it only when a browser holds the mic', () => {
  it('a Safari Meet whose window title is the profile name', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: null, browserMic: true, urlApp: 'Google Meet' })).toBe('Google Meet');
  });

  it('a Meet tab left open with nobody on the mic is not a meeting', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: null, browserMic: false, urlApp: 'Google Meet' })).toBe(null);
  });

  it('a browser on the mic with no call anywhere is not a meeting', () => {
    expect(detectActiveMeeting({}, { micApp: null, titleApp: null, browserMic: true, urlApp: null })).toBe(null);
  });

  it('recording start names the meeting the same way the prompt did', () => {
    const ipc = readFileSync(path.join(DESKTOP, 'ipc/meeting.js'), 'utf8');
    expect(ipc).toMatch(/const appContext = detectActiveMeeting\(state\) \|\| detectMeetingApp\(state\);/);
  });
});
