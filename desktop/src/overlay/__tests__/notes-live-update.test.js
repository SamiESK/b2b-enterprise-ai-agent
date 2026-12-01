import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { notesMdToHtml } from '../../shared/notes-md.js';

/**
 * 2026-11-05: "when updating notes in the main app or even in the strip, it
 * doesn't update the notes live in real time. I have to go back and go back to
 * the thing and see it change. … the same design we have for meeting notes in
 * live mode, where it writes out the words."
 *
 * The REAL editor modules against the REAL window markup (the harness of
 * notes-editor-lifecycle.test.js). Each case is the user's step: a note open,
 * the caret still in it (document.activeElement stays on the field when the
 * window loses focus to the strip or another app), and the AI changes that
 * note (notes-updated with source 'ai', ipc/notes.js broadcastNoteAction).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');

vi.mock('../../strip/fade.js', () => ({
  adjustHeight: () => {},
  _closeAllPanels: () => { document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open')); },
  _syncMinimizeBtn: () => {},
  clearFadeTimer: () => {},
}));
vi.mock('../../strip/conv-renderer.js', () => ({ _renderMarkdown: (s) => String(s).split('\n\n').map((p) => `<p>${p}</p>`).join('') }));
vi.mock('../../strip/dialog.js', () => ({ qmConfirm: async () => true }));
vi.mock('../utils.js', () => ({
  $: (id) => document.getElementById(id),
  showOk: () => {},
  showErr: () => {},
}));

const ok = (note) => ({ ok: true, note });
const stripHtml = readFileSync(path.join(D, 'mini-strip.html'), 'utf8');
const stripBody = stripHtml.slice(stripHtml.indexOf('<body'), stripHtml.lastIndexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
const overlayHtml = readFileSync(path.join(D, 'overlay.html'), 'utf8');
const notesView = overlayHtml.slice(overlayHtml.indexOf('<div class="view" id="notesView">'), overlayHtml.indexOf('<!-- Import moved into Settings'));

let strip, stripAPI, electronAPI;
const listeners = { strip: {}, overlay: {} };

beforeAll(async () => {
  document.documentElement.innerHTML = '<head></head>' + stripBody + '</body>';
  document.body.insertAdjacentHTML('beforeend', notesView);
  document.getElementById('notesView').classList.add('active');   // the Notes page is the one on screen
  stripAPI = {
    createNote: vi.fn(), updateNote: vi.fn(), getNotes: vi.fn(async () => []), deleteNote: vi.fn(async () => ({})),
    setDictationTarget: vi.fn(), onDictationState: vi.fn(), onInsertDictation: vi.fn(), dictationInserted: vi.fn(),
    onNotesUpdated: vi.fn((cb) => { listeners.strip.notesUpdated = cb; }),
    onNotesFlush: vi.fn(), notesFlushed: vi.fn(),
  };
  electronAPI = {
    getNotes: vi.fn(async () => []), createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(),
    processCommand: vi.fn(), onDictationState: vi.fn(), onDictationLevel: vi.fn(),
    onNotesUpdated: vi.fn((cb) => { listeners.overlay.notesUpdated = cb; }),
    onNotesFlush: vi.fn(), notesFlushed: vi.fn(),
  };
  window.stripAPI = stripAPI;
  window.electronAPI = electronAPI;
  vi.useFakeTimers();
  strip = await import('../../strip/notes-panel.js');
  await import('../notes.js');
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const $ = (id) => document.getElementById(id);
const caretIn = (el) => !!el.querySelector('.qm-write-caret');
/** The caret where a user leaves it: at the end of the text, in the field. */
function caretAtEnd(el) {
  el.focus();
  const r = document.createRange();
  r.selectNodeContents(el);
  r.collapse(false);
  const sel = document.getSelection();
  sel.removeAllRanges(); sel.addRange(r);
  expect(document.activeElement).toBe(el);
}
const aiUpdate = (base, added, at) => ({
  type: 'update', source: 'ai',
  note: { ...base, body: `${base.body}\n\n${added}`, prev_body: base.body, mode: 'append', updated_at: at },
});

/* ── MAIN WINDOW ───────────────────────────────────────────────────────── */
describe('main window: the open note changes as the AI writes, caret in it or not', () => {
  it('an AI change shows while the caret is still in the note, written out behind the caret', async () => {
    const note = { id: 'K', title: 'Groceries', body: 'Milk', updated_at: 't0' };
    electronAPI.getNotes.mockResolvedValueOnce([note]);
    await window._qm_openNoteById('K');
    caretAtEnd($('ntBodyEditor'));

    listeners.overlay.notesUpdated(aiUpdate(note, 'Eggs and coffee beans', 't1'));
    // Live: it is typing, not parked until the caret leaves.
    expect(caretIn($('ntBodyEditor'))).toBe(true);
    await tick(16 * 2);
    const partial = $('ntBodyEditor').textContent;
    expect(partial.startsWith('MilkE')).toBe(true);
    expect(partial).not.toContain('Eggs and coffee beans');
    await tick(3000);
    expect(caretIn($('ntBodyEditor'))).toBe(false);
    expect($('ntBodyEditor').innerHTML).toBe(notesMdToHtml('Milk\n\nEggs and coffee beans'));
    // The user's caret is back, at the new end.
    const r = document.getSelection().getRangeAt(0);
    expect(r.startContainer.nodeValue).toBe('Eggs and coffee beans');
  });

  it('the next keystroke saves on top of the AI’s text, never the old text over it', async () => {
    electronAPI.updateNote.mockReset();
    electronAPI.updateNote.mockResolvedValue(ok({ id: 'K', updated_at: 't2' }));
    const ed = $('ntBodyEditor');
    ed.insertAdjacentHTML('beforeend', '<p>Bread</p>');
    ed.dispatchEvent(new Event('input', { bubbles: true }));
    await tick(700);
    expect(electronAPI.updateNote).toHaveBeenCalledTimes(1);
    const [id, title, body, base] = electronAPI.updateNote.mock.calls[0];
    expect([id, title, base]).toEqual(['K', 'Groceries', 't1']);   // on the AI's version
    expect(body).toMatch(/^Milk\s+Eggs and coffee beans\s+Bread$/);
  });

  it('a key pressed while it types finishes the writing first', async () => {
    const note = { id: 'L', title: 'L', body: 'one', updated_at: 't0' };
    electronAPI.getNotes.mockResolvedValueOnce([note]);
    await window._qm_openNoteById('L');
    caretAtEnd($('ntBodyEditor'));
    listeners.overlay.notesUpdated(aiUpdate(note, 'a long line the AI is still writing', 't1'));
    expect(caretIn($('ntBodyEditor'))).toBe(true);
    $('ntBodyEditor').dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }));
    expect(caretIn($('ntBodyEditor'))).toBe(false);
    expect($('ntBodyEditor').textContent).toBe('onea long line the AI is still writing');
  });

  it('a save from the strip’s editor (not the AI) is drawn at once, without typing', async () => {
    const note = { id: 'M', title: 'M', body: 'first', updated_at: 't0' };
    electronAPI.getNotes.mockResolvedValueOnce([note]);
    await window._qm_openNoteById('M');
    caretAtEnd($('ntBodyEditor'));
    listeners.overlay.notesUpdated({ type: 'update', note: { ...note, body: 'first\n\nsecond', updated_at: 't1' } });
    expect(caretIn($('ntBodyEditor'))).toBe(false);
    expect($('ntBodyEditor').innerHTML).toBe(notesMdToHtml('first\n\nsecond'));
  });

  it('unsaved typing still wins: the change waits, and nothing of the user’s is lost', async () => {
    electronAPI.updateNote.mockReset();
    electronAPI.updateNote.mockResolvedValue(ok({ id: 'N', updated_at: 't2' }));
    const note = { id: 'N', title: 'N', body: 'mine', updated_at: 't0' };
    electronAPI.getNotes.mockResolvedValueOnce([note]);
    await window._qm_openNoteById('N');
    caretAtEnd($('ntBodyEditor'));
    $('ntBodyEditor').innerHTML = '<p>mine, still typing</p>';
    $('ntBodyEditor').dispatchEvent(new Event('input', { bubbles: true }));
    listeners.overlay.notesUpdated(aiUpdate(note, 'theirs', 't1'));
    expect($('ntBodyEditor').textContent).toBe('mine, still typing');
    await tick(700);
    expect(electronAPI.updateNote).toHaveBeenCalledWith('N', 'N', 'mine, still typing', 't0');
  });
});

/* ── STRIP ─────────────────────────────────────────────────────────────── */
describe('strip: the note changes where the user is looking', () => {
  it('an AI change shows while the caret is in the strip’s editor, written out', async () => {
    const note = { id: 'F', title: 'Trip', body: 'Book flights', updated_at: 't0' };
    strip.openNoteEditor(note);
    await tick(400);
    caretAtEnd($('noteBodyEditor'));
    listeners.strip.notesUpdated(aiUpdate(note, 'Pack the charger', 't1'));
    expect(caretIn($('noteBodyEditor'))).toBe(true);
    await tick(3000);
    expect($('noteBodyEditor').innerHTML).toBe(notesMdToHtml('Book flights\n\nPack the charger'));
  });

  it('…and the next save carries the AI’s text (the old code took its version and kept drawing the old)', async () => {
    stripAPI.updateNote.mockReset();
    stripAPI.updateNote.mockResolvedValue(ok({ id: 'F', updated_at: 't2' }));
    const ed = $('noteBodyEditor');
    ed.insertAdjacentHTML('beforeend', '<p>Passport</p>');
    ed.dispatchEvent(new Event('input', { bubbles: true }));
    await tick(700);
    expect(stripAPI.updateNote).toHaveBeenCalledTimes(1);
    const [id, title, body, base] = stripAPI.updateNote.mock.calls[0];
    expect([id, title, base]).toEqual(['F', 'Trip', 't1']);
    expect(body).toMatch(/^Book flights\s+Pack the charger\s+Passport$/);
  });

  it('a spoken command closes the note to answer; when the AI changes that note it opens again, writing', async () => {
    const note = { id: 'G', title: 'Ideas', body: 'One', updated_at: 't0' };
    strip.openNoteEditor(note);
    await tick(400);
    // The command starts (ipc-handlers.js onUserMessage / onStreamIntent).
    strip.noteOnScreenAtCommand();
    document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open'));
    expect($('notesEditorPanel').classList.contains('open')).toBe(false);

    listeners.strip.notesUpdated(aiUpdate(note, 'Two', 't1'));
    expect($('notesEditorPanel').classList.contains('open')).toBe(true);
    expect(caretIn($('noteBodyEditor'))).toBe(true);
    await tick(3000);
    expect($('noteBodyEditor').innerHTML).toBe(notesMdToHtml('One\n\nTwo'));
  });

  it('the viewer comes back too, the change written out in place', async () => {
    const note = { id: 'H', title: 'Read me', body: 'Alpha', updated_at: 't0' };
    strip.openNoteViewer(note, { fromChat: true });
    strip.noteOnScreenAtCommand();
    document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open'));

    listeners.strip.notesUpdated(aiUpdate(note, 'Beta', 't1'));
    expect($('noteViewerPanel').classList.contains('open')).toBe(true);
    const content = document.querySelector('#noteViewerBody .note-viewer-content');
    expect(caretIn(content)).toBe(true);
    await tick(3000);
    expect(content.innerHTML).toBe('<p>Alpha</p><p>Beta</p>');
  });

  it('a note that was not in front when the command began does not open', async () => {
    const note = { id: 'J', title: 'Elsewhere', body: 'x', updated_at: 't0' };
    strip.openNoteViewer(note, { fromChat: true });
    document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open'));   // Back, not a command
    strip.noteOnScreenAtCommand();   // a later command, from the conversation
    listeners.strip.notesUpdated(aiUpdate(note, 'y', 't1'));
    expect($('noteViewerPanel').classList.contains('open')).toBe(false);
  });

  it('a later command never brings back a note an earlier one closed', async () => {
    const note = { id: 'Q', title: 'Q', body: 'q', updated_at: 't0' };
    strip.openNoteEditor(note);
    await tick(400);
    strip.noteOnScreenAtCommand();                        // command A: its message…
    document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open'));
    strip.noteOnScreenAtCommand({ streamStart: true });   // …and its answer, which leaves the note alone
    strip.noteOnScreenAtCommand({ streamStart: true });   // command B, asked from the conversation
    listeners.strip.notesUpdated(aiUpdate(note, 'from B', 't1'));
    expect($('notesEditorPanel').classList.contains('open')).toBe(false);
    // Still drawn into the editor that holds it, ready for the next open.
    expect($('noteBodyEditor').textContent).toContain('from B');
  });

  it('never over a panel the user opened since', async () => {
    const note = { id: 'P', title: 'P', body: 'p', updated_at: 't0' };
    strip.openNoteViewer(note, { fromChat: true });
    strip.noteOnScreenAtCommand();
    document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open'));
    $('historyPanel')?.classList.add('open');   // they went to History
    listeners.strip.notesUpdated(aiUpdate(note, 'q', 't1'));
    expect($('noteViewerPanel').classList.contains('open')).toBe(false);
    $('historyPanel')?.classList.remove('open');
  });
});

/* ── WIRING ────────────────────────────────────────────────────────────── */
describe('wiring', () => {
  const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
  it('main marks every AI note action as the AI’s, so editors write it out', () => {
    expect(read('ipc/notes.js')).toMatch(/broadcastNotesUpdated\(type === 'delete' \? \{ type, id: event\.note\.id, source: 'ai' \} : \{ type, note: event\.note, source: 'ai' \}\)/);
  });
  it('the strip records the note in front before anything a command does closes the panels', () => {
    const src = read('src/strip/ipc-handlers.js');
    // the user's message, and the answer's start (which counts the command)
    expect(src).toMatch(/try \{ noteOnScreenAtCommand\(\); \} catch \{[^}]*\}\s*(?:\/\/[^\n]*\n\s*)*_closeAllPanels\(\);/);
    expect(src).toMatch(/try \{ noteOnScreenAtCommand\(\{ streamStart: true \}\); \} catch \{[^}]*\}\s*_closeAllPanels\(\);/);
    // a new chat main starts for a spoken command closes them before either
    expect(src).toMatch(/onNewChat\?\.\(\(\) => \{[\s\S]{0,240}?noteOnScreenAtCommand\(\);[\s\S]{0,120}?startNewChat\(\{ fromMain: true \}\)/);
  });
  it('dictation into a QuickMind field finishes a change still typing first', () => {
    expect(read('lib/ownFieldDictation.js')).toMatch(/dispatchEvent\(new Event\('qm:before-insert', \{ bubbles: true \}\)\)[\s\S]*?execCommand\('insertText'/);
  });
  it('both windows load the caret, and the meeting page keeps its own look through it', () => {
    expect(read('overlay.css')).toContain("@import url('css/write-out.css');");
    expect(read('mini-strip.css')).toContain("@import url('css/write-out.css');");
    const css = read('css', 'write-out.css');
    expect(css).toMatch(/\.lm-caret,\s*\.qm-write-caret \{/);
    expect(css).toContain('[data-qm-write-pending] { display: none !important; }');
    expect(read('css', 'overlay', '18-meetings.css')).not.toMatch(/\.lm-caret \{/);
  });
});
