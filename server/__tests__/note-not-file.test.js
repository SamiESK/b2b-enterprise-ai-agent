import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// "I asked it to write me a note, and it made me an MCP server submission
// document." Two turns, verbatim from that conversation:
//   1. a dictated ask ending "Put that into the notes section for me" — the
//      model drafted the outline and wrote no note;
//   2. "Now put it into notes" — the model claimed "I've added the scoping
//      document outline to your notes", wrote no note, and the file-promise
//      detector read "added … document" as a promised FILE and built a DOCX
//      from the screen (the Claude submission form).
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const N = require_(path.resolve(SERVER, 'noteIntent.js'));
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');

const TURN1 = {
  command: 'Okay. David asked me today to scope out the new PMS integration with CloudBeds. He wants a scoping doc by next Friday covering the endpoints. Can he draft an outline for the scoping doc? Put that into a into the notes section for me.',
  reply: 'Sure, here\'s a draft outline for the scoping document: … Once finalized, you can add this outline to your notes.',
};
const TURN2 = {
  command: 'Okay. That\'s good. Now I\'ll put it into notes.',
  reply: 'I\'ve added the scoping document outline to your notes.',
};

describe('a note request ends in a note', () => {
  it('both turns: no forced file, and a forced note', () => {
    for (const t of [TURN1, TURN2]) {
      expect(N.suppressForcedFile(t.command, t.reply)).toBe(true);
      expect(N.needsForcedNote(t.command, t.reply)).toBe(true);
    }
  });

  it('a reply that already carries a note block is left alone', () => {
    expect(N.needsForcedNote(TURN2.command, 'Done. [NOTE_CREATE]{"title":"x","body":"y"}[/NOTE_CREATE]')).toBe(false);
  });

  it('other ways of asking', () => {
    for (const c of ['save this as a note', 'note this down', 'make a note of the action items', 'add that to my notes', 'can you put this in a new note',
      'can you create me a rough outline in my notes to scope this out', 'draft this into a new note', 'write the action items into my notes']) {
      expect(N.asksForNote(c), c).toBe(true);
    }
  });

  it('"can you create … in my notes" is a request, not a question', () => {
    // The route's question test matches anything starting "can"; it used to veto this.
    expect(N.needsForcedNote('can you create me a rough outline in my notes to scope this out',
      'Please let me know if you want me to create this outline in your notes.', { isQuestion: true })).toBe(true);
  });

  it('reading notes is not writing one', () => {
    for (const c of ["what's in my notes about Cloudbeds?", 'search my notes for the budget', 'find the Cloudbeds outline in my notes',
      'is there anything in my notes about David', 'open the scoping doc in my notes', 'summarize what I have from my notes']) {
      expect(N.asksForNote(c), c).toBe(false);
    }
  });

  it('a real file request still gets a file', () => {
    for (const c of ['make a PDF of this', 'export this as a spreadsheet', 'create a word document from my notes', 'save my notes as a PDF']) {
      expect(N.suppressForcedFile(c, ''), c).toBe(false);
    }
  });

  it('questions and ordinary asks force nothing', () => {
    expect(N.needsForcedNote('what notes do I have?', '', { isQuestion: true })).toBe(false);
    for (const c of ['summarize this page', 'draft a reply to Dana', 'write me a scoping doc outline']) {
      expect(N.needsForcedNote(c, 'Here it is.'), c).toBe(false);
      expect(N.suppressForcedFile(c, 'Here it is.'), c).toBe(false);
    }
  });

  it('the forced note is built from the conversation, never the screen', () => {
    const msg = N.forcedNoteUserMessage(TURN2.command, TURN2.reply, [
      { role: 'user', content: TURN1.command },
      { role: 'assistant', content: '1. Introduction\n2. API integrations' },
    ]);
    expect(msg).toContain('2. API integrations');
    expect(msg).not.toMatch(/screen/i);
    expect(N.FORCED_NOTE_SYSTEM).toMatch(/ONLY a single note block and NOTHING else/);
    expect(N.FORCED_NOTE_SYSTEM).toContain('[NOTE_CREATE]{"title":"short descriptive title","body":"the note content"}[/NOTE_CREATE]');
  });
});

describe('wiring in routes/ai.js', () => {
  it('a note exchange cannot force a file', () => {
    expect(AI).toMatch(/const _aboutNotes = require\('\.\.\/noteIntent'\)\.suppressForcedFile\(command, fullResponse\);/);
    expect(AI).toMatch(/const _cmdWantsFile = _editDocMode \|\| \(!_aboutNotes && \(_modelPromisedFile \|\| _cmdEditsPriorFile\)\) \|\| \(!_aboutNotes &&/);
  });

  it('the forced note runs before the note parser, which then saves it', () => {
    const forced = AI.indexOf('NI.needsForcedNote(command, fullResponse, { isQuestion: _isQuestion, history: conversationHistory })');
    const parser = AI.indexOf('Parse [NOTE_CREATE]/[NOTE_UPDATE]/[NOTE_DELETE] blocks and execute them.');
    expect(forced).toBeGreaterThan(0);
    expect(parser).toBeGreaterThan(forced);
    // The block goes into the reply the parser reads (and, before done, to
    // the client: note-before-done.test.js).
    expect(AI).toMatch(/const _blk = sanitizeOutput\(`\\n\$\{block\[0\]\}`\);[\s\S]{0,200}fullResponse \+= _blk;/);
  });
});
