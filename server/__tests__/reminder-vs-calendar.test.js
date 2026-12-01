import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const ENGINE = read('actionEngine.js');
const AI = read('routes', 'ai.js');
const FETCH = read('integrations', 'dataFetchers.js');

// ── "CREATE ONE FOR TOMORROW AT 1:30PM" MADE A REMINDER ─────────────────────
//
// The user had just asked what was in their Google Calendar, been told it was
// empty, and then said "can u create one called test for tomorrow at 1:30pm".
// "One" plainly meant a calendar event. They got a QuickMind reminder — which
// lives in no calendar, is visible to nobody, and was then described back to
// them as though it had been scheduled.
//
// Nothing in the prompt ranked the two. The REMINDERS instruction is
// unconditional and appears in every request; create_calendar_event only shows
// up inside the ACTIONS block when Google is connected. Facing an ambiguous
// "create one", the model took the instruction that was always there.
//
// The prompt now states the precedence, and says it in the ACTIONS block too
// so the rule is next to the action it governs. (There was a second prompt
// variant with its own wording; nothing sent it, and it is gone: ADR 0033.)

const REMINDERS = ENGINE.slice(ENGINE.indexOf('REMINDERS — you can set reminders'), ENGINE.indexOf('NOTES — you can create'));

describe('the prompt distinguishes a reminder from a calendar event', () => {
  it('this test found the one REMINDERS section', () => {
    expect(REMINDERS.length).toBeGreaterThan(200);
    expect(ENGINE.indexOf('REMINDERS — you can set reminders')).toBe(ENGINE.lastIndexOf('REMINDERS — you can set reminders'));
  });

  it('says a reminder is NOT a calendar event', () => {
    expect(REMINDERS).toMatch(/A REMINDER IS NOT A CALENDAR EVENT/);
  });

  it('routes calendar-shaped requests to create_calendar_event', () => {
    expect(REMINDERS).toMatch(/create_calendar_event/);
    expect(REMINDERS).toMatch(/calendar/i);
  });

  it('resolves the pronoun: "create one" after calendar talk means an event', () => {
    expect(REMINDERS).toMatch(/create one/i);
  });

  it('forbids passing a reminder off as a calendar entry when Google is not connected', () => {
    expect(REMINDERS).toMatch(/If Google Calendar is not connected, say so and offer a reminder — never pass a reminder off as a calendar entry/);
  });

  it('the ACTIONS block states the same precedence, beside the action it governs', () => {
    const fn = FETCH.slice(FETCH.indexOf('if (actionLines.length)'));
    expect(fn).toMatch(/BEAT the \[REMINDER\] block/);
    expect(fn).toMatch(/never a reminder/);
  });
});

describe('remind_at is unambiguous UTC end to end', () => {
  it('the prompt demands the trailing Z, and the example carries one', () => {
    expect(REMINDERS).toMatch(/trailing Z/);
    expect(REMINDERS).toMatch(/2026-06-06T15:00:00Z/);
    // The old example taught the bug by omitting it.
    expect(ENGINE).not.toMatch(/"2026-06-06T15:00:00"/);
  });

  it('the server pins a zone-less value to UTC instead of trusting the container clock', () => {
    const block = AI.slice(AI.indexOf('const rData = JSON.parse(reminderMatch[1]);'), AI.indexOf('INSERT INTO reminders'));
    expect(block).toMatch(/rData\.remind_at = `\$\{rData\.remind_at\.trim\(\)\.replace\(' ', 'T'\)\}Z`/);
    // Why it matters: TIMESTAMPTZ resolves a naive literal in the SERVER's zone.
    expect(block).toMatch(/TIMESTAMPTZ/);
  });
});
