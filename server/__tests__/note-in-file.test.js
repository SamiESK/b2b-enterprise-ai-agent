import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const NI = require('../noteIntent');

const FILE_ASK = 'Using only the datafabric tools, build an Excel spreadsheet named "Service types" with one row per service type. Add a note saying whether the results were limited.';
const CLAIM = 'Here is the spreadsheet. I have also saved the count to a note for you.';

describe('a note asked for inside a file is part of the file', () => {
  it('a spreadsheet with "add a note saying" is not a Notes request', () => {
    expect(NI.noteMeansInFile(FILE_ASK)).toBe(true);
    expect(NI.asksForNote(FILE_ASK)).toBe(false);
    expect(NI.writesNote(FILE_ASK, [])).toBe(false);
  });

  it('a reply that claims a note for such a request does not create one', () => {
    expect(NI.needsForcedNote(FILE_ASK, CLAIM, { history: [] })).toBe(false);
    expect(NI.claimsUnaskedNote(FILE_ASK, CLAIM, { history: [] })).toBe(true);
  });

  it('a Word report or PowerPoint with a note line is not a Notes request either', () => {
    expect(NI.asksForNote('Write a one-page Word document about rigs and add a note on data limits')).toBe(false);
    expect(NI.asksForNote('Make a PowerPoint file with a note about sources')).toBe(false);
  });

  it('naming the Notes app still saves a note, even with a file', () => {
    expect(NI.asksForNote('Build an Excel spreadsheet of the totals and save it as a note too')).toBe(true);
    expect(NI.asksForNote('Make a spreadsheet and put the summary in my notes')).toBe(true);
  });

  it('a plain note request is unchanged', () => {
    expect(NI.asksForNote('add a note: call the supplier tomorrow')).toBe(true);
    expect(NI.asksForNote('save this to my notes')).toBe(true);
  });
});
