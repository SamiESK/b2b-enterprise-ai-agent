import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(__dirname, '..', 'integrations', 'dataFetchers.js'), 'utf8');

// ── AN EMPTY CALENDAR BECAME THREE INVENTED MEETINGS ────────────────────────
//
// A user with zero events asked "what do I have in my calendar?" and was told
// about "Project Brainstorm", "Client Meeting" and "Team Sync", with times.
// None existed.
//
// The cause was silence, not a bad model. An empty calendar pushed NOTHING
// into `lines`; with no other integration data `lines` was empty, so
// formatIntegrationContext skipped the entire CONNECTED APPS block. The model
// was left with a prompt that says it HAS a calendar integration — the ACTIONS
// block still renders, keyed off connectedProviders, not off data — a user
// asking what is in the calendar, and nothing whatsoever to answer from.
//
// The fix is that every outcome states itself: events, or "no events", or
// "could not read it". Absence is the only one of the three the model cannot
// report honestly, so absence is what we removed.
//
// These are source assertions: fetchGoogleContext needs a live Google token at
// call time (same reason as the other integration tests here).

describe('the calendar fetch never returns silence', () => {
  const fn = SRC.slice(SRC.indexOf('async function fetchGoogleContext'), SRC.indexOf('// Gmail:'));

  it('a successfully-read EMPTY calendar says so explicitly', () => {
    expect(fn).toMatch(/if \(!items\.length\)/);
    expect(fn).toMatch(/NO events scheduled in the next 7 days/);
    // and tells the model what to do with that fact
    expect(fn).toMatch(/do not invent events/);
  });

  it('a FAILED read says so rather than pushing nothing', () => {
    const occurrences = (fn.match(/could NOT be read right now/g) || []).length;
    // once for the non-200 branch, once for the thrown/network branch
    expect(occurrences).toBe(2);
    expect(fn).toMatch(/do not guess what is in it/);
  });

  it('the catch block no longer swallows the failure silently', () => {
    // `} catch {}` on this fetch is exactly what produced the vacuum.
    expect(fn).not.toMatch(/\}\s*catch\s*\{\s*\}/);
  });

  it('real events are still listed with their id and time', () => {
    expect(fn).toContain('Google Calendar [event_id:${e.id}]');
  });
});

describe('the CONNECTED APPS block tells the model the list is the whole truth', () => {
  const fn = SRC.slice(SRC.indexOf('function formatIntegrationContext'), SRC.indexOf('// Inject action instructions'));

  it('declares itself complete and authoritative', () => {
    expect(fn).toMatch(/COMPLETE and AUTHORITATIVE/);
  });

  it('forbids extrapolation in as many words', () => {
    expect(fn).toMatch(/Never invent, assume or extrapolate an entry that is not listed here/);
  });

  it('says what to do when a source has nothing, instead of leaving it open', () => {
    expect(fn).toMatch(/say you have nothing for it rather than producing an example/);
  });
});
