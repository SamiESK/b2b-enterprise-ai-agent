import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const { detectMeetingApp } = require_(path.join(desktopRoot, 'lib/meetingCapture.js'));

const st = (...titles) => ({ recentApps: titles.map((t) => ({ displayName: t })) });

describe('detectMeetingApp — Google Meet', () => {
  it('matches the title Meet actually sets during a call', () => {
    expect(detectMeetingApp(st('Meet - wfm-odhw-myr'))).toBe('Google Meet');
  });

  it('matches an en-dash separator too', () => {
    expect(detectMeetingApp(st('Meet – abc-defg-hij'))).toBe('Google Meet');
    expect(detectMeetingApp(st('Meet — abc-defg-hij'))).toBe('Google Meet');
  });

  it('matches when the title carries the full URL', () => {
    expect(detectMeetingApp(st('meet.google.com/abc-defg-hij'))).toBe('Google Meet');
  });

  it('does NOT match a Meet tab that is merely open', () => {
    expect(detectMeetingApp(st('Google Meet'))).toBeNull();
    expect(detectMeetingApp(st('Meet'))).toBeNull();
    expect(detectMeetingApp(st('meet.google.com'))).toBeNull();
  });

  it('does NOT match a Gmail video-call invitation', () => {
    expect(detectMeetingApp(st(
      'Happening now: madesawy@gmail.com is inviting you to a video call - seskirjeh@gmail.com - Gmail'
    ))).toBeNull();
  });

  it('does not mistake a near-miss code for a meeting', () => {
    expect(detectMeetingApp(st('Meet - ab-cdef-ghi'))).toBeNull();
    expect(detectMeetingApp(st('Meet - abc-defg-hijk'))).toBeNull();
  });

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
