import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { isTwin, findTwin, TWIN_R_FLOOR } = require_(path.resolve(DESKTOP, 'lib', 'echoTwin.js'));
const { ECHO_R } = require_(path.resolve(DESKTOP, 'lib', 'echoGate.js'));

/**
 * THE SECOND WITNESS.
 *
 * A YouTube video through a MacBook's speakers, recorded on the Apple engine
 * with the clocks aligned and the echo gate locked at z=8.8: pure bleed scored
 * r=0.32–0.60 against the 0.65 audio threshold, line after line, and the live
 * view kept calling the video "Me". Every one of those lines had a
 * near-verbatim far-end twin within seconds. These are those lines, verbatim
 * from the log, with the far end's version beside them.
 */
const BLEED = [
  // [mic line (r from the log), far-end line]
  ['So it looks like Bill Maher is really as creepy as everyone already thought he was.',
    'So it looks like Bill Maher is really as creepy as everyone already thought he was, as he just had on this OnlyFans model on his podcast, and for the entire one hour and 40 minutes that they were speaking together.'],
  ['Well, but you\'re naturally voluptuous.', 'Well, but you\'re naturally voluptuous.'],
  ['I feel like you\'re in perfect health.', 'I feel like like you\'re in perfect health, you don\'t look like you do...'],
  ['Would you like to start?', 'Would you like to start?'],
  ['ideally, not.', 'Uh, not ideally, not.'],
  ['Of course, that\'s a joke, please.', 'Of course, that\'s a joke, Lazy, this is why people don\'t.'],
  ['He\'s like, let me just grab my alcohol and pour for myself because I\'m a bad boy.',
    'He\'s like, let me just grab my alcohol and pour it for myself because I\'m a bad boy.'],
  ['Bro, you\'re fucking 70 years old dog, still trying to do the like, I wasn\'t popular in high school, but I\'m popular now.',
    'Bro, you\'re fucking 70 years old, dog.'],
  ['Like, bro, get over it.', 'Like, bro, get over it.'],
  ['Nobody cares.', 'nobody cares.'],
  ['Dude, like, don\'t you add 70, don\'t you want to be in a fucking rocking chair?',
    'There\'s like, don\'t you at 70, don\'t you want to be in a fucking rocking chair?'],
  ['Like, taking it easy being the wise person as opposed to, like, perpetual horny fucking frat boy?',
    'Like, taking it easy being the wise person as opposed to like perpetual horny fucking frat boy?'],
  ['This podcast.', 'This podcast.'],
  ['I have sex, okay.', 'I have sex.'],
  ['And Filmar decided to have a 21 year old only fans model on his podcast, which nobody cares about.',
    'And Bill Maher decided to have a 21 year old only fans model on his podcast, which nobody cares about called Club Random.'],
];

describe('echo twin — the far end just said these words', () => {
  it('every bleed line from the recording has its far-end twin recognised', () => {
    for (const [mic, far] of BLEED) expect(isTwin(mic, far), `"${mic}" ↔ "${far}"`).toBe(true);
  });

  it('a line the user could plausibly say themselves is not a twin of an unrelated far-end line', () => {
    for (const [mic, far] of [
      ['Can you hear me okay?', 'So it looks like Bill Maher is really as creepy as everyone already thought he was.'],
      ['Let me pull that up.', 'Every one of these podcasts, he sits down, super try hard.'],
      ['I think we should ship on Friday.', 'Did you guys know I\'m a bad boy.'],
      // Sharing a couple of common words is not the same line.
      ['I think that is the mindset we need.', 'Like that, that\'s the fucking, that\'s the mindset.'],
    ]) expect(isTwin(mic, far), `"${mic}" ↔ "${far}"`).toBe(false);
  });

  it('a one-word mic line is never decided by text — "Okay." on both sides is the audio\'s call', () => {
    expect(isTwin('Okay.', 'Okay?')).toBe(false);
    expect(isTwin('you.', 'you.')).toBe(false);
  });

  it('the far twin has to be close in time, and partials count as witnesses', () => {
    const seg = { start: 42, end: 50, text: 'Bro, you\'re fucking 70 years old dog, still trying to do the like, I wasn\'t popular in high school, but I\'m popular now.' };
    const far = [
      { start: 10, end: 12, text: 'Bro, you\'re fucking 70 years old, dog.' },   // same words, half a minute earlier: not this line
      { start: 42, text: 'Bro, you\'re fucking 70' },                              // a partial, no end yet
    ];
    expect(findTwin(seg, far)).toBe(far[1]);
    expect(findTwin(seg, [far[0]])).toBeNull();
    // The far end's line may land a few seconds AFTER the mic's span.
    expect(findTwin(seg, [{ start: 53, end: 55, text: 'Bro, you\'re fucking 70 years old, dog.' }])).toBeTruthy();
    expect(findTwin(seg, [{ start: 55, end: 57, text: 'Bro, you\'re fucking 70 years old, dog.' }])).toBeNull();
  });

  it('the audio still has the last word: a twin only counts above the floor, and the floor is well under the audio-only bar', () => {
    expect(TWIN_R_FLOOR).toBeGreaterThan(0);
    expect(TWIN_R_FLOOR).toBeLessThan(ECHO_R);
    // The recording's lowest bleed score must clear the floor, or the rule
    // would not have caught the lines it was written for.
    expect(TWIN_R_FLOOR).toBeLessThanOrEqual(0.32);
  });
});

describe('echo twin — wiring', () => {
  const lms = read('lib', 'localMeetingStream.js');

  it('the verdict is audio first, then words, and only once the gate has locked', () => {
    const decide = lms.slice(lms.indexOf('_decideMe(seg, v) {'), lms.indexOf('_noteFar(seg) {'));
    expect(decide).toMatch(/if \(v\.echo\) return 'echo';/);
    expect(decide).toMatch(/if \(!this\._echoLocked\) return 'keep';/);
    expect(decide).toMatch(/const audioAllows = !v\.ready \|\| v\.r >= TWIN_R_FLOOR;/);
    expect(decide).toMatch(/if \(findTwin\(seg, this\._farRecent\)\) return 'echo';/);
    // A plausible r waits for the far end's line before it is kept.
    expect(decide).toMatch(/return v\.ready \? 'undecided' : 'keep';/);
  });

  it('every far-end line, partial or final, is a witness and can settle a held mic line', () => {
    expect(lms).toMatch(/if \(seg\.speaker !== 'Me'\) this\._noteFar\(seg\);/);
    expect(lms).toMatch(/this\._farRecent\.push\(\{ start: seg\.start, end: seg\.end, text: seg\.text \}\);/);
    expect(lms).toMatch(/_noteFar\(seg\) \{[\s\S]*?if \(this\._meHold\.length\) this\._drainMeHold\(false\);/);
  });

  it('the lock sweep and the stop-time dedup apply the same twin rule', () => {
    expect(lms).toMatch(/const echo = v\.echo \|\| \(\(!v\.ready \|\| v\.r >= TWIN_R_FLOOR\) && !!findTwin\(s, this\._farRecent\)\);/);
    const dedupe = lms.slice(lms.indexOf('function _dedupeEcho('), lms.indexOf('function _mergeFragments('));
    expect(dedupe).toMatch(/if \(s\.speaker === 'Me' && findTwin\(s, far\)\) \{ dropped\+\+; continue; \}/);
    // The old inline similarity is gone — one definition, in echoTwin.js.
    expect(lms).not.toMatch(/function _textSim\(/);
  });

  it('a drop by words says so in its receipt', () => {
    expect(lms).toMatch(/\$\{v\.echo \? '' : ' twin'\}\): "\$\{seg\.text\.slice\(0, 60\)\}"/);
  });
});
