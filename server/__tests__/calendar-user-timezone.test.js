import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const FETCH = read('integrations', 'dataFetchers.js');
const ACTIONS = read('integrations', 'actions.js');
const AI = read('routes', 'ai.js');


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
    const fn = FETCH.slice(FETCH.indexOf('if (actionLines.length)'));
    expect(fn).toMatch(/IF — and only if — the "Google Calendar display timezone" above is a DIFFERENT zone/);
    expect(fn).toMatch(/you can change that in Google Calendar settings/);
    expect(fn).toMatch(/Say nothing about timezones when the two match/);
  });

  it('the action contract says the same thing', () => {
    const caps = ACTIONS.slice(ACTIONS.indexOf('const ACTION_CAPABILITIES'), ACTIONS.indexOf('module.exports'));
    expect(caps).toMatch(/THE USER SAID, in THEIR OWN timezone/);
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
    const start = FETCH.indexOf('async function fetchGoogleContext');
    const end = FETCH.indexOf('if (GOOGLE_RESTRICTED_READS) try {', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = FETCH.slice(start, end);
    expect((fn.match(/apiFetch\(/g) || []).length).toBe(1);
  });
});

describe('the calendar\'s own zone is demoted to what it actually is', () => {
  const start = FETCH.indexOf('async function fetchGoogleContext');
  const end = FETCH.indexOf('if (GOOGLE_RESTRICTED_READS) try {', start);
  const fn = FETCH.slice(start, end);

  it('finds the calendar part of the fetch', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it('still reported, because the listed event times are drawn in it', () => {
    expect(fn).toContain('const calTz = calRes.data.timeZone;');
    expect(fn).toMatch(/Google Calendar display timezone/);
  });

  it('but explicitly NOT the zone to create events in', () => {
    expect(fn).toMatch(/Do NOT create events in this zone — use the user's own timezone/);
    expect(FETCH).not.toMatch(/must be expressed in THIS zone/);
  });
});
