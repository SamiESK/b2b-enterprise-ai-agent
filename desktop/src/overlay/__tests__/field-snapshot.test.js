import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const fs_ = require_(path.join(desktopRoot, 'lib/fieldSnapshot.js'));
const {
  splitWords, isMidEdit, pickBestFieldText, midEditPair, isSpeakableTerm,
  editDistance, closestSpan, mergedRuns, caseFixes, SHORT_DICTATION_WORDS,
} = fs_;

const ORIGINAL = "My wife's name is Aya Alaiza";
const HALF_TYPED = "My wife's name is Aya a";
const CORRECTED = "My wife's name is Aya Aleiza";

describe('splitWords', () => {
  it('strips leading and trailing punctuation, keeps internal apostrophes', () => {
    expect(splitWords('"My wife\'s name is Aya."')).toEqual(['My', "wife's", 'name', 'is', 'Aya']);
  });

  it('drops empties and collapses whitespace', () => {
    expect(splitWords('  a \n\t b  ')).toEqual(['a', 'b']);
    expect(splitWords('')).toEqual([]);
    expect(splitWords(null)).toEqual([]);
  });
});

describe('isMidEdit', () => {
  it('flags the reported half-typed reading', () => {
    expect(isMidEdit(HALF_TYPED, ORIGINAL)).toBe(true);
  });

  it('flags a longer fragment too — the case that would have been LEARNED', () => {
    expect(isMidEdit("My wife's name is Aya Alai", ORIGINAL)).toBe(true);
  });

  it('does not flag a real correction — the letters diverge', () => {
    expect(isMidEdit(CORRECTED, ORIGINAL)).toBe(false);
  });

  it('does not flag the untouched text', () => {
    expect(isMidEdit(ORIGINAL, ORIGINAL)).toBe(false);
  });

  it('does not flag a caret word that still appears in full elsewhere', () => {
    expect(isMidEdit('Aya Alaiza and Aya', ORIGINAL)).toBe(false);
  });

  it('is empty-safe', () => {
    expect(isMidEdit('', ORIGINAL)).toBe(false);
    expect(isMidEdit(HALF_TYPED, '')).toBe(false);
  });
});

describe('pickBestFieldText', () => {
  it('prefers the settled reading over the half-typed one at equal overlap', () => {
    expect(pickBestFieldText([HALF_TYPED, CORRECTED], ORIGINAL)).toBe(CORRECTED);
    expect(pickBestFieldText([CORRECTED, HALF_TYPED], ORIGINAL)).toBe(CORRECTED);
  });

  it('still lets overlap win — a settled but unrelated field does not beat a related one', () => {
    expect(pickBestFieldText(['Something else entirely here', HALF_TYPED], ORIGINAL)).toBe(HALF_TYPED);
  });

  it('discards an empty or cleared read (send-on-Enter apps)', () => {
    expect(pickBestFieldText(['', CORRECTED], ORIGINAL)).toBe(CORRECTED);
    expect(pickBestFieldText([null, undefined, 'ab'], ORIGINAL)).toBe('');
  });

  it('breaks remaining ties on length', () => {
    expect(pickBestFieldText([CORRECTED, CORRECTED + ' today'], ORIGINAL)).toBe(CORRECTED + ' today');
  });

  it('returns empty when nothing is usable', () => {
    expect(pickBestFieldText([], ORIGINAL)).toBe('');
  });
});

describe('midEditPair', () => {
  const orig = splitWords(ORIGINAL);
  const half = splitWords(HALF_TYPED);

  it('names the fragment and its target', () => {
    expect(midEditPair({
      originalWords: orig, origUnmatched: [5], fieldWords: half, currUnmatched: [5],
    })).toEqual({ typed: 'a', target: 'Alaiza' });
  });

  it('returns null when the caret word is not unmatched', () => {
    expect(midEditPair({
      originalWords: orig, origUnmatched: [5], fieldWords: half, currUnmatched: [],
    })).toBeNull();
  });

  it('ignores a prefix that is not at the caret', () => {
    const words = ['I', 'saw', 'a', 'Alaiza'];
    expect(midEditPair({
      originalWords: orig, origUnmatched: [5], fieldWords: words, currUnmatched: [2],
    })).toBeNull();
  });

  it('returns null for a real correction', () => {
    const corrected = splitWords(CORRECTED);
    expect(midEditPair({
      originalWords: orig, origUnmatched: [5], fieldWords: corrected, currUnmatched: [5],
    })).toBeNull();
  });

  it('is empty-safe', () => {
    expect(midEditPair({ originalWords: [], origUnmatched: [], fieldWords: [], currUnmatched: [] })).toBeNull();
  });
});

describe('editDistance', () => {
  it('counts letter edits', () => {
    expect(editDistance('mods', 'modhs')).toBe(1);
    expect(editDistance('golfsco', 'gofsco')).toBe(1);
    expect(editDistance('', 'abc')).toBe(3);
    expect(editDistance('same', 'same')).toBe(0);
  });
});

describe('closestSpan — where a short dictation went', () => {
  const W = (s) => splitWords(s);

  it('finds a lone dictated word in its correction', () => {
    expect(closestSpan(W('Mods.'), W('MODHS'))).toEqual({ start: 0, len: 1, dist: 1 });
    expect(closestSpan(W('MOD.'), W('MODHS'))).toEqual({ start: 0, len: 1, dist: 2 });
  });

  it('finds two heard words joined into one, and the word after text typed first', () => {
    expect(closestSpan(W('Go FSCO.'), W('GOFSCO'))).toEqual({ start: 0, len: 1, dist: 0 });
    expect(closestSpan(W('Mods.'), W('Hey team, MODHS'))).toEqual({ start: 2, len: 1, dist: 1 });
  });

  it('prefers the nearest the caret on a tie', () => {
    expect(closestSpan(W('Thanks'), W('Thanks for this. Thanks'))).toEqual({ start: 3, len: 1, dist: 0 });
  });

  it('allows at most half the letters to differ: "Mods" is not "for"', () => {
    expect(closestSpan(W('Mods.'), W('Thanks for the update'))).toBeNull();
    expect(closestSpan(W('Mods.'), W('Thanks'))).toBeNull();
  });

  it('is only for short dictations, and empty-safe', () => {
    expect(SHORT_DICTATION_WORDS).toBe(3);
    expect(closestSpan(W('one two three four'), W('one two three four'))).toBeNull();
    expect(closestSpan([], W('MODHS'))).toBeNull();
    expect(closestSpan(W('Mods'), [])).toBeNull();
  });
});

describe('mergedRuns — a name heard as two words, joined by hand', () => {
  it('pairs the run of heard words with the one word they spell', () => {
    const originalWords = W('Can you send the deck to Mod HS today');
    const fieldWords = W('Can you send the deck to MODHS today');
    expect(mergedRuns({ originalWords, origUnmatched: [6, 7], fieldWords, currUnmatched: [6] }))
      .toEqual([{ orig: [6, 7], cj: 6 }]);
  });

  it('three heard words, and one letter off', () => {
    expect(mergedRuns({ originalWords: ['Mod', 'H', 'S'], origUnmatched: [0, 1, 2], fieldWords: ['MODHS'], currUnmatched: [0] }))
      .toEqual([{ orig: [0, 1, 2], cj: 0 }]);
    expect(mergedRuns({ originalWords: ['Golf', 'SCO'], origUnmatched: [0, 1], fieldWords: ['GOFSCO'], currUnmatched: [0] }))
      .toEqual([{ orig: [0, 1], cj: 0 }]);
  });

  it('leaves words that only sit side by side, or that the diff matched', () => {
    expect(mergedRuns({ originalWords: ['Bob', 'and', 'Sue'], origUnmatched: [0, 2], fieldWords: ['Bobsue'], currUnmatched: [0] })).toEqual([]);
    expect(mergedRuns({ originalWords: ['red', 'car'], origUnmatched: [0, 1], fieldWords: ['MODHS'], currUnmatched: [0] })).toEqual([]);
  });

  function W(s) { return splitWords(s); }
});

describe('caseFixes — a capitalization fixed by hand', () => {
  const fixes = (o, f) => {
    const originalWords = splitWords(o), fieldWords = splitWords(f);
    return caseFixes({ originalWords, fieldWords, aligned: originalWords.map((_, i) => [i, i]) })
      .map(({ i, j }) => `${originalWords[i]}→${fieldWords[j]}`);
  };

  it('finds a word whose case changed', () => {
    expect(fixes('Gofsco.', 'GOFSCO')).toEqual(['Gofsco→GOFSCO']);
    expect(fixes('get the iphone', 'get the iPhone')).toEqual(['iphone→iPhone']);
  });

  it('a capital given mid-sentence makes a name; at the first word it is grammar', () => {
    expect(fixes('a call with gofsco', 'a call with Gofsco')).toEqual(['gofsco→Gofsco']);
    expect(fixes('gofsco is on', 'Gofsco is on')).toEqual([]);
  });

  it('ignores words that did not change, or changed letters', () => {
    expect(fixes('Mod HS', 'Mod HS')).toEqual([]);
    expect(caseFixes({ originalWords: ['Mods'], fieldWords: ['MODHS'], aligned: [[0, 0]] })).toEqual([]);
  });
});

describe('dictionaryCorrection wiring', () => {
  const src = readFileSync(path.join(desktopRoot, 'lib/dictionaryCorrection.js'), 'utf8');

  it('re-reads the field when the first reading looks mid-edit', () => {
    expect(src).toMatch(/isMidEdit\(snapshot, last\.text\)/);
    expect(src).toMatch(/MID_EDIT_RETRY_MS/);
  });

  it('logs every candidate reading, not just the winner', () => {
    expect(src).toMatch(/field readings — live:/);
  });

  it('refuses to learn from a mid-word reading instead of reporting no corrections', () => {
    const diff = src.slice(src.indexOf('async function _runDiff'));
    expect(diff).toMatch(/captured mid-word/);
    expect(diff.indexOf('captured mid-word')).toBeLessThan(diff.indexOf('const dist = Math.abs(oi / n - cj / m);'));
  });

  it('only applies the caret test when the compared window reaches the caret', () => {
    expect(src).toMatch(/endsAtCaret = bestStart \+ winLen >= allFieldWords\.length/);
    expect(src).toMatch(/endsAtCaret\s*\n?\s*\?\s*midEditPair/);
  });

  it('shares one tokenizer with the reading picker', () => {
    expect(src).toMatch(/const originalWords = splitWords\(originalText\)/);
    expect(src).toMatch(/const allFieldWords = splitWords\(fieldText\)/);
    expect(src).not.toMatch(/const strip = w => w\.replace/);
  });
});

describe('isSpeakableTerm — the dictionary is for things people say', () => {
  it('keeps every kind of word the dictionary is for', () => {
    for (const w of ["O'Brien", 'Jean-Luc', 'Waseem', 'pgvector', 'Trye', 'Alaiza', 'Shaaban']) {
      expect(isSpeakableTerm(w), w).toBe(true);
    }
  });

  it('keeps names outside ASCII', () => {
    for (const w of ['Müller', 'Renée', 'Ægir', 'Łukasz']) {
      expect(isSpeakableTerm(w), w).toBe(true);
    }
  });

  it('rejects the token that caused the report', () => {
    expect(isSpeakableTerm('enabled.Screenshot')).toBe(false);
  });

  it('rejects the rest of the code and path shapes it stands for', () => {
    for (const w of ['user_id', 'v2.1', 'foo@bar', 'C:/Users', 'a.b', 'QuickMind-1.0.894', '2026', 'x=1']) {
      expect(isSpeakableTerm(w), w).toBe(false);
    }
  });

  it('rejects empty and non-string input rather than throwing', () => {
    expect(isSpeakableTerm('')).toBe(false);
    expect(isSpeakableTerm(null)).toBe(false);
    expect(isSpeakableTerm(undefined)).toBe(false);
  });

  it('requires a LETTER first — a hyphen or apostrophe alone is not a word', () => {
    expect(isSpeakableTerm('-Luc')).toBe(false);
    expect(isSpeakableTerm("'tis")).toBe(false);
  });
});
