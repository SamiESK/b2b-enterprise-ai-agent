import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { noteCardSummary, addedPreviewHtml, appendedText, fillNoteTitle, withPreview, _resetNotesCache } from '../../shared/note-card.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * "Note — Note updated" told the user nothing, and a chat reopened from
 * history never got the full card. The card now says which note, what changed
 * and the added lines, from the block itself.
 */
const ID = 'd290f1ee-6c54-4b01-90e6-d701748f0851';

describe('what the card says', () => {
  it('an append: the lines it added', () => {
    expect(noteCardSummary('UPDATE', { id: ID, mode: 'append', body: 'test1\ntest2\ntest3' }))
      .toEqual({ title: null, sub: 'Added 3 lines', added: ['test1', 'test2', 'test3'] });
  });

  it('the server row (live): only what is new, worked out from the old body', () => {
    const s = noteCardSummary('UPDATE', { title: 'Notes for Father in Law\'s project', mode: 'append', prev_body: 'Kickoff\nScope', body: 'Kickoff\nScope\n\ntest1' });
    expect(s).toEqual({ title: 'Notes for Father in Law\'s project', sub: 'Added 1 line', added: ['test1'] });
  });

  it('a rewrite, a new note, a delete', () => {
    expect(noteCardSummary('UPDATE', { mode: 'replace', body: 'x' }).sub).toBe('Note rewritten');
    expect(noteCardSummary('CREATE', { title: 'Groceries', body: 'milk\neggs' })).toEqual({ title: 'Groceries', sub: 'New note · 2 lines', added: ['milk', 'eggs'] });
    expect(noteCardSummary('DELETE', { id: ID }).sub).toBe('Note deleted');
    expect(noteCardSummary('UPDATE', null).sub).toBe('Note updated');
  });

  it('the preview shows the items, not the list syntax ("- test1" read as a typo)', () => {
    expect(noteCardSummary('UPDATE', { mode: 'append', body: 'Enterprise Solutions:\n- test1\n* test2\n1. test3\n- [ ] todo\n## Next' }).added)
      .toEqual(['Enterprise Solutions:', 'test1', 'test2', 'test3', 'todo', 'Next']);
  });

  it('appendedText only trusts a body that grew at the end', () => {
    expect(appendedText('a', 'a\n\nb')).toBe('b');
    expect(appendedText('a', 'x')).toBe('');
    expect(appendedText('', 'x')).toBe('x');
  });

  it('the preview: green + rows, at most four, escaped', () => {
    const html = addedPreviewHtml(['<b>1</b>', '2', '3', '4', '5', '6']);
    expect(html.match(/qmac-dl qmac-add/g)).toHaveLength(4);
    expect(html).toContain('+2 more');
    expect(html).toContain('&lt;b&gt;1&lt;/b&gt;');
    expect(addedPreviewHtml([])).toBe('');
  });
});

describe('in the page', () => {
  let doc;
  beforeEach(() => { doc = new JSDOM('<body></body>').window.document; global.document = doc; _resetNotesCache(); });

  it('withPreview turns the row card into the column card with the preview under it', () => {
    const card = doc.createElement('div');
    card.className = 'qmac-card';
    card.innerHTML = '<span class="qmac-tile"></span><div class="qmac-cbody"><span class="qmac-ctitle">Note</span></div>';
    withPreview(card, addedPreviewHtml(['test1']));
    expect(card.classList.contains('qmac-col')).toBe(true);
    expect(card.querySelector('.qmac-crow .qmac-ctitle')).not.toBe(null);
    expect(card.querySelector('.qmac-cdet .qmac-add').textContent).toContain('test1');
  });

  it('fillNoteTitle puts the real title on a card whose block had none — one fetch for many cards', async () => {
    let calls = 0;
    const getNotes = async () => { calls++; return [{ id: ID, title: 'Notes for Father in Law\'s project' }]; };
    const mk = () => { const c = doc.createElement('div'); c.innerHTML = '<span class="qmac-ctitle">Note</span>'; return c; };
    const a = mk(), b = mk();
    expect(await fillNoteTitle(a, ID, getNotes)).toBe(true);
    expect(await fillNoteTitle(b, ID, getNotes)).toBe(true);
    expect(a.querySelector('.qmac-ctitle').textContent).toBe('Notes for Father in Law\'s project');
    expect(calls).toBe(1);
    expect(await fillNoteTitle(mk(), 'nope', getNotes)).toBe(false);
  });
});

describe('both windows draw the same card', () => {
  for (const [file, getNotes] of [['src/overlay/ipc-handlers.js', 'window.electronAPI.getNotes()'], ['src/strip/conv-renderer.js', 'window.stripAPI.getNotes()']]) {
    it(file, () => {
      const js = read(file);
      expect(js).toContain("import { noteCardSummary, addedPreviewHtml, fillNoteTitle, withPreview } from '../shared/note-card.js';");
      expect(js).toContain('const s = noteCardSummary(action, data);');
      expect(js).toContain('withPreview(card, addedPreviewHtml(s.added));');
      expect(js).toContain(`fillNoteTitle(card, id, () => ${getNotes})`);
      expect(js).toContain("noteCardSummary('UPDATE', note).sub");      // the live diff card too
      expect(js).not.toContain("`<span class=\"qmac-csub\">Note updated</span>");
    });
  }
});
