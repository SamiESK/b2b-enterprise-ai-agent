import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// "I asked it to update the note. It said it updated it, and I didn't see the
// updated card" — until the strip was reopened (2026-10-22).
//
// The reply wrote no [NOTE_UPDATE] block, so the server asked once more for
// one and saved it. But it did that AFTER the stream's done had gone out, and
// it never sent the block: every client draws a note card from the block in
// the text and settles the reply at done. The note was saved and the saved
// conversation had the block (the reopened chat, read back from the server,
// showed the card); the live reply never did. The recovery now runs in the
// moment before done, as the Assistant check does, and sends its block as a
// chunk.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const AI = readFileSync(path.resolve(HERE, '..', 'routes/ai.js'), 'utf8');

const hookAt = AI.indexOf('const _forcedNoteBeforeDone = async () => {');
const hook = AI.slice(hookAt, AI.indexOf('\n    };', hookAt));
const loopAt = AI.indexOf('for await (const event of stream) {');
const loop = AI.slice(loopAt, AI.indexOf("logger.info('ai', `[TIMING] stream complete", loopAt));

describe('a recovered note reaches the client before done', () => {
  it('the recovery runs on the stream\'s done, before done is sent on', () => {
    const call = loop.indexOf("if (event.type === 'done' && !_noteChecked) await _forcedNoteBeforeDone();");
    // The loop's last write is the one that sends every event on, done included.
    const forward = loop.lastIndexOf('res.write(`data: ${JSON.stringify(event)}\\n\\n`);');
    expect(call).toBeGreaterThan(-1);
    expect(forward).toBeGreaterThan(-1);
    expect(call).toBeLessThan(forward);
  });

  it('sends the block as a chunk and keeps it in the reply that is saved', () => {
    expect(hookAt).toBeGreaterThan(-1);
    expect(hook).toMatch(/res\.write\(`data: \$\{JSON\.stringify\(\{ type: 'chunk', content: _blk \}\)\}/);
    expect(hook).toMatch(/fullResponse \+= _blk;/);
    // The same scrub every streamed chunk gets (no em dashes anywhere).
    expect(hook).toMatch(/const _blk = sanitizeOutput\(/);
  });

  it('is asked of the same reply and conversation as before', () => {
    expect(hook).toMatch(/NI\.needsForcedNote\(command, fullResponse, \{ isQuestion: _isQuestion, history: conversationHistory \}\)/);
    expect(hook).toMatch(/NI\.forcedNoteUserMessage\(command, fullResponse, conversationHistory, notesCtx\)/);
  });

  it('runs once: after the stream only when no done came, and before the notes are parsed', () => {
    expect(AI.match(/await _forcedNoteBeforeDone\(\)/g)).toHaveLength(2);
    const fallback = AI.indexOf('if (!_noteChecked) await _forcedNoteBeforeDone();');
    const parse = AI.indexOf('const noteBlockRe = /\\[NOTE_(CREATE|UPDATE|DELETE)\\]');
    expect(fallback).toBeGreaterThan(loopAt);
    expect(parse).toBeGreaterThan(fallback);
    // The recovery no longer lives after the stream on its own.
    expect(AI).not.toMatch(/fullResponse \+= `\\n\$\{block\[0\]\}`/);
  });
});
