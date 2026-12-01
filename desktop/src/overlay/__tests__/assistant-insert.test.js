// @vitest-environment node
/**
 * "Using the same format, add a section" (2026-10-12), and why the first try
 * did nothing:
 *   - a change in place is plain text, so new content in the document's own
 *     format could not be made at all (assistant/blocks.js, inserts);
 *   - a long request cut the 10206-character Google Doc at 10000, so the
 *     server would not offer an edit to a document it could not see whole
 *     (lib/contextBudget.js);
 *   - "okay add it" did not bring the screen along, and the section was
 *     pasted wherever the cursor was (lib/screenRef.js).
 * The runs themselves are in assistant-runner-2.test.js.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const blocks = require(path.join(D, 'lib', 'assistant', 'blocks.js'));
const policy = require(path.join(D, 'lib', 'assistant', 'policy.js'));
const { screenContextBudget, trimScreenContext, SCREEN_TEXT_MAX } = require(path.join(D, 'lib', 'contextBudget.js'));
const { commandReferencesScreen, wantsFreshScreen } = require(path.join(D, 'lib', 'screenRef.js'));

describe('new content as a document editor pastes it (blocks.js)', () => {
  const SECTION = [
    '## 13. Problem: Screening Instagram videos',
    '',
    'Before a reel reaches **Approve**, the code *screens* it.',
    '',
    '**Steps**',
    '1. Open a reel.',
    '2. Run the screen.',
    '',
    '**Done when**',
    '- [ ] Videos that break the terms are flagged.',
    '- [x] A flagged video cannot be approved.',
    '☐ Already a box',
  ].join('\n');

  it('headings, paragraphs and real lists: not <br>s in one paragraph', () => {
    expect(blocks.blocksHtml(SECTION)).toBe(
      '<h2>13. Problem: Screening Instagram videos</h2>'
      + '<p>Before a reel reaches <b>Approve</b>, the code <i>screens</i> it.</p>'
      + '<p><b>Steps</b></p>'
      + '<ol><li>Open a reel.</li><li>Run the screen.</li></ol>'
      + '<p><b>Done when</b></p>'
      + '<ul><li>☐ Videos that break the terms are flagged.</li><li>☑ A flagged video cannot be approved.</li><li>☐ Already a box</li></ul>',
    );
    expect(blocks.blocksHtml(SECTION)).not.toContain('<br>');
  });

  it('the same as plain text, one line a block or item, for an app that takes only that', () => {
    expect(blocks.blocksText(SECTION).split('\n')).toEqual([
      '13. Problem: Screening Instagram videos',
      'Before a reel reaches Approve, the code screens it.',
      'Steps',
      '1. Open a reel.',
      '2. Run the screen.',
      'Done when',
      '☐ Videos that break the terms are flagged.',
      '☑ A flagged video cannot be approved.',
      '☐ Already a box',
    ]);
  });

  it('the model\'s words are text, never markup', () => {
    expect(blocks.blocksHtml('<img src=x onerror=alert(1)>\n- <script>x</script>')).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p><ul><li>&lt;script&gt;x&lt;/script&gt;</li></ul>');
  });
});

describe('an insert\'s rules (policy.js; the server keeps the same, server/assistantCapabilities.js)', () => {
  const DOC = 'Bugs\n* ☐ Fix login\n* ☐ Add export\nThe end of the plan.';

  it('{ after, insert }: one line to go after, the content in markdown', () => {
    expect(policy.cleanEdits([{ after: 'The end of the plan.', insert: '## New\r\n- [ ] x\n' }])).toEqual([{ after: 'The end of the plan.', insert: '## New\n- [ ] x' }]);
    expect(policy.cleanEdits([{ after: 'two\nlines', insert: 'x' }])).toBeNull();
    expect(policy.cleanEdits([{ after: 'x', insert: '   ' }])).toBeNull();
    expect(policy.cleanEdits([{ after: 'x', insert: 'y'.repeat(4001) }])).toBeNull();
  });

  it('only after a whole line that is in the document once: never into the middle of one', () => {
    const r = policy.matchEdits(policy.cleanEdits([
      { after: 'the end of the plan.', insert: 'a' },   // Find ignores case
      { after: 'Fix', insert: 'b' },                    // in the document once, but mid-line
      { after: 'Gone', insert: 'c' },
    ]), DOC);
    expect(r.ready.map((e) => e.insert)).toEqual(['a']);
    expect(r.missing.map((e) => e.insert)).toEqual(['b', 'c']);
  });

  it('after a list item a second Return leaves the list; a list mark copied with the line comes off', () => {
    expect(policy.afterListItem(DOC, 'Add export')).toBe(true);
    expect(policy.afterListItem(DOC, 'The end of the plan.')).toBe(false);
    expect(policy.bareEdit({ after: '* ☐ Add export', insert: 'x' })).toEqual({ after: '☐ Add export', insert: 'x' });
    expect(policy.addsLines({ after: 'a', insert: 'b' })).toBe(true);   // never in a spreadsheet
  });
});

describe('a whole Google Doc is never cut for a long request (contextBudget.js)', () => {
  const DOC_TAB = '[Focused app: Safari]\n\n[Browser tab — ReelHunter - Google Docs · https://docs.google.com/document/d/1AbC/edit]\n';

  // Since 2026-10-28 every command sends the screen text whole up to one budget
  // (ADR 0032, "whole text first"), so the length of the request cuts nothing.
  it('a long command sends the document whole: the budget does not depend on the request', () => {
    for (const len of [0, 100, 481, 900, 5000]) expect(screenContextBudget(len), String(len)).toBe(SCREEN_TEXT_MAX);
    const doc = DOC_TAB + 'x'.repeat(150_000);
    expect(trimScreenContext(doc)).toBe(doc);
  });

  it('past the budget the text is cut with a note the server reads as "not whole"', () => {
    const cut = trimScreenContext(DOC_TAB + 'x'.repeat(SCREEN_TEXT_MAX + 5000));
    expect(cut.startsWith(DOC_TAB)).toBe(true);
    // server/assistantCapabilities.js screenTextComplete keys on "context truncated".
    expect(cut).toMatch(/\n\n\[… context truncated: [\d,]+ more characters were not included\]$/);
  });

  it('the strip, the voice pill and the main chat all use it', () => {
    expect(read('ipc/strip.js')).toMatch(/require\('\.\.\/lib\/contextBudget'\)\.trimScreenContext\(contextForAI\)/);
    expect(read('ipc/pill.js')).toMatch(/require\('\.\.\/lib\/contextBudget'\)\.trimScreenContext\(aiScreenContext\)/);
    expect(read('ipc/conversations.js')).toMatch(/require\('\.\.\/lib\/contextBudget'\)\.trimScreenContext\(capturedScreenContext\)/);
    for (const f of ['ipc/strip.js', 'ipc/pill.js', 'ipc/conversations.js']) {
      expect(read(f), f).not.toMatch(/> 500 \? 6000 : .{0,20}> 200 \? 10000 : 16000/);
      expect(read(f), f).not.toMatch(/screenContextBudget\(/);
    }
  });
});

describe('"okay add it" brings the screen along (screenRef.js)', () => {
  it('a go-ahead to change what is on screen points at it, even on a follow-up', () => {
    for (const c of ['okay add it', 'yes, put it in', 'go ahead', 'apply the changes', 'insert the new section', 'add those', 'do it']) {
      expect(commandReferencesScreen(c, { isFollowUp: true }), c).toBe(true);
      expect(wantsFreshScreen(c, { isFollowUp: true }), c).toBe(true);
    }
  });

  it('a follow-up about the answer still does not', () => {
    for (const c of ['make it shorter', 'can you expand on that?', 'thanks', 'what about the second one']) {
      expect(commandReferencesScreen(c, { isFollowUp: true }), c).toBe(false);
    }
  });
});
