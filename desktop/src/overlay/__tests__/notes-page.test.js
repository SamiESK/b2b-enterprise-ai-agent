import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * 2026-11-05: "the first page should be a list of the notes they have, then a +
 * to start new note … that field input field section at the bottom makes no
 * sense. we can add a SEARCH BAR … top right", then, of the mockups, "i like
 * the C side by side, like if we first click on notes, its just the list, and
 * if they click on the note it becomes a side by side? and what if they want
 * to expand? and can we add transforms? like custom ones?" and "yes share them
 * with quickdot, build it".
 *
 * The REAL page module (src/overlay/notes.js) against the REAL window markup,
 * driven as the user would: clicks, a selection, the Transforms window's rows
 * arriving through onTransformsAction, the New transform dialog.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');

const h = vi.hoisted(() => ({ toasts: [], confirm: vi.fn(async () => true) }));
vi.mock('../utils.js', () => ({
  $: (id) => document.getElementById(id),
  showOk: (...a) => h.toasts.push(['ok', ...a]),
  showErr: (...a) => h.toasts.push(['err', ...a]),
  toastName: (s) => String(s || ''),
}));
vi.mock('../dialog.js', () => ({ qmConfirm: h.confirm }));

const overlayHtml = readFileSync(path.join(D, 'overlay.html'), 'utf8');
const notesView = overlayHtml.slice(overlayHtml.indexOf('<div class="view" id="notesView">'), overlayHtml.indexOf('<!-- Import moved into Settings'));
const css = readFileSync(path.join(D, 'css', 'overlay', '23-notes.css'), 'utf8');

// Thursday 5 November 2026, 3 pm, local time.
const NOW = new Date(2026, 10, 5, 15, 0, 0);
const at = (daysBack, hh, mm) => { const d = new Date(NOW); d.setDate(d.getDate() - daysBack); d.setHours(hh, mm, 0, 0); return d.toISOString(); };
const NOTES = [
  { id: 'A', title: 'Q4 planning — open questions', body: '## Hiring\n\n- Two engineers', updated_at: at(0, 14, 14) },
  { id: 'B', title: 'Call notes — vendor onboarding', body: 'They need SSO before rollout.', updated_at: at(0, 11, 2) },
  { id: 'C', title: 'Launch email ideas', body: 'Lead with the time saved.', updated_at: at(1, 18, 5) },
  { id: 'G', title: 'Groceries', body: 'Eggs, oat milk, lemons.', updated_at: at(3, 9, 41) },
  { id: 'E', title: 'Apartment search', body: 'Two bedrooms near the park.', updated_at: at(10, 8, 0) },
  { id: 'F', title: 'Old idea', body: 'From September.', updated_at: at(40, 8, 0) },
];
const PROMPTS = [
  { id: 'polish', name: 'Polish', prompt: 'qd polish', isBuiltin: true, kind: 'replace' },
  { id: 'explain', name: 'Explain', prompt: 'qd explain', isBuiltin: true, kind: 'read' },
  { id: 'p-1', name: 'Translate to Spanish', description: '', prompt: 'Translate this into Spanish.', isBuiltin: false, kind: 'replace', shortcut: 'Alt+4', position: 3 },
  { id: 'p-2', name: 'What it means', prompt: 'Explain it to me.', isBuiltin: false, kind: 'read' },
  { id: 'p-3', name: '<img src=x onerror="alert(1)">', prompt: 'Shout it.', isBuiltin: false, kind: 'replace' },
];

let api;
const listeners = {};
const $ = (id) => document.getElementById(id);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const mode = () => $('ntShell').dataset.mode;
const rowFor = (title) => [...document.querySelectorAll('.nt-note-row')].find((r) => r.querySelector('.nt-note-title')?.textContent === title);
const ok = (note) => ({ ok: true, note });
function deferred() { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; }
function lastMenu() {
  const calls = api.transformsMenuOpen.mock.calls;
  const div = document.createElement('div');
  div.innerHTML = calls[calls.length - 1][0].html;
  return div;
}
function select(node) {
  const r = document.createRange();
  r.selectNodeContents(node);
  const sel = window.getSelection();
  sel.removeAllRanges(); sel.addRange(r);
}
function pressTransforms() {
  const b = $('ntTransformsBtn');
  b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  b.click();
}
async function openNote(id) {
  await window._qm_openNoteById(id);
  await tick(0);
}

beforeAll(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  document.body.innerHTML = notesView;
  $('notesView').classList.add('active');
  api = {
    getNotes: vi.fn(async () => NOTES.map((n) => ({ ...n }))),
    createNote: vi.fn(async (title, body) => ok({ id: 'N' + Date.now(), title, body, updated_at: new Date().toISOString() })),
    updateNote: vi.fn(async (id, title, body) => ok({ id, title, body, updated_at: new Date().toISOString() })),
    deleteNote: vi.fn(async () => ({})),
    processCommand: vi.fn(async () => ({ result: '' })),
    notesTransform: vi.fn(),
    getQuickDotPrompts: vi.fn(async () => PROMPTS),
    saveQuickDotPromptChecked: vi.fn(),
    deleteQuickDotPrompt: vi.fn(),
    transformsMenuOpen: vi.fn(),
    transformsMenuClose: vi.fn(),
    onTransformsAction: vi.fn((cb) => { listeners.action = cb; }),
    onTransformsClosed: vi.fn((cb) => { listeners.closed = cb; }),
    onDictationState: vi.fn(), onDictationLevel: vi.fn(),
    onNotesUpdated: vi.fn((cb) => { listeners.updated = cb; }),
    onNotesFlush: vi.fn(), notesFlushed: vi.fn(),
  };
  window.electronAPI = api;
  window._qm_switchView = vi.fn();
  await import('../notes.js');
});

beforeEach(async () => {
  h.toasts.length = 0;
  for (const k of ['notesTransform', 'processCommand', 'saveQuickDotPromptChecked', 'deleteQuickDotPrompt', 'transformsMenuOpen', 'updateNote']) api[k].mockClear();
  api.getQuickDotPrompts.mockImplementation(async () => PROMPTS);
  try { localStorage.removeItem('qm_notes_expanded'); } catch { /* none */ }
  $('ntSearch').value = '';
  await window._qm_enterNotes();
  await tick(1500);   // the close's save and anything typed before it
});

/* ── THE PAGE ─────────────────────────────────────────────────────────── */
describe('Notes opens on the list', () => {
  it('a header with search and New note, the notes by day, and no box at the bottom', () => {
    expect(notesView).not.toContain('ntComposeInput');
    expect(notesView).not.toContain('qm-jot');
    expect(notesView).not.toContain('ntTabEditor');
    expect($('ntSearch').closest('.nt-head')).not.toBeNull();
    expect($('ntNewBtn').closest('.nt-head')).not.toBeNull();
    expect(mode()).toBe('list');
    expect($('ntCount').textContent).toBe('6 notes · newest first');
    const groups = [...document.querySelectorAll('.nt-date-label')].map((g) => g.textContent);
    expect(groups).toEqual(['Today', 'Yesterday', 'Monday', 'Last week', 'September']);
    expect([...document.querySelectorAll('.nt-note-title')].map((t) => t.textContent)).toEqual(NOTES.map((n) => n.title));
  });

  it('search filters as you type, says how many, and Esc clears it', () => {
    const s = $('ntSearch');
    s.value = 'sso';
    s.dispatchEvent(new Event('input'));
    expect([...document.querySelectorAll('.nt-note-title')].map((t) => t.textContent)).toEqual(['Call notes — vendor onboarding']);
    expect($('ntCount').textContent).toBe('1 match');
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(s.value).toBe('');
    expect(document.querySelectorAll('.nt-note-row').length).toBe(6);
  });

  it('with no notes, it says how to start, and its button starts one', async () => {
    api.getNotes.mockResolvedValueOnce([]);
    await window._qm_loadNotes();
    expect($('ntListScroll').textContent).toContain('No notes yet');
    document.querySelector('.nt-empty-new').click();
    expect(mode()).toBe('split');
    expect($('ntTitleInput').value).toBe('');
    $('ntCloseBtn').click();
    await window._qm_loadNotes();
  });
});

describe('a note opens beside the list, expands, and closes', () => {
  it('clicking a note opens it beside the list, its row marked, with when it was edited', async () => {
    rowFor('Launch email ideas').querySelector('.nt-note-body').click();
    await tick(0);
    expect(mode()).toBe('split');
    expect(document.querySelector('.nt-note-row.is-open .nt-note-title').textContent).toBe('Launch email ideas');
    expect($('ntTitleInput').value).toBe('Launch email ideas');
    expect($('ntMeta').textContent).toMatch(/^Edited yesterday at 6:05\s?PM$/);
    // A row is a keyboard target too.
    rowFor('Groceries').querySelector('.nt-note-body').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect($('ntTitleInput').value).toBe('Groceries');
  });

  it('New note: a blank note beside the list, the caret in its title', async () => {
    $('ntNewBtn').click();
    await tick(0);
    expect(mode()).toBe('split');
    expect($('ntTitleInput').value).toBe('');
    expect($('ntBodyEditor').innerHTML).toBe('');
    expect($('ntMeta').textContent).toBe('');
    expect(document.activeElement).toBe($('ntTitleInput'));
    expect(document.querySelector('.nt-note-row.is-open')).toBeNull();
  });

  it('expand: the note on its own, remembered for the next note; the list comes back beside it', async () => {
    await openNote('A');
    $('ntExpandBtn').click();
    expect(mode()).toBe('expanded');
    expect(localStorage.getItem('qm_notes_expanded')).toBe('1');
    expect($('ntExpandBtn').title).toBe('Show the list');
    $('ntBackBtn').click();                       // ‹ All notes
    await tick(0);
    expect(mode()).toBe('list');
    await openNote('B');
    expect(mode()).toBe('expanded');              // as they last had it
    $('ntExpandBtn').click();
    expect(mode()).toBe('split');
    expect(localStorage.getItem('qm_notes_expanded')).toBe('0');
  });

  it('× goes back to the list, saving what was typed first', async () => {
    await openNote('B');
    $('ntBodyEditor').innerHTML = '<p>They need SSO before rollout. Ask about SCIM.</p>';
    $('ntBodyEditor').dispatchEvent(new Event('input', { bubbles: true }));
    $('ntCloseBtn').click();
    await tick(0);
    expect(mode()).toBe('list');
    expect(api.updateNote).toHaveBeenCalledWith('B', 'Call notes — vendor onboarding', 'They need SSO before rollout. Ask about SCIM.', expect.anything());
  });

  it('opening Notes from the sidebar is the list; an AI note action does not close the note', async () => {
    await openNote('A');
    await window._qm_loadNotes();                 // what an AI note action calls
    expect(mode()).toBe('split');
    await window._qm_enterNotes();                // what the sidebar calls (views.js)
    expect(mode()).toBe('list');
    const V = readFileSync(path.join(D, 'src', 'overlay', 'views.js'), 'utf8');
    expect(V).toContain("if (typeof window._qm_enterNotes === 'function') window._qm_enterNotes();");
  });

  it('a page too narrow for both shows the note alone, with All notes to go back', () => {
    expect(css).toMatch(/container-type: inline-size;/);
    const narrow = css.slice(css.indexOf('@container notes (max-width: 700px)'));
    expect(narrow).toMatch(/\.nt-shell\[data-mode="split"\] \.nt-browse \{ display: none; \}/);
    expect(narrow).toMatch(/\.nt-shell\[data-mode="split"\] \.nt-back-btn,/);
  });
});

/* ── TRANSFORMS ───────────────────────────────────────────────────────── */
describe('Transforms: the menu', () => {
  it('the built-ins, then the user\'s own that change text, escaped, then New transform', async () => {
    await openNote('A');
    pressTransforms();
    await tick(0);
    const m = lastMenu();
    expect([...m.querySelectorAll('[data-transform]')].map((b) => b.dataset.transform)).toEqual(['polish', 'professional', 'concise']);
    // Theirs: a QuickDot prompt that changes text. Not QuickDot's built-ins,
    // not a read action (it answers about the text; nothing goes back).
    expect([...m.querySelectorAll('[data-mine]')].map((b) => b.dataset.mine)).toEqual(['p-1', 'p-3']);
    expect([...m.querySelectorAll('[data-edit]')].map((b) => b.dataset.edit)).toEqual(['p-1', 'p-3']);
    expect(m.querySelector('img')).toBeNull();     // a name is text, never markup
    expect(m.querySelector('[data-mine="p-3"] .nt-transform-name').textContent).toBe('<img src=x onerror="alert(1)">');
    expect(m.querySelector('.xf-pill').textContent).toBe('Also in QuickDot');
    expect(m.querySelector('[data-new]')).not.toBeNull();
    expect(m.querySelector('.xf-hint').textContent).toMatch(/^Changes the whole note/);
  });

  it('with text selected it says it changes that text', async () => {
    await openNote('C');
    select($('ntBodyEditor').querySelector('p'));
    pressTransforms();
    await tick(0);
    expect(lastMenu().querySelector('.xf-hint').textContent).toBe('Changes the text you’ve selected.');
  });
});

describe('Transforms: running one', () => {
  it('no selection: the whole note goes, and the answer writes itself in and is saved', async () => {
    await openNote('C');
    pressTransforms();
    api.notesTransform.mockResolvedValueOnce({ ok: true, result: '## Launch\n\n- Lead with time saved' });
    listeners.action({ action: 'transform', transform: 'concise' });
    await tick(0);
    expect(api.notesTransform).toHaveBeenCalledWith(expect.stringMatching(/^Make this text more concise/), 'Lead with the time saved.');
    await tick(3000);
    expect($('ntBodyEditor').querySelector('h2').textContent).toBe('Launch');
    expect($('ntBodyEditor').querySelector('li').textContent).toBe('Lead with time saved');
    await tick(1500);
    expect(api.updateNote).toHaveBeenCalledWith('C', 'Launch email ideas', '## Launch\n\n- Lead with time saved', expect.anything());
    expect(h.toasts).toContainEqual(['ok', '✓ More concise applied']);
  });

  it('a selection: only that text goes, and only it is replaced', async () => {
    await openNote('A');
    const body = $('ntBodyEditor');
    body.innerHTML = '<p>Keep this line.</p><p>Translate this one.</p>';
    body.dispatchEvent(new Event('input', { bubbles: true }));
    await tick(1500);
    select(body.querySelectorAll('p')[1]);
    pressTransforms();
    api.notesTransform.mockResolvedValueOnce({ ok: true, result: 'Traduce esta.' });
    listeners.action({ action: 'mine', id: 'p-1' });
    await tick(0);
    expect(api.notesTransform).toHaveBeenCalledWith('Translate this into Spanish.', 'Translate this one.');
    await tick(3000);
    expect([...body.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['Keep this line.', 'Traduce esta.']);
    await tick(1500);
    expect(api.updateNote).toHaveBeenLastCalledWith('A', expect.anything(), 'Keep this line.\nTraduce esta.', expect.anything());
  });

  it('two of three bullets selected: they go as bullets, and come back as items of the same list', async () => {
    await openNote('A');
    const body = $('ntBodyEditor');
    body.innerHTML = '<ul><li>eggs</li><li>oat milk</li><li>lemons</li></ul>';
    body.dispatchEvent(new Event('input', { bubbles: true }));
    await tick(1500);
    const lis = body.querySelectorAll('li');
    const r = document.createRange();
    r.setStart(lis[1].firstChild, 2);
    r.setEnd(lis[2].firstChild, 3);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    pressTransforms();
    api.notesTransform.mockResolvedValueOnce({ ok: true, result: '- leche de avena\n- limones' });
    listeners.action({ action: 'mine', id: 'p-1' });
    await tick(0);
    expect(api.notesTransform).toHaveBeenCalledWith('Translate this into Spanish.', '- oat milk\n- lemons');
    await tick(3000);
    expect(body.querySelectorAll('ul').length).toBe(1);
    expect([...body.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['eggs', 'leche de avena', 'limones']);
  });

  it('a note that changed while it ran is left as the user has it, and says so', async () => {
    await openNote('G');
    pressTransforms();
    const d = deferred();
    api.notesTransform.mockReturnValueOnce(d.p);
    listeners.action({ action: 'transform', transform: 'polish' });
    await tick(0);
    const body = $('ntBodyEditor');
    body.innerHTML = '<p>Eggs, oat milk, lemons, bread.</p>';
    body.dispatchEvent(new Event('input', { bubbles: true }));
    d.resolve({ ok: true, result: 'Eggs, oat milk and lemons.' });
    await tick(3000);
    expect(body.textContent).toBe('Eggs, oat milk, lemons, bread.');
    expect(h.toasts.find((t) => t[0] === 'err')[1]).toBe('Polish wasn’t applied');
  });

  it('a decline says why and changes nothing', async () => {
    await openNote('G');
    pressTransforms();
    api.notesTransform.mockResolvedValueOnce({ ok: false, declined: true, reason: 'There is nothing to translate.' });
    listeners.action({ action: 'mine', id: 'p-1' });
    await tick(3000);
    expect($('ntBodyEditor').textContent).toBe('Eggs, oat milk, lemons.');
    expect(h.toasts).toContainEqual(['err', 'Translate to Spanish didn’t run', 'There is nothing to translate.']);
  });

  it('longer than QuickDot takes: the command pipeline, as every transform ran before', async () => {
    await openNote('E');
    pressTransforms();
    api.notesTransform.mockResolvedValueOnce({ ok: false, tooLong: true });
    api.processCommand.mockResolvedValueOnce({ result: 'Two bedrooms by the park.' });
    listeners.action({ action: 'transform', transform: 'polish' });
    await tick(3000);
    expect(api.processCommand).toHaveBeenCalledWith(expect.objectContaining({
      screenContext: 'Two bedrooms near the park.', skipSave: true,
      command: expect.stringMatching(/^Polish this text[\s\S]*Return only the result/),
    }));
    expect($('ntBodyEditor').textContent).toBe('Two bedrooms by the park.');
  });

  it('another note opened while it ran: the answer is dropped, not written into it', async () => {
    await openNote('E');
    pressTransforms();
    const d = deferred();
    api.notesTransform.mockReturnValueOnce(d.p);
    listeners.action({ action: 'transform', transform: 'professional' });
    await tick(0);
    await openNote('F');
    d.resolve({ ok: true, result: 'Formal text.' });
    await tick(3000);
    expect($('ntBodyEditor').textContent).toBe('From September.');
  });
});

describe('Transforms: making and changing your own (one list with QuickDot)', () => {
  const dialog = () => document.querySelector('.nt-xf-dlg');
  const click = (sel) => dialog().querySelector(sel).click();

  it('New transform: saved to the QuickDot list as one that changes text, then the menu again with it in', async () => {
    await openNote('A');
    pressTransforms();
    listeners.action({ action: 'new' });
    await tick(50);
    expect(dialog()).not.toBeNull();
    expect(dialog().textContent).toContain('It’s in QuickDot too, for text you select in any app.');
    click('[data-idea="0"]');                     // Action items
    const made = { id: 'p-9', name: 'Action items', prompt: 'x', kind: 'replace', isBuiltin: false };
    api.saveQuickDotPromptChecked.mockResolvedValueOnce({ ok: true, prompts: [...PROMPTS, made] });
    api.getQuickDotPrompts.mockImplementation(async () => [...PROMPTS, made]);
    click('[data-act="save"]');
    await tick(0);
    const sent = api.saveQuickDotPromptChecked.mock.calls[0][0];
    expect(sent).toMatchObject({ name: 'Action items', kind: 'replace', description: '' });
    expect(sent.id).toMatch(/^p-\d+$/);
    expect(sent.prompt).toMatch(/^Turn this into a checklist of next steps/);
    expect(dialog()).toBeNull();
    await tick(10);
    expect([...lastMenu().querySelectorAll('[data-mine]')].map((b) => b.dataset.mine)).toContain('p-9');
  });

  it('Free\'s cap: the reason in the dialog, and See plans', async () => {
    await openNote('A');
    listeners.action({ action: 'new' });
    await tick(50);
    dialog().querySelector('#ntXfName').value = 'Sixth';
    dialog().querySelector('#ntXfWhat').value = 'Do a sixth thing.';
    api.saveQuickDotPromptChecked.mockResolvedValueOnce({ ok: false, error: 'Free plan is limited to 5 QuickDot prompts. Upgrade to Pro for unlimited.', code: 'plan_limit_quickdot' });
    click('[data-act="save"]');
    await tick(0);
    expect(dialog()).not.toBeNull();
    expect(dialog().querySelector('#ntXfError').textContent).toContain('Free plan is limited to 5 QuickDot prompts.');
    click('.nt-xf-plans');
    expect(dialog()).toBeNull();
    expect(window._qm_switchView).toHaveBeenCalledWith('subscription');
  });

  it('nothing is saved without a name and an instruction', async () => {
    await openNote('A');
    listeners.action({ action: 'new' });
    await tick(50);
    click('[data-act="save"]');
    await tick(0);
    expect(api.saveQuickDotPromptChecked).not.toHaveBeenCalled();
    expect(dialog().querySelector('#ntXfName').classList.contains('is-error')).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dialog()).toBeNull();
  });

  it('Edit keeps what QuickDot set (its shortcut and place) and changes the name and instruction', async () => {
    await openNote('A');
    listeners.action({ action: 'edit', id: 'p-1' });
    await tick(50);
    expect(dialog().querySelector('#ntXfName').value).toBe('Translate to Spanish');
    expect(dialog().querySelector('#ntXfWhat').value).toBe('Translate this into Spanish.');
    expect(dialog().textContent).toContain('a change here changes it there');
    dialog().querySelector('#ntXfWhat').value = 'Translate this into Spanish. Keep names as they are.';
    api.saveQuickDotPromptChecked.mockResolvedValueOnce({ ok: true, prompts: PROMPTS });
    click('[data-act="save"]');
    await tick(0);
    expect(api.saveQuickDotPromptChecked).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p-1', name: 'Translate to Spanish', prompt: 'Translate this into Spanish. Keep names as they are.',
      shortcut: 'Alt+4', position: 3, kind: 'replace',
    }));
  });

  it('Delete asks first, then it goes from both', async () => {
    await openNote('A');
    listeners.action({ action: 'edit', id: 'p-3' });
    await tick(50);
    api.deleteQuickDotPrompt.mockResolvedValueOnce(PROMPTS.filter((p) => p.id !== 'p-3'));
    click('[data-act="delete"]');
    await tick(0);
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ body: 'It goes from Notes and from QuickDot.', danger: true }));
    expect(api.deleteQuickDotPrompt).toHaveBeenCalledWith('p-3');
    expect(dialog()).toBeNull();
  });
});
