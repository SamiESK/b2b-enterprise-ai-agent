import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// A dictation's first letter (2026-10-24: "when dictating, the first letter is
// not capitalized"). One rule for the desktop's fast path and the server's
// cleanup (dictationCase.js), decided from the text BEFORE the caret only.
const require = createRequire(import.meta.url);
const { caretPosition, applyCaretCase, capitalizeFirst, lowercaseFirst } = require('../dictationCase');

describe('where the caret is', () => {
  it('starts a sentence: an empty field, a finished sentence, a line break', () => {
    expect(caretPosition('')).toBe('start');
    expect(caretPosition(null)).toBe('start');
    expect(caretPosition('   ')).toBe('start');
    expect(caretPosition('All done.')).toBe('start');
    expect(caretPosition('Really?! ')).toBe('start');
    expect(caretPosition('He said "stop."')).toBe('start');
    // A greeting, then Enter: the email body starts a sentence. Trimming the
    // break away used to make it read as "Hi Priya," — a continuation.
    expect(caretPosition('Hi Priya,\n\n')).toBe('start');
    expect(caretPosition('Hi Priya,\n')).toBe('start');
  });

  it('continues one: a word or a pause mark on the same line', () => {
    expect(caretPosition('I finished the draft')).toBe('continue');
    expect(caretPosition('I finished the draft ')).toBe('continue');
    expect(caretPosition('Hi Priya,')).toBe('continue');
    expect(caretPosition('Two things:')).toBe('continue');
    expect(caretPosition('café')).toBe('continue');
  });

  it('anything else is left as said', () => {
    expect(caretPosition('Call me at 555')).toBe('unknown');
    expect(caretPosition('see (')).toBe('unknown');
    expect(caretPosition('done 🎉')).toBe('unknown');
  });
});

describe('the first letter', () => {
  it('a fresh start gets its capital (Nova often leaves the first word lowercase)', () => {
    expect(applyCaretCase('thanks for sending this over.', '')).toBe('Thanks for sending this over.');
    expect(applyCaretCase('thanks for the update.', 'Hi Priya,\n\n')).toBe('Thanks for the update.');
    expect(applyCaretCase('"quoted" first', '')).toBe('"Quoted" first');
    expect(applyCaretCase('42 things', '')).toBe('42 things');
  });

  it('carrying a sentence on, it flows in lowercase — but "I" and acronyms keep theirs', () => {
    expect(applyCaretCase('And then we can meet.', 'I finished the draft')).toBe('and then we can meet.');
    expect(applyCaretCase('I will send it tonight.', 'I finished the draft and')).toBe('I will send it tonight.');
    expect(applyCaretCase("I'm on it.", 'Sure,')).toBe("I'm on it.");
    expect(applyCaretCase('NASA called back.', 'Guess what,')).toBe('NASA called back.');
  });

  it('an ambiguous ending changes nothing', () => {
    expect(applyCaretCase('Units left', 'We have 40')).toBe('Units left');
    expect(applyCaretCase('units left', 'We have 40')).toBe('units left');
  });

  it('the helpers only ever touch the first letter', () => {
    expect(capitalizeFirst('élan vital')).toBe('Élan vital');
    expect(capitalizeFirst('Already up')).toBe('Already up');
    expect(lowercaseFirst('Then it Rained')).toBe('then it Rained');
    expect(applyCaretCase('', '')).toBe('');
  });
});

describe('the server runs the same rule', () => {
  it('postProcessDictation capitalizes a fresh start, including a new paragraph', () => {
    const { __dictation } = require('../aiServices');
    expect(__dictation.postProcessDictation('thanks for the update', 'Hi Priya,\n\n')).toBe('Thanks for the update');
    expect(__dictation.postProcessDictation('and then we left', 'we went to the shop')).toBe('and then we left');
  });
});
