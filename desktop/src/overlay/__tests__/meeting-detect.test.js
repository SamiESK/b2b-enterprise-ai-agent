import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const { detectMeetingApp } = require_(path.join(desktopRoot, 'lib/meetingCapture.js'));

/** The shape the poller actually passes: `state.recentApps`, window titles in
 *  `displayName`. */
const st = (...titles) => ({ recentApps: titles.map((t) => ({ displayName: t })) });

describe('detectMeetingApp — Google Meet', () => {
  /**
   * THE FIELD REPORT, PINNED.
   *
   * Joined a Meet in Safari; the poller logged, in the same line:
   *   [meeting] detect: match=none · mic=1 process(es): com.apple.WebKit.GPU
   *             · titles=Meet - wfm-odhw-myr
   *
   * The title with the live meeting code was RIGHT THERE and the detector
   * returned null, because it only ever looked for the code inside a full
   * `meet.google.com/…` URL — a string a window title never contains (see the
   * Google Meet block in meetingCapture.js).
   */
  it('matches the title Meet actually sets during a call', () => {
    expect(detectMeetingApp(st('Meet - wfm-odhw-myr'))).toBe('Google Meet');
  });

  // Chrome renders the separator as an en dash where Safari uses a hyphen. A
  // pattern that knows only one of them fails silently on the other browser,
  // which is the same class of bug as the one above.
  it('matches an en-dash separator too', () => {
    expect(detectMeetingApp(st('Meet – abc-defg-hij'))).toBe('Google Meet');
    expect(detectMeetingApp(st('Meet — abc-defg-hij'))).toBe('Google Meet');
  });

  it('matches when the title carries the full URL', () => {
    expect(detectMeetingApp(st('meet.google.com/abc-defg-hij'))).toBe('Google Meet');
  });

  // THE GUARD THAT MAKES THE TITLE PATH SAFE. The code is the whole signal:
  // an open-but-idle Meet tab has none, so "Meet is open" can never be read as
  // "you are in a call" — the same rule the Zoom/Slack branches enforce.
  it('does NOT match a Meet tab that is merely open', () => {
    expect(detectMeetingApp(st('Google Meet'))).toBeNull();
    expect(detectMeetingApp(st('Meet'))).toBeNull();
    expect(detectMeetingApp(st('meet.google.com'))).toBeNull();
  });

  // Straight from the same log, one poll earlier. An invitation is not a call.
  it('does NOT match a Gmail video-call invitation', () => {
    expect(detectMeetingApp(st(
      'Happening now: madesawy@gmail.com is inviting you to a video call - seskirjeh@gmail.com - Gmail'
    ))).toBeNull();
  });

  it('does not mistake a near-miss code for a meeting', () => {
    expect(detectMeetingApp(st('Meet - ab-cdef-ghi'))).toBeNull();     // 2-4-3
    expect(detectMeetingApp(st('Meet - abc-defg-hijk'))).toBeNull();   // 3-4-4
  });

  // The detector runs on whatever the focus tracker reports; a state object
  // with no recentApps must not throw the poller.
  it('tolerates a state without recentApps', () => {
    expect(detectMeetingApp({})).toBeNull();
  });
});

describe('detectMeetingApp — the native apps', () => {
  it('matches an in-call window, not an open app', () => {
    expect(detectMeetingApp(st('Zoom Meeting'))).toBe('Zoom');
    expect(detectMeetingApp(st('Zoom Workplace'))).toBeNull();
    expect(detectMeetingApp(st('Microsoft Teams'))).toBeNull();
    expect(detectMeetingApp(st('Meeting | Microsoft Teams'))).toBe('Microsoft Teams');
    expect(detectMeetingApp(st('Slack | general'))).toBeNull();
    expect(detectMeetingApp(st('Huddle in #general — Slack'))).toBe('Slack Huddle');
  });

  it('finds the meeting among several tracked windows', () => {
    expect(detectMeetingApp(st('.env — QuickMind', 'Safari', 'Meet - wfm-odhw-myr')))
      .toBe('Google Meet');
  });
});
