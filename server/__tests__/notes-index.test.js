import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * The NOTES block: each saved note's id, title and first words, in every
 * command's context (routes/ai.js), so the model can name a note to update.
 *
 * The live scorecard, 2026-11-04 (4 answers a side): "what's in my Acme note?"
 * was answered, 1 run in 4, with the note's first 100 characters quoted as if
 * they were all of it («Your "Acme renewal" note says: "… and she wants SSO
 * before the"»), and "what did I promise Priya?" from the same words, with no
 * lookup. Nothing said the preview was cut. Now a cut preview says so.
 */
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const { notesIndexContext } = require_(path.join(SERVER, 'notesIndex.js'));

const ACME = {
  id: 'n1', title: 'Acme renewal', updated_at: '2026-10-30T16:20:00Z',
  body: 'Renewal is due March 1. Main contact is Priya Nair, head of IT at Acme, and she wants SSO before they sign. Pricing: $40 a seat for the first 50 seats, $32 after that.',
};
const SHORT = { id: 'n2', title: 'Phone', updated_at: '2026-10-29T09:00:00Z', body: 'Call   the\nbank.' };

describe('the NOTES block', () => {
  it('a cut preview says it is cut, and how much of the note it shows', () => {
    const ctx = notesIndexContext([ACME], { previewChars: 100 });
    const total = ACME.body.length;
    expect(ctx).toContain(`- [id n1] "Acme renewal" (updated 2026-10-30): Renewal is due March 1. Main contact is Priya Nair, head of IT at Acme, and she wants SSO before the… (first 100 of ${total} characters)`);
    expect(ctx).not.toContain('$32');
  });

  it('a note that fits is shown whole, with nothing added', () => {
    const ctx = notesIndexContext([SHORT], { previewChars: 100 });
    expect(ctx).toContain('- [id n2] "Phone" (updated 2026-10-29): Call the bank.\n');
    expect(ctx).not.toMatch(/…|characters\)/);
  });

  it('keeps the header the model and the scorecard know, and is empty with no notes', () => {
    expect(notesIndexContext([ACME, SHORT], { previewChars: 100 })).toMatch(/^\n\nNOTES \(the user's saved notes — use these ids for note updates\/deletes\):\n- \[id n1\][^\n]*\n- \[id n2\][^\n]*\n$/);
    expect(notesIndexContext([], { previewChars: 100 })).toBe('');
    expect(notesIndexContext(null)).toBe('');
  });

  it('an empty note or a missing title or date still makes a line', () => {
    expect(notesIndexContext([{ id: 'n3', body: '' }], { previewChars: 100 })).toContain('- [id n3] "Untitled"\n');
  });

  it('the command route and the live scorecard build it with this one function', () => {
    const route = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');
    expect(route).toMatch(/const notesCtx = notesIndexContext\(userNotes, \{ previewChars: NOTES\.previewChars \}\);/);
    expect(route).not.toMatch(/slice\(0, NOTES\.previewChars\)/);
    const live = readFileSync(path.join(SERVER, 'scorecard/live.js'), 'utf8');
    expect(live).toMatch(/notesIndexContext\(fx\.NOTES, \{ previewChars: n \}\)/);
  });
});
