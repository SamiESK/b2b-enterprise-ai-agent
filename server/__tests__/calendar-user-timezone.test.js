import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const FETCH = read('integrations', 'dataFetchers.js');
const ACTIONS = read('integrations', 'actions.js');
const AI = read('routes', 'ai.js');

// ── "2PM" MEANS 2PM WHERE THE USER IS SITTING ───────────────────────────────
//
// Two wrong answers were tried before this one.
//
// First the model was told only the DEVICE clock and instructed to bake a UTC
// offset into start/end. Correct instant, but a user whose calendar grid is
// drawn in UTC saw the event at 6pm and called it wrong — fairly, since the
// number on the grid is the only number visible.
//
// Then the CALENDAR's zone was made authoritative. That is worse: it does not
// move the label, it moves the MEETING. "2pm" resolved against a UTC calendar
// is 10am Eastern — an event four hours from when the user meant it.
//
// The user settled it: their own clock wins. start/end carry the hour they
// said, with their IANA zone alongside, and the app does not lecture them
// about how that renders elsewhere. A calendar set to the wrong zone is a
// Google setting to fix, not a reason to move someone's meeting.

describe('events are created in the USER\'s timezone', () => {
  it('the user\'s IANA zone reaches the prompt builder', () => {
    expect(AI).toMatch(/formatIntegrationContext\(_intLinesEffective, connectedProviders, mcpServers, clientTz \|\| ''\)/);
    expect(FETCH).toMatch(/function formatIntegrationContext\(lines, connectedProviders = \[\], mcpServers = \[\], userTz = ''\)/);
  });

  it('the ACTIONS block names the user\'s zone and forbids shifting the hour', () => {
    const fn = FETCH.slice(FETCH.indexOf('if (actionLines.length)'));
    expect(fn).toMatch(/EVENT TIMES ARE THE USER'S OWN CLOCK/);
    expect(fn).toMatch(/timeZone:"\$\{userTz\}"/);
    expect(fn).toMatch(/NEVER shift the hour into the calendar's display zone or into UTC/);
    expect(fn).toMatch(/the number the user said is the number that must appear in start\/end/);
  });

  it('warns about a zone mismatch ACTIONABLY, and only when there is one', () => {
    // "it will appear at 6:00 PM UTC" was accurate and useless — it read as the
    // app doing something strange. The event is right; the GRID is what misleads,
    // and that is a Google setting, so the note has to name it.
    const fn = FETCH.slice(FETCH.indexOf('if (actionLines.length)'));
    expect(fn).toMatch(/IF — and only if — the "Google Calendar display timezone" above is a DIFFERENT zone/);
    expect(fn).toMatch(/you can change that in Google Calendar settings/);
    expect(fn).toMatch(/Say nothing about timezones when the two match/);
  });

  it('the action contract says the same thing', () => {
    const caps = ACTIONS.slice(ACTIONS.indexOf('const ACTION_CAPABILITIES'), ACTIONS.indexOf('module.exports'));
    expect(caps).toMatch(/THE USER SAID, in THEIR OWN timezone/);
    // The description lives in a single-quoted JS string, so reading the file
    // as TEXT shows the escape: calendar\'s. Allow it.
    expect(caps).toMatch(/Never shift the hour into the calendar\\?'s display zone or into UTC/);
  });
});

describe('the zone reaches Google as a dateTime+timeZone pair', () => {
  it('create pairs them on both ends', () => {
    const fn = ACTIONS.slice(ACTIONS.indexOf('async function googleCreateCalendarEvent'), ACTIONS.indexOf('async function googleUpdateCalendarEvent'));
    expect(fn).toContain('const { title, start, end, description, attendees, timeZone } = payload;');
    expect(fn).toContain('start:       { dateTime: start, ...(timeZone ? { timeZone } : {}) },');
    expect(fn).toContain('end:         { dateTime: end,   ...(timeZone ? { timeZone } : {}) },');
  });

  it('update does too, and only for the ends it is actually patching', () => {
    const fn = ACTIONS.slice(ACTIONS.indexOf('async function googleUpdateCalendarEvent'), ACTIONS.indexOf('async function googleDeleteCalendarEvent'));
    expect(fn).toContain('const _tz = timeZone ? { timeZone } : {};');
    expect(fn).toContain('patch.start       = { dateTime: start, ..._tz };');
    expect(fn).toContain('patch.end         = { dateTime: end,   ..._tz };');
    expect(fn).toMatch(/if \(start !== undefined\)/);
    expect(fn).toMatch(/if \(end\s+!== undefined\)/);
  });

  it('omitting the zone stays valid — an offset-bearing dateTime is already absolute', () => {
    const fn = ACTIONS.slice(ACTIONS.indexOf('async function googleCreateCalendarEvent'), ACTIONS.indexOf('async function googleUpdateCalendarEvent'));
    expect(fn).toMatch(/\.\.\.\(timeZone \? \{ timeZone \} : \{\}\)/);
  });

  it('the calendar zone is read off the response already being made — no extra call', () => {
    const fn = FETCH.slice(FETCH.indexOf('async function fetchGoogleContext'), FETCH.indexOf('// Gmail:'));
    expect((fn.match(/apiFetch\(/g) || []).length).toBe(1);
  });
});

describe('the calendar\'s own zone is demoted to what it actually is', () => {
  const fn = FETCH.slice(FETCH.indexOf('async function fetchGoogleContext'), FETCH.indexOf('// Gmail:'));

  it('still reported, because the listed event times are drawn in it', () => {
    expect(fn).toContain('const calTz = calRes.data.timeZone;');
    expect(fn).toMatch(/Google Calendar display timezone/);
  });

  it('but explicitly NOT the zone to create events in', () => {
    expect(fn).toMatch(/Do NOT create events in this zone — use the user's own timezone/);
    // the previous, wrong instruction is gone
    expect(FETCH).not.toMatch(/must be expressed in THIS zone/);
  });
});
