import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { hasListCue } = require('../dictationCues');
const { applyCasualPunctuation } = require('../sentenceRepair');

/**
 * Dictated, 2026-10-29:
 *
 *   "Again, it said it updated the upcharge on the notes, but I don't see any
 *    anything updated. 1 is not showing me the card that it got updated. And 2,
 *    when I go to the notes, there's nothing updated."
 *
 * pasted as one paragraph. Wanted: the lead-in with a colon, then "1." and "2."
 * on their own lines (and bullets for a spoken set). The cleanup model is told
 * to do that, but it never saw this text: both fast paths skip it unless the
 * transcript carries a list cue, the cues were words ("first", "number"), and
 * Deepgram writes a spoken "one" and "two" as digits.
 */
const SPOKEN = "Again, it said it updated the upcharge on the notes, but I don't see any anything updated. 1 is not showing me the card that it got updated. And 2, when I go to the notes, there's nothing updated.";

describe('a spoken list is a list cue', () => {
  it('counted off in digits, words or ordinals, or announced', () => {
    for (const t of [
      SPOKEN,
      'One, the login is broken. Two, the export fails.',
      'There are a few things. 1, call the bank. 2, email Sam. 3, book the room.',
      'Number 1, we ship Friday. Number 2, we tell the team.',
      '1st, we need a venue, and 2nd, we need a caterer.',
      'For the offsite, the things we still need are a venue, a caterer and a projector.',
      'Firstly the budget, secondly the timeline.',
    ]) expect(hasListCue(t), t).toBe(true);
  });

  it('a number that counts something is not a list', () => {
    for (const t of [
      'I need 1 ticket and 2 passes for tonight.',
      'I have 2 kids and 1 dog.',
      'Call me at 1, 2 is too late.',
      'Version 1. 2 bugs fixed.',
      'One of my friends came over, and two of us went out.',
      'Hey, can you grab lunch at one? I will be free by two.',
      'The meeting moved to 3 and we need 4 chairs.',
      'Sounds good, see you tomorrow.',
    ]) expect(hasListCue(t), t).toBe(false);
  });
});

// The real cleanDictation, its model and database stood in for: what reaches
// the model, and what the steps after it do to the answer.
async function cleanWith(reply, raw, opts = {}) {
  const paths = ['../llmClient', '../db', '../aiServices'].map((p) => require.resolve(p));
  const saved = paths.map((p) => require.cache[p]);
  let sent = null;
  const stub = (p, exports) => { require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
  stub(paths[0], new Proxy({}, { get: (_, k) => (k === 'backgroundCompletionWithMessages'
    ? async (_sys, msgs) => { sent = msgs[msgs.length - 1].content; return reply; }
    : async () => '') }));
  stub(paths[1], { pool: { query: async () => ({ rows: [] }) } });
  delete require.cache[paths[2]];
  try {
    const AI = require('../aiServices');
    const out = await AI.cleanDictation(raw, 'Claude', [], { fieldContext: '', confidence: 0.99, ...opts });
    return { out, sent };
  } finally {
    paths.forEach((p, i) => { if (saved[i]) require.cache[p] = saved[i]; else delete require.cache[p]; });
  }
}

describe('the cleanup lays the list out', () => {
  const LIST = "C: Again, it said it updated the upcharge on the notes, but I don't see anything updated:\n\n1. It's not showing me the card that it got updated.\n2. When I go to the notes, there's nothing updated.";

  it('the dictation reaches the model, and the list survives every step after it', async () => {
    const { out, sent } = await cleanWith(LIST, SPOKEN);
    expect(sent, 'the model is asked').toMatch(/1 is not showing me the card/);
    expect(out).toBe("Again, it said it updated the upcharge on the notes, but I don't see anything updated:\n\n1. It's not showing me the card that it got updated.\n2. When I go to the notes, there's nothing updated.");
  });

  it('bullets for a set announced without counting', async () => {
    const { out, sent } = await cleanWith(
      'F: For the offsite, the things we still need are:\n\n- A venue near the office\n- A caterer\n- Someone to run the projector',
      'For the offsite, the things we still need are a venue near the office, a caterer, and someone to run the projector.'
    );
    expect(sent).toBeTruthy();
    expect(out).toBe('For the offsite, the things we still need are:\n\n- A venue near the office\n- A caterer\n- Someone to run the projector');
  });

  it('a short plain dictation still skips the model', async () => {
    const { sent } = await cleanWith('C: should not be used', 'I need 1 ticket and 2 passes for tonight.');
    expect(sent).toBeNull();
  });
});

describe('a casual dictation that ends in a list keeps its periods', () => {
  it('the last item keeps its period like the others', () => {
    expect(applyCasualPunctuation('It broke:\n\n1. It is not showing the card.\n2. There is nothing updated.'))
      .toBe('It broke:\n\n1. It is not showing the card.\n2. There is nothing updated.');
  });
  it('a casual message still drops its trailing period', () => {
    expect(applyCasualPunctuation('Sounds good, see you tomorrow.')).toBe('Sounds good, see you tomorrow');
  });
});

describe('the model is told how a spoken list looks', () => {
  const { PROMPTS } = require('../config');
  const P = PROMPTS.dictationCleanup;
  const FEW = require('node:fs').readFileSync(require.resolve('../aiServices'), 'utf8');

  it('digits that count off are list markers; the lead-in ends with a colon', () => {
    expect(P).toMatch(/writes a spoken "one" and "two" as DIGITS/);
    expect(P).toMatch(/introduces a list ends with a colon/);
    expect(P).toMatch(/format a bullet list with "- " per item/);
    expect(P).toMatch(/"I need 1 ticket and 2 passes" is a sentence, not a list/);
  });

  it('worked examples for both: digits counted off, and a set as bullets', () => {
    expect(FEW).toContain("1 is not showing me the confirmation and 2, when I reopen the page");
    expect(FEW).toContain("but I don't see anything saved:\\n\\n1. It's not showing me the confirmation.\\n2. When I reopen the page, the old version is still there.");
    expect(FEW).toContain('the things we still need are:\\n\\n- A venue near the office\\n- A caterer\\n- Someone to run the projector');
  });
});
