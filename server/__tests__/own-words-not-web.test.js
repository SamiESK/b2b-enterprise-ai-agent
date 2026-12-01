import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A note update made from the strip came back citing a time-zone site that had
// nothing to do with it (2026-10-22). The request had gone down the web-search
// path: a clock word ("today's date", "the current time") counts as a weak
// sign of a live-data question, and a note edit said as "update it with…"
// never names the note, so nothing marked it as the user's own data. That path
// strips the notes list and the note ids an update needs, so the model also
// claimed "updated" with no block behind it, and the web model cited whatever
// it had searched.
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { withoutClockPhrases } = require_(path.resolve(SERVER, 'clockIntent.js'));
const { writesNote } = require_(path.resolve(SERVER, 'noteIntent.js'));
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');

// routes/ai.js's own weak live-data test, read from the file so this checks
// the real one.
const WEAK = new RegExp(AI.match(/const WEAK_CURRENT_RE = \/(.+)\/i;/)[1], 'i');
const weak = (c) => WEAK.test(withoutClockPhrases(c));

describe('the user\'s clock is not a web question', () => {
  it('a clock phrase alone is no longer a live-data sign', () => {
    for (const c of [
      "what's today's date",
      'add the current time to it',
      'what time is it right now',
      'update it with the date today',
      "put today's date at the top",
    ]) expect(weak(c), c).toBe(false);
  });

  it('everything else that was a sign still is', () => {
    for (const c of [
      "what's the latest news today",
      'what time is it in Tokyo right now',
      'any headlines right now?',
      'current mortgage rates',
    ]) expect(weak(c), c).toBe(true);
  });

  it('leaves the rest of the message as it was', () => {
    expect(withoutClockPhrases('add the current time and the latest score')).toMatch(/latest score/);
    expect(withoutClockPhrases(null)).toBe('');
  });
});

describe('a note being written is the user\'s own words', () => {
  const madeNote = [
    { role: 'user', content: 'make a note with my packing list' },
    { role: 'assistant', content: 'Done. [NOTE_CREATE]{"title":"Packing","body":"socks"}[/NOTE_CREATE]' },
  ];
  const chatted = [
    { role: 'user', content: 'what is a good packing list' },
    { role: 'assistant', content: 'Socks, a charger, and a toothbrush.' },
  ];

  it('making, adding to or changing a note', () => {
    expect(writesNote('make a note of the weather tomorrow')).toBe(true);
    expect(writesNote('update the note with the current time')).toBe(true);
    expect(writesNote('add the hotel and restaurant to my trip note')).toBe(true);
    expect(writesNote('change the notes title to Trip')).toBe(true);
  });

  it('"update it" right after a reply that wrote a note', () => {
    expect(writesNote('update it with the current time', madeNote)).toBe(true);
    expect(writesNote('also add a phone charger', madeNote)).toBe(true);
    expect(writesNote('can you please change it to say Friday', madeNote)).toBe(true);
  });

  it('not "update it" after an ordinary reply, and not reading notes', () => {
    expect(writesNote('update it with the current time', chatted)).toBe(false);
    expect(writesNote("what's in my notes about the hotel")).toBe(false);
    expect(writesNote("what's the latest news")).toBe(false);
  });
});

describe('routes/ai.js wiring', () => {
  it('reads the weak signs without the clock phrases', () => {
    expect(AI).toMatch(/WEAK_CURRENT_RE\.test\(require\('\.\.\/clockIntent'\)\.withoutClockPhrases\(command\)\)/);
  });

  it('a note write searches only for a real live value or a nearby lookup', () => {
    expect(AI).toMatch(/const _noteWrite = require\('\.\.\/noteIntent'\)\.writesNote\(command, conversationHistory\);/);
    const gate = AI.slice(AI.indexOf('const _wantsWeb ='), AI.indexOf('const _explicitSearch ='));
    expect(gate).toMatch(/_noteWrite\s*\n\s*\? STRONG_CURRENT_RE\.test\(command\) \|\| _isLocalLookup\s*\n\s*: PLACE_RE\.test\(command\)/);
    // An explicit "search the web" is still honoured for anything.
    // (A continuation never searches: answer-continue.test.js.)
    expect(AI).toMatch(/const useOpenRouterWeb = !_continuing && \(_wantsWeb \|\| _explicitSearch\);/);
  });
});
