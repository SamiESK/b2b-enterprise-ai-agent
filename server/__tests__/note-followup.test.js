import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';

const require = createRequire(import.meta.url);
const NI = require('../noteIntent');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

/**
 * The conversation (2026-10-04), verbatim:
 *   user: "update the note about father laws to also include more notes to be
 *          added about enterprise solutions"
 *   assistant: "I will update the note … Please provide the additional notes
 *          you'd like to add."                       ← asked instead of acting
 *   user: "just add test1, 2 and 3"
 *   assistant: "Here are the updated notes for your father-in-law's project …
 *          test1 test2 test3"                         ← claimed it, saved nothing
 *   user: "add it to the notes"                       ← only now saved
 */
const ASKED = "I will update the note about your father-in-law's project to include more details on enterprise solutions. Please provide the additional notes you'd like to add.";
const history = [
  { role: 'user', content: 'update the note about father laws to also include more notes to be added about enterprise solutions' },
  { role: 'assistant', content: ASKED },
];
const CLAIM = "Here are the updated notes for your father-in-law's project, including the additional details about enterprise solutions:\n\ntest1\n\ntest2\n\ntest3";

describe('the answer to "what should I add to the note?" is saved', () => {
  it('sees that the last reply asked for note content', () => {
    expect(NI.pendingNoteRequest(history)).toBe(true);
  });

  it('"just add test1, 2 and 3" never says "note" — it still needs a note', () => {
    expect(NI.asksForNote('just add test1, 2 and 3')).toBe(false);          // why nothing caught it
    expect(NI.needsForcedNote('just add test1, 2 and 3', CLAIM, { history })).toBe(true);
  });

  it('…but not when the model did save it, or the user asks a question back', () => {
    expect(NI.needsForcedNote('just add test1, 2 and 3', 'Added.\n[NOTE_UPDATE]{"id":"x","mode":"append","body":"test1"}[/NOTE_UPDATE]', { history })).toBe(false);
    expect(NI.needsForcedNote('wait, which note?', 'The one about the project.', { history, isQuestion: true })).toBe(false);
  });

  it('a reply that already acted is not a pending question', () => {
    expect(NI.pendingNoteRequest([...history.slice(0, 1), { role: 'assistant', content: 'Done.\n[NOTE_UPDATE]{"id":"x","mode":"append","body":"y"}[/NOTE_UPDATE] What else would you like to add?' }])).toBe(false);
    expect(NI.pendingNoteRequest([{ role: 'assistant', content: 'What would you like for dinner?' }])).toBe(false);
  });
});

describe('a claimed update with nothing saved is caught', () => {
  it('"Here are the updated notes…" and "I\'ve updated your … note"', () => {
    expect(NI.claimsNote(CLAIM)).toBe(true);
    expect(NI.claimsNote("I've updated your project note with those.")).toBe(true);
    expect(NI.claimsNote('Here are some ideas for the project.')).toBe(false);
  });
});

describe('the forced retry can ADD to the named note, not only create one', () => {
  it('the system prompt offers NOTE_UPDATE with an id from NOTES, never invented', () => {
    expect(NI.FORCED_NOTE_SYSTEM).toContain('[NOTE_UPDATE]{"id":"<the quoted UUID from NOTES, copied exactly>","mode":"append"');
    expect(NI.FORCED_NOTE_SYSTEM).toContain('NEVER invent an id');
  });

  it('the retry sees the NOTES list', () => {
    const msg = NI.forcedNoteUserMessage('just add test1, 2 and 3', CLAIM, history, '\n\nNOTES (…):\n- [id d290f1ee-6c54-4b01-90e6-d701748f0851] "Notes for Father in Law\'s project"');
    expect(msg).toContain('[id d290f1ee-6c54-4b01-90e6-d701748f0851] "Notes for Father in Law\'s project"');
  });

  it('the route passes the history and NOTES, and keeps a NOTE_UPDATE the retry returns', () => {
    const ai = read('routes/ai.js');
    expect(ai).toContain('NI.needsForcedNote(command, fullResponse, { isQuestion: _isQuestion, history: conversationHistory })');
    expect(ai).toContain('NI.forcedNoteUserMessage(command, fullResponse, conversationHistory, notesCtx)');
    expect(ai).toContain('forced.match(/\\[NOTE_(CREATE|UPDATE)\\][\\s\\S]*?\\[\\/NOTE_\\1\\]/)');
  });
});

describe('the prompt: act, don\'t ask; one-line confirmation', () => {
  const ae = read('actionEngine.js');
  it('the live prompt carries the rules', () => {
    // COMBINED_SYSTEM_PROMPT is the one system prompt (ADR 0033); the longer
    // wording of these rules was in a second prompt that nothing sent.
    expect(ae).toContain('- ACT, DON\'T ASK: an add to a note is reversible (Undo)');
    expect(ae).toContain('If your previous reply asked what to add, the user\'s next message IS the content: emit the [NOTE_UPDATE] now.');
    expect(ae).toContain('NEVER claim a note was added/updated without the block in this reply');
    expect(ae).toContain('confirm in ONE short sentence naming the note');
  });
});
