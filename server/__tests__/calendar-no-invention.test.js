import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(__dirname, '..', 'integrations', 'dataFetchers.js'), 'utf8');


describe('the calendar fetch never returns silence', () => {
  const fn = SRC.slice(SRC.indexOf('async function fetchGoogleContext'), SRC.indexOf('// Gmail:'));

  it('a successfully-read EMPTY calendar says so explicitly', () => {
    expect(fn).toMatch(/if \(!items\.length\)/);
    expect(fn).toMatch(/NO events scheduled in the next 7 days/);
    expect(fn).toMatch(/do not invent events/);
  });

  it('a FAILED read says so rather than pushing nothing', () => {
    const occurrences = (fn.match(/could NOT be read right now/g) || []).length;
    expect(occurrences).toBe(2);
    expect(fn).toMatch(/do not guess what is in it/);
  });

  it('the catch block no longer swallows the failure silently', () => {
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
