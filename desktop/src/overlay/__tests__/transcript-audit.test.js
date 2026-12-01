import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const { auditTranscript, LOW } = createRequire(import.meta.url)(path.join(DESKTOP, 'lib', 'transcriptAudit.js'));

/**
 * EVERY LINE GETS A CONFIDENCE, AND THE EVIDENCE THAT LOWERED IT.
 *
 * Three witnesses — the screen, the shape of the conversation, the saved
 * voice profile — each either confirms a line's speaker, doubts it, or (the
 * screen alone, strongly) moves it. Pinned: the numbers, the flags, the
 * reassignment rule, that "Me" and unnamed lines are handled, and that the
 * input is never mutated.
 */

const S = (rows) => rows.map(([speaker, start, end, text]) => ({ speaker, start, end, text }));
const IV = (rows) => rows.map(([startSec, endSec, name, self]) => ({ startSec, endSec, name, self: !!self }));

describe('the screen', () => {
  it('confirms a named line lit under its own name, and moves one lit under another', () => {
    const segs = S([['John', 0, 10, 'Hello there.'], ['John', 11, 20, 'And this bit.'], ['Martin', 21, 30, 'Right.']]);
    const ivs = IV([[0, 10, 'John'], [11, 20, 'Martin'], [21, 30, 'Martin']]);
    const { segments, summary, receipt } = auditTranscript(segs, { intervals: ivs });
    expect(segments[0]).toMatchObject({ speaker: 'John', confidence: 0.95 });
    expect(segments[0].flags).toBeUndefined();
    expect(segments[1]).toMatchObject({ speaker: 'Martin', confidence: 0.85, flags: ['screen-reassigned:John→Martin'] });
    expect(segments[2]).toMatchObject({ speaker: 'Martin', confidence: 0.95 });
    expect(summary).toMatchObject({ lines: 3, far: 3, low: 0, reassigned: 1 });
    expect(receipt).toContain('1 reassigned by the screen');
    expect(segs[1].speaker).toBe('John');   // input untouched
  });

  it('only doubts, never moves, on weak disagreement or a short lit stretch', () => {
    const segs = S([['John', 0, 10, 'A long line.'], ['John', 20, 21.5, 'Yes.']]);
    // 4 s of 10 under Martin: 40 % — doubt, not a move. 1.5 s line lit under Martin: under the 2 s floor.
    const ivs = IV([[0, 4, 'Martin'], [20, 21.5, 'Martin']]);
    const { segments } = auditTranscript(segs, { intervals: ivs });
    expect(segments[0]).toMatchObject({ speaker: 'John', confidence: 0.6, flags: ['screen-disagrees:Martin'] });
    expect(segments[1].speaker).toBe('John');
    expect(segments[1].flags).not.toContain(expect.stringMatching(/reassigned/));
  });

  it('gives an anonymous label the name the screen lit for the whole line', () => {
    const segs = S([['Speaker 2', 0, 10, 'Something.']]);
    const { segments } = auditTranscript(segs, { intervals: IV([[0, 10, 'Dana']]) });
    expect(segments[0]).toMatchObject({ speaker: 'Dana', flags: ['screen-reassigned:Speaker 2→Dana'] });
  });

  it('ignores the user\'s own tile and reserved names as evidence', () => {
    const segs = S([['John', 0, 10, 'Hi.']]);
    const { segments } = auditTranscript(segs, { intervals: IV([[0, 10, 'Sami', true], [0, 10, 'Speaker 4']]) });
    expect(segments[0]).toMatchObject({ speaker: 'John', confidence: 0.85 });
    expect(segments[0].flags).toBeUndefined();
  });
});

describe('the shape of the conversation', () => {
  it('doubts an answer that comes from the voice that asked', () => {
    const segs = S([['John', 0, 5, 'What do you think?'], ['John', 6, 12, 'I think it is fine.'], ['Martin', 13, 18, 'Agreed.']]);
    const { segments } = auditTranscript(segs);
    expect(segments[1]).toMatchObject({ confidence: 0.65, flags: ['answers-own-question'] });
    expect(segments[2].flags).toBeUndefined();
    // a pause longer than 3 s is a monologue, not an exchange
    const later = auditTranscript(S([['John', 0, 5, 'Ready?'], ['John', 10, 12, 'Okay.']])).segments[1];
    expect(later.flags).toBeUndefined();
  });
});

describe('the profile', () => {
  it('doubts every line of a voice that does not sound like the person it was named after', () => {
    const segs = S([['John', 0, 10, 'a'], ['John', 11, 20, 'b'], ['Martin', 21, 30, 'c']]);
    const { segments } = auditTranscript(segs, { profileCheck: { John: { distance: 0.62, n: 5 }, Martin: { distance: 0.1, n: 5 } } });
    expect(segments[0]).toMatchObject({ confidence: 0.6, flags: ['voice-differs-from-profile:0.62'] });
    expect(segments[1].flags).toEqual(['voice-differs-from-profile:0.62']);
    expect(segments[2].flags).toBeUndefined();
    // a young profile (under 3 meetings) is not trusted enough to doubt the screen
    expect(auditTranscript(segs, { profileCheck: { John: { distance: 0.62, n: 2 } } }).segments[0].flags).toBeUndefined();
  });
});

describe('confidence', () => {
  it('bases: Me 0.95, screen-confirmed name 0.95, name 0.85, Speaker N 0.6, others 0.5 (at the bar, not under it); flags subtract; low is under 0.5', () => {
    const segs = S([['Me', 0, 5, 'x'], ['John', 6, 10, 'x'], ['Speaker 1', 11, 15, 'x'], ['others', 16, 20, 'x'], ['others', 21, 21.5, 'x']]);
    const { segments, summary } = auditTranscript(segs);
    expect(segments.map((s) => s.confidence)).toEqual([0.95, 0.85, 0.6, 0.5, 0.4]);
    expect(segments[4].flags).toEqual(['short']);
    expect(summary.low).toBe(1);   // only the flagged one: an un-split "others" is not doubtful by itself
    expect(LOW).toBe(0.5);
    expect(summary.far).toBe(4);
  });

  it('is quiet when nothing is notable, and safe on junk', () => {
    const { receipt } = auditTranscript(S([['John', 0, 10, 'fine'], ['Martin', 11, 20, 'fine']]));
    expect(receipt).toBeNull();
    const r = auditTranscript([null, { speaker: 'John', text: 'no times' }, 'junk']);
    expect(r.segments[0]).toBeNull();
    expect(r.segments[1]).toMatchObject({ speaker: 'John', confidence: 0.85 });
    expect(r.segments[2]).toBe('junk');
    expect(auditTranscript(null).segments).toEqual([]);
  });
});
