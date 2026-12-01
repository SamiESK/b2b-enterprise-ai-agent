import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const U = require('../integrations/upcomingMeetings');

// The menu bar menu's calendar (desktop lib/trayMenu.js): the next meeting, its
// countdown beside the icon, and the day's list. These pin what counts as a
// meeting, which link joins it, and that nothing an invite says becomes a link
// the app opens unless it is a known meeting host or Google's own event page.

const NOW = new Date('2026-10-09T14:00:00Z');
const ev = (o) => ({
  id: 'e1', status: 'confirmed', summary: 'Design review',
  start: { dateTime: '2026-10-09T14:30:00Z' }, end: { dateTime: '2026-10-09T15:00:00Z' },
  htmlLink: 'https://www.google.com/calendar/event?eid=abc123',
  ...o,
});

describe('what is a meeting to show', () => {
  it('a timed event, with its join link and its calendar page', () => {
    expect(U.toMeeting(ev({ hangoutLink: 'https://meet.google.com/abc-defg-hij' }))).toEqual({
      id: 'e1', title: 'Design review', start: '2026-10-09T14:30:00Z', end: '2026-10-09T15:00:00Z',
      joinUrl: 'https://meet.google.com/abc-defg-hij', provider: 'Google Meet',
      calendarUrl: 'https://www.google.com/calendar/event?eid=abc123',
    });
  });

  it('not: cancelled, all-day, focus time or out of office, or declined', () => {
    expect(U.toMeeting(ev({ status: 'cancelled' }))).toBe(null);
    expect(U.toMeeting(ev({ start: { date: '2026-10-09' }, end: { date: '2026-10-10' } }))).toBe(null);
    expect(U.toMeeting(ev({ eventType: 'focusTime' }))).toBe(null);
    expect(U.toMeeting(ev({ eventType: 'outOfOffice' }))).toBe(null);
    expect(U.toMeeting(ev({ attendees: [{ self: true, responseStatus: 'declined' }] }))).toBe(null);
    expect(U.toMeeting(ev({ attendees: [{ self: true, responseStatus: 'accepted' }] }))).not.toBe(null);
  });

  it('a meeting with no call is still a meeting, with no join link', () => {
    expect(U.toMeeting(ev({ summary: 'Lunch with Alex' }))).toMatchObject({ title: 'Lunch with Alex', joinUrl: null, provider: null });
  });
});

describe('which link joins it', () => {
  it('Meet, the conference entry point, or a Zoom / Teams / Webex link in the invite', () => {
    expect(U.joinLink({ conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+1' }, { entryPointType: 'video', uri: 'https://us02web.zoom.us/j/123456789?pwd=x' }] } }))
      .toEqual({ url: 'https://us02web.zoom.us/j/123456789?pwd=x', provider: 'Zoom' });
    expect(U.joinLink({ description: 'Join: https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0 thanks.' }))
      .toEqual({ url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0', provider: 'Teams' });
    expect(U.joinLink({ location: 'https://acme.webex.com/meet/pat' })).toEqual({ url: 'https://acme.webex.com/meet/pat', provider: 'Webex' });
  });

  it('nothing else an invite says becomes a link: no http, no lookalikes, no other hosts', () => {
    expect(U.joinLink({ description: 'http://meet.google.com/abc-defg-hij' })).toBe(null);
    expect(U.joinLink({ description: 'https://meet.google.com.evil.example/abc' })).toBe(null);
    expect(U.joinLink({ description: 'https://zoom.us.evil.example/j/1' })).toBe(null);
    expect(U.joinLink({ description: 'https://evil.example/zoom.us/j/1' })).toBe(null);
    expect(U.toMeeting(ev({ htmlLink: 'https://evil.example/calendar/event?eid=1' })).calendarUrl).toBe(null);
  });
});

describe('the list', () => {
  it('meetings not over yet, soonest first: one under way stays until it ends', () => {
    const list = U.upcomingFrom([
      ev({ id: 'later', start: { dateTime: '2026-10-09T18:00:00Z' }, end: { dateTime: '2026-10-09T18:30:00Z' } }),
      ev({ id: 'now', start: { dateTime: '2026-10-09T13:30:00Z' }, end: { dateTime: '2026-10-09T14:30:00Z' } }),
      ev({ id: 'over', start: { dateTime: '2026-10-09T12:00:00Z' }, end: { dateTime: '2026-10-09T13:00:00Z' } }),
      ev({ id: 'soon' }),
    ], { now: NOW });
    expect(list.map((m) => m.id)).toEqual(['now', 'soon', 'later']);
  });
});

describe('the endpoint', () => {
  const src = read('routes/integrations.js');
  it('says "not connected" instead of failing, so the menu can offer to connect', () => {
    expect(src).toMatch(/if \(!token\) \{\s*body = \{ connected: false, meetings: \[\] \};/);
    expect(src).toMatch(/e\.status === 401 \|\| e\.status === 403\) body = \{ connected: false, reconnect: true, meetings: \[\] \}/);
  });
  it('asks Google at most every two minutes per user', () => {
    expect(src).toContain('const UPCOMING_TTL_MS = 2 * 60 * 1000;');
    expect(src).toMatch(/if \(hit && Date\.now\(\) - hit\.at < UPCOMING_TTL_MS\) return res\.json\(hit\.body\);/);
  });
  it('the past-notes list can be had without the notes themselves', () => {
    const m = read('routes/meetings.js');
    expect(m).toMatch(/if \(req\.query\.brief === '1'\)/);
    expect(m).toContain("meetings: rows.map((m) => ({ id: m.id, started_at: m.started_at, duration_seconds: m.duration_seconds, title: meetingTitle(m) }))");
  });
  it('both lists say how many there are in all (the desktop sidebar count), and never fail for it', () => {
    const m = read('routes/meetings.js');
    expect(m).toContain("pool.query('SELECT COUNT(*)::int AS n FROM meetings WHERE user_id = $1', [userId])");
    expect(m).toMatch(/\.then\(\(\{ rows \}\) => \(rows\[0\] \? rows\[0\]\.n : 0\)\)\s*\.catch\(\(\) => null\);/);
    expect(m).toContain('title: meetingTitle(m) })), total });');
    expect(m).toContain("res.json({ meetings: rows.map((m) => ({ ...m, title: meetingTitle(m) })), total });");
  });
});
