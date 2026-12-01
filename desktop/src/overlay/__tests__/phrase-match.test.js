import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { normalize, tokens, matchPhrase, heardSomething, SPEECH_LEVEL } = require_(path.join(D, 'lib/phraseMatch.js'));

// ── "Did they actually read the line?" ──────────────────────────────────────
//
// The onboarding tour asks the user to read a line out loud and only
// celebrates if they did. Speech-to-text gives back no punctuation,
// inconsistent contractions and the occasional filler word, so exact equality
// would fail on almost every real utterance. These pin the tolerance, on the
// tour's first line ("What is on my screen?"); the line it asks for now is
// below (the last describe).

const TARGET = 'What is on my screen?';

describe('normalize', () => {
  it('strips punctuation and case, and collapses whitespace', () => {
    expect(normalize('  What IS on my   SCREEN?! ')).toBe('what is on my screen');
  });

  it('expands the contractions speech-to-text actually returns', () => {
    expect(normalize("What's on my screen")).toBe('what is on my screen');
    expect(normalize('Whats on my screen')).toBe('what is on my screen');
    expect(normalize("Don't")).toBe('do not');
  });

  it('never glues two words together across punctuation', () => {
    expect(normalize('screen?Now')).toBe('screen now');
  });

  it('survives junk input', () => {
    for (const v of [null, undefined, '', '   ', 123, '!!!']) expect(typeof normalize(v)).toBe('string');
    expect(normalize(null)).toBe('');
  });
});

describe('tokens', () => {
  it('drops speech filler', () => {
    expect(tokens('uh, what is on my screen')).toEqual(['what', 'is', 'on', 'my', 'screen']);
  });

  it('keeps filler when removing it would leave nothing to match on', () => {
    expect(tokens('okay')).toEqual(['okay']);
  });
});

describe('matchPhrase — the utterances that must pass', () => {
  const ok = (heard) => matchPhrase(heard, TARGET).ok;

  it('accepts the line read exactly', () => {
    expect(ok('What is on my screen?')).toBe(true);
    expect(ok('what is on my screen')).toBe(true);
  });

  it('accepts the contraction, which is how most people will say it', () => {
    expect(ok("What's on my screen?")).toBe(true);
  });

  it('accepts filler and trailing chatter around it', () => {
    expect(ok('um, what is on my screen')).toBe(true);
    expect(ok('what is on my screen, like that?')).toBe(true);
    expect(ok('okay — what is on my screen')).toBe(true);
  });

  it('accepts one dropped word, which is the common transcription slip', () => {
    // 4 of 5 target words = 0.8, over the 0.7 default.
    expect(ok('what is on my')).toBe(true);
    expect(ok('what on my screen')).toBe(true);
  });
});

describe('matchPhrase — the utterances that must fail', () => {
  const ok = (heard) => matchPhrase(heard, TARGET).ok;

  it('rejects silence and noise', () => {
    expect(ok('')).toBe(false);
    expect(ok('   ')).toBe(false);
    expect(ok('uh')).toBe(false);
  });

  it('rejects a completely different sentence', () => {
    expect(ok('send an email to Michael')).toBe(false);
    expect(ok('what time is it')).toBe(false);
  });

  it('cannot be faked by repeating one word', () => {
    const r = matchPhrase('screen screen screen screen screen', TARGET);
    expect(r.ok).toBe(false);
    expect(r.score).toBeCloseTo(0.2, 5);
  });
});

describe('matchPhrase — the verdict object', () => {
  it('reports score, matched and missing words', () => {
    const r = matchPhrase('what is on my', TARGET);
    expect(r.score).toBeCloseTo(0.8, 5);
    expect(r.matched).toEqual(['what', 'is', 'on', 'my']);
    expect(r.missing).toEqual(['screen']);
    expect(r.heardWords).toBe(4);
  });

  it('honours a caller-supplied threshold', () => {
    expect(matchPhrase('what is on my', TARGET, { threshold: 0.9 }).ok).toBe(false);
    expect(matchPhrase('what is on my', TARGET, { threshold: 0.5 }).ok).toBe(true);
  });

  it('an empty target is never a match, rather than a division by zero', () => {
    const r = matchPhrase('anything', '');
    expect(r.ok).toBe(false);
    expect(Number.isFinite(r.score)).toBe(true);
  });
});

describe('the tour\'s line today: "Write a thank-you note to my team" (2026-11-02)', () => {
  const LINE = 'Write a thank-you note to my team';
  it('is the line onboarding asks for', () => {
    const OB = require_('node:fs').readFileSync(path.join(D, 'onboarding.js'), 'utf8');
    expect(OB).toContain(`const SAY_LINE = '${LINE}';`);
  });

  it('"thank you" or "thank-you", with filler or a word dropped, counts; another line does not', () => {
    expect(matchPhrase('Write a thank you note to my team.', LINE).ok).toBe(true);
    expect(matchPhrase('write a thank-you note to my team', LINE).ok).toBe(true);
    expect(matchPhrase('um, write a thank you note to my team please', LINE).ok).toBe(true);
    expect(matchPhrase('write a note to my team', LINE).ok).toBe(true);          // 6 of 8 words
    expect(matchPhrase('what is on my screen', LINE).ok).toBe(false);
    expect(matchPhrase('thank you', LINE).ok).toBe(false);
  });
});

// ── A MIC TEST, NOT A READING TEST (2026-11-05) ──────────────────────────────
// "Remove the need to speak the words for command mode and dictation. Just make
// it a test that I can pick up audio, so it could be, like, say anything."
describe('heardSomething: the practice screens pass on anything said', () => {
  it('any words pass, whatever they are', () => {
    expect(heardSomething({ text: 'hello hello testing', peak: 0 })).toBe('words');
    expect(heardSomething({ text: 'Write a thank you note to my team.', peak: 0.9 })).toBe('words');
    expect(heardSomething({ text: 'um', peak: 0 })).toBe('words');   // a word is a word
  });

  it('no transcript, but a voice on the meter: the microphone works', () => {
    expect(heardSomething({ text: '', peak: 0.8 })).toBe('sound');
    expect(heardSomething({ text: '  ', peak: SPEECH_LEVEL })).toBe('sound');
  });

  it('silence (or a quiet room) is the only miss', () => {
    expect(heardSomething({ text: '', peak: 0 })).toBe('nothing');
    expect(heardSomething({ text: '', peak: 0.12 })).toBe('nothing');
    expect(heardSomething({ text: '...', peak: 0.05 })).toBe('nothing');   // punctuation only
    expect(heardSomething({})).toBe('nothing');
    expect(heardSomething()).toBe('nothing');
  });
});
