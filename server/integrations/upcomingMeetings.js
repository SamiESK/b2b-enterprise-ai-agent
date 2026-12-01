'use strict';

/**
 * upcomingMeetings.js — the user's next meetings, for the desktop's menu bar
 * menu: the next meeting (and its countdown beside the icon), and the day's
 * list. Pure: Google Calendar events in, menu-ready meetings out, so every
 * rule here is unit-tested directly (server/__tests__/upcoming-meetings.test.js).
 *
 * What is not a meeting to show is dropped: cancelled events, all-day events
 * (a birthday, a holiday, out of office), focus time and working location,
 * and anything the user declined.
 *
 * Links come from an event the user's calendar holds, which anyone who invites
 * them can write. So only https links on the known meeting hosts are kept as a
 * join link, and only Google's own event page as the calendar link: nothing
 * else in a description ever becomes something the app opens.
 */

const JOIN_HOSTS = [
  [/^https:\/\/meet\.google\.com\/[a-z0-9-]+/i, 'Google Meet'],
  [/^https:\/\/([a-z0-9-]+\.)?zoom\.us\/(j|my|w|s)\/[\w?=&.-]+/i, 'Zoom'],
  [/^https:\/\/teams\.(microsoft|live)\.com\/(l\/meetup-join|meet)\/\S+/i, 'Teams'],
  [/^https:\/\/([a-z0-9-]+\.)?webex\.com\/\S+/i, 'Webex'],
];
const URL_RE = /https:\/\/[^\s<>"'()]+/gi;
const CALENDAR_PAGE_RE = /^https:\/\/(www\.)?google\.com\/calendar\/event\?eid=[\w-]+/;

/** The link that joins the call, and whose call it is; null when there is none. */
function joinLink(e) {
  const ev = e || {};
  const candidates = [];
  if (typeof ev.hangoutLink === 'string') candidates.push(ev.hangoutLink);
  const points = (ev.conferenceData && ev.conferenceData.entryPoints) || [];
  for (const p of points) if (p && p.entryPointType === 'video' && typeof p.uri === 'string') candidates.push(p.uri);
  for (const text of [ev.location, ev.description]) {
    for (const m of String(text || '').matchAll(URL_RE)) candidates.push(m[0]);
  }
  for (const raw of candidates) {
    const url = String(raw).trim().replace(/[.,;:!]+$/, '');
    if (url.length > 600) continue;
    const hit = JOIN_HOSTS.find(([re]) => re.test(url));
    if (hit) return { url, provider: hit[1] };
  }
  return null;
}

/** A Google Calendar event as the menu shows it, or null when it is not one to show. */
function toMeeting(e) {
  if (!e || typeof e !== 'object' || e.status === 'cancelled') return null;
  if (!e.start || typeof e.start.dateTime !== 'string') return null;      // all-day
  if (e.eventType && e.eventType !== 'default') return null;             // focus time, out of office…
  const self = (Array.isArray(e.attendees) ? e.attendees : []).find((a) => a && a.self);
  if (self && self.responseStatus === 'declined') return null;
  const join = joinLink(e);
  return {
    id: String(e.id || '').slice(0, 200),
    title: String(e.summary || 'Untitled').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled',
    start: e.start.dateTime,
    end: (e.end && typeof e.end.dateTime === 'string') ? e.end.dateTime : null,
    joinUrl: join ? join.url : null,
    provider: join ? join.provider : null,
    calendarUrl: typeof e.htmlLink === 'string' && CALENDAR_PAGE_RE.test(e.htmlLink) ? e.htmlLink : null,
  };
}

/** The meetings not over yet, soonest first. */
function upcomingFrom(items, { now = new Date(), max = 10 } = {}) {
  const at = now.getTime();
  return (Array.isArray(items) ? items : [])
    .map(toMeeting)
    .filter(Boolean)
    .filter((m) => {
      const end = m.end ? Date.parse(m.end) : Date.parse(m.start) + 30 * 60 * 1000;
      return Number.isFinite(end) && end > at;
    })
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .slice(0, max);
}

module.exports = { joinLink, toMeeting, upcomingFrom };
