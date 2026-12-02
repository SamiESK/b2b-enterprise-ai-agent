import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');

vi.mock('../../strip/fade.js', () => ({
  adjustHeight: () => {},
  _closeAllPanels: () => { document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open')); },
  _syncMinimizeBtn: () => {},
  clearFadeTimer: () => {},
}));
vi.mock('../../strip/conv-renderer.js', () => ({ _renderMarkdown: (s) => `<p>${s}</p>` }));
vi.mock('../../strip/dialog.js', () => ({ qmConfirm: async () => true }));
vi.mock('../utils.js', () => ({
  $: (id) => document.getElementById(id),
  showOk: () => {},
  showErr: () => {},
}));

function deferred() { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; }
const ok = (note) => ({ ok: true, note });

const stripHtml = readFileSync(path.join(D, 'mini-strip.html'), 'utf8');
const stripBody = stripHtml.slice(stripHtml.indexOf('<body'), stripHtml.lastIndexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
const overlayHtml = readFileSync(path.join(D, 'overlay.html'), 'utf8');
const notesView = cutBetween(overlayHtml, '<div class="view" id="notesView">', '<div style="display:none"><div id="importedConvList">');

let strip, stripAPI, electronAPI;
const listeners = { strip: {}, overlay: {} };

beforeAll(async () => {
  document.documentElement.innerHTML = '<head></head>' + stripBody + '</body>';
  document.body.insertAdjacentHTML('beforeend', notesView);
  stripAPI = {
    createNote: vi.fn(), updateNote: vi.fn(), getNotes: vi.fn(async () => []), deleteNote: vi.fn(async () => ({})),
    setDictationTarget: vi.fn(), onDictationState: vi.fn(), onInsertDictation: vi.fn(), dictationInserted: vi.fn(),
    onNotesUpdated: vi.fn((cb) => { listeners.strip.notesUpdated = cb; }),
    onNotesFlush: vi.fn((cb) => { listeners.strip.flush = cb; }),
    notesFlushed: vi.fn(),
  };
  electronAPI = {
    getNotes: vi.fn(async () => []), createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(),
    processCommand: vi.fn(), onDictationState: vi.fn(), onDictationLevel: vi.fn(),
    onNotesUpdated: vi.fn((cb) => { listeners.overlay.notesUpdated = cb; }),
    onNotesFlush: vi.fn((cb) => { listeners.overlay.flush = cb; }),
    notesFlushed: vi.fn(),
  };
  window.stripAPI = stripAPI;
  window.electronAPI = electronAPI;
  vi.useFakeTimers();
  strip = await import('../../strip/notes-panel.js');
  await import('../notes.js');
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const sTitle = () => document.getElementById('noteTitleInput');
const sBody  = () => document.getElementById('noteBodyEditor');
const sSaved = () => document.getElementById('noteSavedChip');
const sUnsaved = () => document.getElementById('noteUnsavedChip');
const sType = (el, text) => { if (el === sTitle()) el.value = text; else el.innerHTML = `<p>${text}</p>`; el.dispatchEvent(new Event('input', { bubbles: true })); };

describe('strip editor', () => {
  it('a create still in flight when the user hits Back and New does not capture the new note', async () => {
    stripAPI.createNote.mockReset(); stripAPI.updateNote.mockReset();
    const d = deferred();
    stripAPI.createNote.mockReturnValueOnce(d.p).mockResolvedValue(ok({ id: 'B', updated_at: 't' }));
    stripAPI.updateNote.mockResolvedValue(ok({ id: 'A', updated_at: 't' }));

    strip.openNoteEditor(null);
    sType(sTitle(), 'Meeting with Bob');
    await tick(700);
    expect(stripAPI.createNote).toHaveBeenCalledTimes(1);

    document.getElementById('noteEditorBack').click();
    document.getElementById('notesBtn').click();
    expect(sTitle().value).toBe('');
    d.resolve(ok({ id: 'A', title: 'Meeting with Bob', body: '', updated_at: 't1' }));
    await tick(800);

    sType(sTitle(), 'Groceries');
    await tick(700);
    expect(stripAPI.updateNote).not.toHaveBeenCalledWith('A', expect.anything(), expect.anything(), expect.anything());
    expect(stripAPI.createNote).toHaveBeenCalledTimes(2);
    expect(stripAPI.createNote.mock.calls[1][0]).toBe('Groceries');
  });

  it('switching notes inside the debounce window SENDS the pending save', async () => {
    stripAPI.createNote.mockReset(); stripAPI.updateNote.mockReset();
    stripAPI.updateNote.mockResolvedValue(ok({ id: 'B', updated_at: 't' }));
    strip.openNoteEditor({ id: 'B', title: 'B', body: 'old', updated_at: 't0' });
    await tick(400);
    sType(sBody(), 'old plus new words');
    await tick(300);
    strip.openNoteEditor({ id: 'C', title: 'C', body: 'c', updated_at: 't0' });
    await tick(0);
    expect(stripAPI.updateNote).toHaveBeenCalledWith('B', 'B', 'old plus new words', 't0');
  });

  it('a failed save shows "Not saved", never "Auto Saved"', async () => {
    stripAPI.createNote.mockReset(); stripAPI.updateNote.mockReset();
    stripAPI.updateNote.mockResolvedValue(null);
    strip.openNoteEditor({ id: 'D', title: 'D', body: 'x', updated_at: 't0' });
    await tick(400);
    sType(sBody(), 'x y');
    await tick(700);
    expect(sSaved().classList.contains('show')).toBe(false);
    expect(sUnsaved().classList.contains('show')).toBe(true);
    stripAPI.updateNote.mockResolvedValue(ok({ id: 'D', updated_at: 't1' }));
    await tick(5000);
    expect(sUnsaved().classList.contains('show')).toBe(false);
    expect(sSaved().classList.contains('show')).toBe(true);
  });

  it('renders with the editor pair, not the chat renderer: "# T" opens as an <h1>', () => {
    strip.openNoteEditor({ id: 'E', title: 'E', body: '# T\n\n`code`', updated_at: 't0' });
    expect(sBody().innerHTML).toBe('<h1>T</h1><p><code>code</code></p>');
  });

  it('takes a version saved elsewhere when idle, keeps its own text when typing', async () => {
    stripAPI.updateNote.mockReset();
    stripAPI.updateNote.mockResolvedValue(ok({ id: 'F', updated_at: 't2' }));
    strip.openNoteEditor({ id: 'F', title: 'F', body: 'one', updated_at: 't0' });
    await tick(400);
    sBody().blur();
    listeners.strip.notesUpdated({ type: 'update', note: { id: 'F', title: 'F', body: 'one two', updated_at: 't1' } });
    expect(sBody().textContent).toBe('one two');
    sType(sBody(), 'one two mine');
    listeners.strip.notesUpdated({ type: 'update', note: { id: 'F', title: 'F', body: 'theirs', updated_at: 't3' } });
    expect(sBody().textContent).toBe('one two mine');
    await tick(700);
    expect(stripAPI.updateNote).toHaveBeenCalledWith('F', 'F', 'one two mine', 't1');
  });

  it('answers notes:flush with the token after saving', async () => {
    stripAPI.updateNote.mockReset();
    stripAPI.updateNote.mockResolvedValue(ok({ id: 'G', updated_at: 't1' }));
    strip.openNoteEditor({ id: 'G', title: 'G', body: 'g', updated_at: 't0' });
    await tick(400);
    sType(sBody(), 'g2');
    const p = listeners.strip.flush({ token: 'f9' });
    await tick(0);
    await tick(1300);
    await p;
    expect(stripAPI.updateNote).toHaveBeenCalledWith('G', 'G', 'g2', 't0');
    expect(stripAPI.notesFlushed).toHaveBeenCalledWith('f9');
  });
});

const $ = (id) => document.getElementById(id);
const oType = (el, text) => { if (el === $('ntTitleInput')) el.value = text; else el.innerHTML = `<p>${text}</p>`; el.dispatchEvent(new Event('input', { bubbles: true })); };

describe('overlay editor', () => {
  it('closing (create in flight) then New note yields two notes', async () => {
    electronAPI.createNote.mockReset(); electronAPI.updateNote.mockReset();
    electronAPI.processCommand.mockResolvedValue({ reply: '' });
    const d = deferred();
    electronAPI.createNote.mockReturnValueOnce(d.p).mockResolvedValue(ok({ id: 'B', updated_at: 't' }));
    electronAPI.updateNote.mockResolvedValue(ok({ id: 'A', updated_at: 't' }));

    $('ntNewBtn').click();
    oType($('ntTitleInput'), 'Meeting with Bob');
    $('ntCloseBtn').click();
    await tick(0);
    expect(electronAPI.createNote).toHaveBeenCalledTimes(1);
    $('ntNewBtn').click();
    expect($('ntTitleInput').value).toBe('');
    d.resolve(ok({ id: 'A', title: 'Meeting with Bob', body: '', updated_at: 't1' }));
    await tick(0);

    oType($('ntTitleInput'), 'Groceries');
    $('ntTitleInput').dispatchEvent(new Event('blur'));
    await tick(0);
    expect(electronAPI.updateNote).not.toHaveBeenCalledWith('A', expect.anything(), expect.anything(), expect.anything());
    expect(electronAPI.createNote).toHaveBeenCalledTimes(2);
    expect(electronAPI.createNote.mock.calls[1][0]).toBe('Groceries');
  });

  it('saves while typing, without waiting for a blur', async () => {
    electronAPI.updateNote.mockReset();
    electronAPI.updateNote.mockResolvedValue(ok({ id: 'H', updated_at: 't1' }));
    electronAPI.getNotes.mockResolvedValueOnce([{ id: 'H', title: 'H', body: 'h', updated_at: 't0' }]);
    await window._qm_openNoteById('H');
    oType($('ntBodyEditor'), 'h typed');
    await tick(700);
    expect(electronAPI.updateNote).toHaveBeenCalledWith('H', 'H', 'h typed', 't0');
    expect($('ntSaveStatus').hidden).toBe(false);
    expect($('ntSaveStatus').textContent).toBe('Saved');
  });

  it('auto-title lands on the note it was asked about, by id, not in whatever is open', async () => {
    electronAPI.createNote.mockReset(); electronAPI.updateNote.mockReset(); electronAPI.processCommand.mockReset();
    electronAPI.updateNote.mockResolvedValue(ok({ id: 'X', title: '', body: 'body of X', updated_at: 't1' }));
    electronAPI.createNote.mockResolvedValue(ok({ id: 'Y', title: 'Y', body: '', updated_at: 't1' }));
    const llm = deferred();
    electronAPI.processCommand.mockReturnValueOnce(llm.p);

    electronAPI.getNotes.mockResolvedValueOnce([{ id: 'X', title: '', body: 'body of X', updated_at: 't0' }]);
    await window._qm_openNoteById('X');
    $('ntCloseBtn').click();
    await tick(0);
    expect(electronAPI.processCommand).toHaveBeenCalledTimes(1);
    $('ntNewBtn').click();
    oType($('ntBodyEditor'), 'shopping list');
    llm.resolve({ reply: 'Body Of X Summary' });
    await tick(0);
    expect($('ntTitleInput').value).toBe('');
    expect(electronAPI.updateNote).toHaveBeenCalledWith('X', 'Body Of X Summary', 'body of X', expect.anything());
  });

  it('a wipe empties the list and the editor and stops any save aimed at a wiped id', async () => {
    electronAPI.updateNote.mockReset();
    electronAPI.getNotes.mockResolvedValueOnce([{ id: 'W', title: 'W', body: 'w', updated_at: 't0' }]);
    await window._qm_openNoteById('W');
    oType($('ntBodyEditor'), 'w typed');
    listeners.overlay.notesUpdated({ type: 'wipe' });
    await tick(1000);
    expect(electronAPI.updateNote).not.toHaveBeenCalled();
    expect($('ntBodyEditor').innerHTML).toBe('');
    expect($('ntShell').dataset.mode).toBe('list');
    expect($('ntListScroll').textContent).toContain('No notes yet');
  });
});
