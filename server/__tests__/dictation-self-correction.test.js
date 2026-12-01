import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');

const { hasSelfCorrectionCue } = require('../dictationCues');

/**
 * Spoken self-corrections were applied "sometimes": the cleanup skips the
 * model for short, confident dictations unless a cue regex matched literal
 * phrases on the filler-stripped text — so "Actually, no." with Deepgram's
 * comma slipped through and shipped both sandwiches, while "scratch that"
 * was caught. The gate now runs on the raw transcript, ignores punctuation,
 * and treats a repeated slot value with no cue at all as a correction.
 */
describe('dictation: self-correction cues route to the model', () => {
  it('the two sentences that behaved differently both route to the model now', () => {
    expect(hasSelfCorrectionCue('I had a turkey sandwich for dinner. Actually, no. A peanut butter sandwich for dinner.')).toBe(true);
    expect(hasSelfCorrectionCue("Let's have lunch on Tuesday, actually no, scratch that, Wednesday. And let's meet up at 10, at 11.")).toBe(true);
  });

  it('punctuation between the cue words does not hide them', () => {
    expect(hasSelfCorrectionCue('Send it to Bob. No, to Alice.')).toBe(true);
    expect(hasSelfCorrectionCue('Meet at three — sorry — four thirty.')).toBe(true);
    expect(hasSelfCorrectionCue('Invite Tom and Jerry. Actually just Tom.')).toBe(true);
    expect(hasSelfCorrectionCue('Ship it Friday. I mean Thursday.')).toBe(true);
    expect(hasSelfCorrectionCue('Make it blue. Wait, green.')).toBe(true);
    expect(hasSelfCorrectionCue('Call him tonight, never mind, tomorrow morning.')).toBe(true);
  });

  it('a repeated slot value with NO cue is a correction too — the second time or day', () => {
    expect(hasSelfCorrectionCue("Let's meet up at 10, at 11.")).toBe(true);
    expect(hasSelfCorrectionCue('Lunch on Tuesday, Wednesday works.')).toBe(true);
    expect(hasSelfCorrectionCue('Call me around 3 pm, 4 pm.')).toBe(true);
  });

  it('plain speech stays on the fast path', () => {
    for (const s of [
      'Thanks for sending that over, I will review it this afternoon.',
      'No matter what happens, we ship on Friday.',
      'The meeting is from 10 to 11 in the big room.',
      'Tuesday and Wednesday are both fine for me.',
      'Can you add the API docs to the readme?',
      'Please pick up milk, eggs, and bread on the way home.',
    ]) expect(hasSelfCorrectionCue(s), s).toBe(false);
  });

  it('empty input is not a cue', () => {
    expect(hasSelfCorrectionCue('')).toBe(false);
    expect(hasSelfCorrectionCue(null)).toBe(false);
  });
});

// The three sentences from the report, and what the user expects pasted.
const REPORTED = [
  ["let's have a meeting on Sunday, I mean Monday.", "Let's have a meeting on Monday."],
  ['I had peanut butter and jelly for lunch, I mean dinner.', 'I had peanut butter and jelly for dinner.'],
  ['I had like two or three 3 eggs today, or actually no, I have 1 egg today.', 'I had 1 egg today.'],
];

describe('the reported sentences', () => {
  it('every one of them is recognised as a correction', () => {
    for (const [raw] of REPORTED) expect(hasSelfCorrectionCue(raw), raw).toBe(true);
    expect(hasSelfCorrectionCue('meeting on sunday i mean monday')).toBe(true);
  });

  it("the desktop fast path asks the same detector, so they can't reach the paste untouched", () => {
    // The local path in ipc/pill.js runs BEFORE the server ever sees the text.
    // Its own regex did not know "I mean", so the first two sentences were
    // pasted with both values without any model being asked.
    const pill = noComments(readFileSync(path.join(ROOT, '..', 'desktop', 'ipc', 'pill.js'), 'utf8'));
    expect(pill).toMatch(/_sharedServerModule\('dictationCues'\)/);
    expect(pill).toMatch(/const needsSelfCorrection = _hasSelfCorrectionCue\(rawText\);/);
    expect(pill).not.toMatch(/const needsSelfCorrection = \/\\b\(/);
  });
});

describe('the safety check lets a correction delete what it retracts', () => {
  const { checkCleanup, correctionTail } = require('../dictationSafety');
  const opts = { retentionMin: 0.6, injectionMax: 0.15 };

  it('the correct answer to each reported sentence is accepted', () => {
    for (const [raw, want] of REPORTED) {
      const r = checkCleanup(raw, want, { ...opts, correction: hasSelfCorrectionCue(raw) });
      expect(r.ok, `${want} (${r.reason}, retention ${r.retention.toFixed(2)})`).toBe(true);
    }
  });

  it('the eggs sentence was rejected under the old rule — that was the bug', () => {
    const [raw, want] = REPORTED[2];
    const r = checkCleanup(raw, want, { ...opts, correction: false });
    expect(r.ok).toBe(false);
    expect(r.retention).toBeLessThan(0.6);
  });

  it('what the speaker ended up saying must survive', () => {
    const [raw] = REPORTED[2];
    // Keeping the retracted version and dropping the correction is wrong.
    const r = checkCleanup(raw, 'I had like two or three eggs today.', { ...opts, correction: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('correction_lost');
  });

  it('a model that replies instead of cleaning is still rejected', () => {
    const raw = 'send the quarterly report to the finance team by friday, actually no, by thursday, and copy Sarah on it';
    expect(checkCleanup(raw, 'Sure, will do.', { ...opts, correction: true }).ok).toBe(false);
    expect(checkCleanup(raw, 'Send the quarterly report to the finance team by Thursday, and copy Sarah on it.', { ...opts, correction: true }).ok).toBe(true);
  });

  it('never relaxes injection: a correction removes words, it does not add them', () => {
    const [raw] = REPORTED[0];
    const r = checkCleanup(raw, "Let's schedule a quick planning meeting on Monday afternoon.", { ...opts, correction: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('injection');
  });

  it('the tail starts after the LAST cue, without the cue words', () => {
    expect(correctionTail('I had two eggs, or actually no, I have 1 egg today')).toEqual(['have', '1', 'egg', 'today']);
    expect(correctionTail('send it to Bob, no, to Alice')).toEqual(['to', 'alice']);
    expect(correctionTail('lunch on tuesday actually no scratch that wednesday')).toEqual(['wednesday']);
    expect(correctionTail('no cue here at all')).toEqual([]);
  });

  it('every example the model is TAUGHT passes the check it is judged by', () => {
    // An example the safety check would reject teaches the model an answer the
    // server then throws away. That is exactly what the eggs sentence was.
    const { __dictation: { DICTATION_FEW_SHOT } } = require('../aiServices');
    const bad = [];
    for (let i = 0; i < DICTATION_FEW_SHOT.length; i += 2) {
      const input = DICTATION_FEW_SHOT[i].content;
      const output = DICTATION_FEW_SHOT[i + 1].content.replace(/^[CF]:\s*/, '');
      const r = checkCleanup(input, output, { ...opts, correction: hasSelfCorrectionCue(input) });
      if (!r.ok) bad.push(`${input} → ${r.reason}`);
    }
    expect(bad).toEqual([]);
  });

  it('without a cue nothing changes: the 60% floor still applies', () => {
    const raw = 'please send the updated contract to the legal team before the end of the week';
    expect(checkCleanup(raw, 'Please send it.', { ...opts, correction: false }).ok).toBe(false);
  });
});

describe('wiring', () => {
  it('cleanDictation uses the correction-aware check and logs rejections as rejections', () => {
    const ai = noComments(src('aiServices.js'));
    expect(ai).toMatch(/const \{ checkCleanup \} = require\('\.\/dictationSafety'\);/);
    expect(ai).toMatch(/correction: hasDisfluencyCues/);
    // `result === fallbackText` never held (the fallback is post-processed on
    // the way out), so rejections were logged as llm_haiku successes.
    expect(ai).not.toMatch(/result === fallbackText/);
    expect(ai).toMatch(/const \{ text: result, rejected: safetyRejected \} = parseCleanupResponse\(raw, fallbackText\);/);
  });

  it('the model is shown the reported sentences, and told "I mean" between two values is a correction', () => {
    const ai = src('aiServices.js');
    expect(ai).toContain("lets have a meeting on sunday i mean monday");
    expect(ai).toContain("i had peanut butter and jelly for lunch i mean dinner");
    expect(ai).toContain("i had like two or three 3 eggs today or actually no i have 1 egg today");
    expect(ai).toContain("C: I had 1 egg today.");
    const cfg = src('config.js');
    expect(cfg).toMatch(/"I mean" \(or "actually"\) between two values of the same kind is NOT a hedge/);
    expect(cfg).toMatch(/When the speaker restates the whole clause, keep one clause/);
  });

  it('the cleanup gate uses the module, on the RAW transcript', () => {
    const ai = noComments(src('aiServices.js'));
    expect(ai).toMatch(/const \{ hasSelfCorrectionCue, hasListCue \} = require\('\.\/dictationCues'\);/);
    expect(ai).toMatch(/const hasDisfluencyCues = hasSelfCorrectionCue\(rawText\);/);
    expect(ai).toMatch(/!hasStructuralCues && !hasDisfluencyCues\)/);
  });

  it('the model is shown both sentences as examples, and told a repeated slot means keep-the-last', () => {
    const ai = src('aiServices.js');
    expect(ai).toContain("i had a turkey sandwich for dinner actually no a peanut butter sandwich for dinner");
    expect(ai).toContain("C: I had a peanut butter sandwich for dinner.");
    expect(ai).toContain("lets have lunch on tuesday actually no scratch that wednesday and lets meet up at 10 at 11");
    expect(ai).toContain("C: Let\\'s have lunch on Wednesday and let\\'s meet up at 11.");
    const cfg = src('config.js');
    expect(cfg).toMatch(/A REPEATED SLOT with no cue is also a correction/);
    expect(cfg).toMatch(/Do not confuse this with a range or a list/);
  });
});
