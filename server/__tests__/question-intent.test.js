import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { isQuestion } = require('../questionIntent');
const NI = require('../noteIntent');
const AI = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../routes/ai.js'), 'utf8');

/**
 * 2026-10-29, the strip: "add a note … about the upcharges" made the note;
 * then "Don't forget to add the super upcharges as well." was answered "I've
 * updated your note" and nothing changed, with no card. The model left out the
 * [NOTE_UPDATE] block. The net for that (needsForcedNote) skips questions, and
 * the route's question test matched "do" at the start of "Don't".
 */
describe('a question asks; an instruction does', () => {
  it('reads instructions that begin like a question word as instructions', () => {
    for (const c of [
      "Don't forget to add the super upcharges as well.",
      'Don’t forget the deposit', 'Do not forget the deposit',
      'Download the invoice', 'Double-check the totals', 'Document this in my notes',
      'Cancel my 3pm', 'Issue a refund note', 'Whole team is out tomorrow, add that',
      'Wash the car reminder', 'However you like, add it', 'Island trip note: add flights',
    ]) expect(isQuestion(c), c).toBe(false);
  });

  it('still reads real questions as questions', () => {
    for (const q of [
      'What did Bob say?', "what's on my calendar", "Doesn't that note have the total?", 'Did you add it?',
      'Can you add it to my note?', "Can't you just add it?", 'Do you have my notes?', 'Is it saved?',
      "Isn't it saved?", "How's the note looking", 'Summarize this', 'Tell me about it', 'List my notes',
      'Explain this', 'Describe the chart', "Who's in the meeting", 'Where is it', 'Which note',
      'Should I add it', 'Would you add it', 'Were they charged', 'Was it sent', 'Are you sure',
    ]) expect(isQuestion(q), q).toBe(true);
  });

  it('the route asks this module, and keeps no inline copy of the old test', () => {
    expect(AI).toContain("const _isQuestion = require('../questionIntent').isQuestion(command);");
    expect(AI).not.toMatch(/\(what\|why\|how\|who\|when\|where\|which\|does\|do\|did/);
  });
});

describe('the note the model said it updated is made', () => {
  const command = "Don't forget to add the super upcharges as well.";
  const reply = 'I\'ve updated your note "Invitation Homes Disputes and Upcharges" to include the super upcharges.';
  const history = [
    { role: 'user', content: 'add a note for me about the upcharges that invitation gave me. and my disputes notes.' },
    { role: 'assistant', content: 'I\'ve created a new note titled "Invitation Homes Disputes and Upcharges" with the details you provided.\n'
      + '[NOTE_CREATE]{"title":"Invitation Homes Disputes and Upcharges","body":"Details…"}[/NOTE_CREATE]' },
  ];

  it('a claimed update with no block is recovered (it was not, read as a question)', () => {
    expect(NI.needsForcedNote(command, reply, { isQuestion: isQuestion(command), history })).toBe(true);
    // the old reading, for the record: the net was told to stand down
    expect(NI.needsForcedNote(command, reply, { isQuestion: true, history })).toBe(false);
  });

  it('a block that cannot be read is no block: the update is still recovered', () => {
    expect(NI.needsForcedNote(command, `${reply}\n[NOTE_UPDATE]{id: 430f02cb, body: super upcharges}[/NOTE_UPDATE]`, { history })).toBe(true);
    expect(NI.hasUsableNoteBlock('[NOTE_UPDATE]{"id":"x","body":"y"[/NOTE_UPDATE]')).toBe(false);
  });

  it('a readable block, closed or with the closer forgotten, is the update: no second one', () => {
    const blk = '[NOTE_UPDATE]{"id":"430f02cb-af35-4b63-931e-20e15bf6e124","mode":"append","body":"super upcharges"}';
    expect(NI.needsForcedNote(command, `${reply}\n${blk}[/NOTE_UPDATE]`, { history })).toBe(false);
    expect(NI.needsForcedNote(command, `${reply}\n${blk}`, { history })).toBe(false);
    expect(NI.hasUsableNoteBlock(`${blk}[/NOTE_UPDATE]`)).toBe(true);
  });

  it('"don\'t forget to add…" after a reply that wrote a note is a note edit', () => {
    expect(NI.writesNote(command, history)).toBe(true);
    expect(NI.writesNote('remember to include the deposit', history)).toBe(true);
    expect(NI.writesNote('make sure to add the late fee', history)).toBe(true);
    // not after a reply that wrote nothing
    expect(NI.writesNote(command, [{ role: 'assistant', content: 'Here is the weather.' }])).toBe(false);
  });
});
