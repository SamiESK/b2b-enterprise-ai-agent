/**
 * A control block whose closer the model forgot (2026-10-26, "fix this, man
 * this keeps happening"): the reply read
 *
 *   I've created a new note with your to-do list.
 *   [NOTE_CREATE]{"title":"Morning To-Do List","body":"- [ ] …"}
 *
 * and stopped — no [/NOTE_CREATE]. Every block pattern wanted the closer, so
 * the raw JSON stood in the reply, the server never created the note, and the
 * step read "Not done". shared/control-blocks.js normalizeControlMarkers now
 * puts the closer back right after the JSON object (the server and the phone
 * run the same function: server/__tests__/control-markers.test.js). Here: the
 * display and paste paths on the user's own reply, and the surfaces that read
 * stored content going through the normaliser.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { stripControlBlocks, normalizeControlMarkers, closeUnclosedBlocks } from '../../shared/control-blocks.js';
import { stripActionMarkers } from '../../shared/markers.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');

const TODO = '[NOTE_CREATE]{"title":"Morning To-Do List","body":"- [ ] Check the 1st PR that came in this morning\\n- [ ] Take a shower\\n- [ ] Take a shit"}';
const REPLY = `I've created a new note with your to-do list.\n${TODO}`;

describe('the reply as the user saw it', () => {
  it('is shown without the block, and the block is read as a note', () => {
    expect(stripControlBlocks(REPLY)).toBe("I've created a new note with your to-do list.");
    const t = normalizeControlMarkers(REPLY);
    const m = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/.exec(t);
    expect(m && m[1]).toBe('CREATE');
    expect(JSON.parse(m[2]).title).toBe('Morning To-Do List');
  });

  it('prose after the block is kept, on screen and when pasted', () => {
    const withTail = `${REPLY}\nAnything else?`;
    expect(stripControlBlocks(withTail)).toBe("I've created a new note with your to-do list.\n\nAnything else?");
    // The paste path used to cut from the opener to the END of the text.
    expect(stripActionMarkers(withTail)).toBe("I've created a new note with your to-do list.\n\nAnything else?");
  });

  it('a block still streaming is not closed early; a closed one is left alone', () => {
    const partial = '[NOTE_CREATE]{"title":"x","body":"abc';
    expect(closeUnclosedBlocks(partial)).toBe(partial);
    const closed = '[NOTE_CREATE]{"a":1}[/NOTE_CREATE]';
    expect(closeUnclosedBlocks(closed)).toBe(closed);
    expect(closeUnclosedBlocks('no markers here, see [1]')).toBe('no markers here, see [1]');
  });
});

describe('the surfaces that read stored content', () => {
  it('the overlay history re-render and the paste stripper go through the normaliser', () => {
    expect(read('src', 'overlay', 'ipc-handlers.js')).toMatch(/let aiText = normalizeControlMarkers\(m\.content \|\| ''\);/);
    const markers = read('src', 'shared', 'markers.js');
    expect(markers).toMatch(/import \{ normalizeControlMarkers \} from '\.\/control-blocks\.js';/);
    expect(markers).toMatch(/return normalizeControlMarkers\(text\)\s*\n\s*\.replace\(_ACTION_BLOCK_RE, ''\)/);
  });
});
