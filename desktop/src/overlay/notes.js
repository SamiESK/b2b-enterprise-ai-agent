/* ══ NOTES ══
 *
 * One page, three ways to stand (2026-11-05: "if we first click on notes,
 * its just the list, and if they click on the note it becomes a side by side?
 * and what if they want to expand? and can we add transforms? like custom
 * ones?"):
 *
 *   list      what opening Notes shows: every note, search top right, New note.
 *             No box to type into at the bottom: "that field input field
 *             section at the bottom makes no sense".
 *   split     a note open beside the list (picked, or made with New note).
 *   expanded  the note on its own; "All notes" goes back, the other button
 *             puts the list beside it again. The choice is remembered.
 *
 * Transforms change the selected text, or the whole note when nothing is
 * selected. The user's own are their QuickDot prompts (note-transforms.js):
 * one list, and every transform runs the way QuickDot runs one on a selection
 * (ipc/notes.js notes:transform → lib/transformCommand.js).
 */
import { $, showOk, showErr, toastName } from './utils.js';
import { qmConfirm } from './dialog.js';
import { notesMdToHtml, notesHtmlToMd, notesMdToPlain } from '../shared/notes-md.js';
import { createNoteSaver } from '../shared/note-saver.js';
import { createWriteOut } from '../shared/write-out.js';
import { BUILT_IN_TRANSFORMS, noteTransformsFrom, transformsMenuHtml, openTransformDialog } from './note-transforms.js';
import { selectionPiece } from './note-selection.js';
import { featureOff } from '../shared/company-features.js';

let _notes = [];
let _editingNote = null;   // { id, title, body, updated_at } the editor shows; id null = new
let _pendingExternal = null; // a newer version of the open note, held while the user is in the field
let _mode = 'list';        // 'list' | 'split' | 'expanded' (setMode)

// ── Storage helpers ──────────────────────────────────────────────────────

async function loadNotes() {
  try {
    _notes = await window.electronAPI.getNotes();
  } catch { _notes = []; }
  if (!Array.isArray(_notes)) _notes = [];
}

// ── Markdown ─────────────────────────────────────────────────────────────
// Notes are stored as markdown (AI-created notes and the strip editor both
// write it). Raw syntax (##, **, - ) must never be visible: previews get
// plain text, the editor gets rendered HTML, and saves serialize back. The
// render/serialize pair is shared/notes-md.js — the SAME pair the strip editor
// uses, so a note opened on either surface is not rewritten by the other.
const mdToHtml = notesMdToHtml;
const mdToPlain = notesMdToPlain;

// ── Dates ────────────────────────────────────────────────────────────────

const _ts = (n) => new Date(n.updated_at || n.updatedAt || 0).getTime();

/** Whole days between the note's day and today (DST days are not 24 h long). */
function daysAgo(ts) {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((today - day) / 86400000);
}

/** The group a note sits under: Today, Yesterday, a weekday, Last week, then months. */
export function dateLabel(ts) {
  const diff = daysAgo(ts);
  const d = new Date(ts);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  if (diff < 14) return 'Last week';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: 'long' } : { month: 'long', year: 'numeric' });
}

/** The time on a row: 2:14 PM today, then Yesterday, Mon, Oct 29. */
export function timeLabel(ts) {
  const diff = daysAgo(ts);
  const d = new Date(ts);
  if (diff <= 0) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "Edited today at 2:14 PM", under the open note's title. */
export function editedLabel(ts) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  const diff = daysAgo(ts);
  const d = new Date(ts);
  const at = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (diff <= 0) return `Edited today at ${at}`;
  if (diff === 1) return `Edited yesterday at ${at}`;
  if (diff < 7) return `Edited ${d.toLocaleDateString(undefined, { weekday: 'long' })} at ${at}`;
  return `Edited ${timeLabel(ts)}`;
}

// ── Skeleton loading ─────────────────────────────────────────────────────

function renderSkeletons() {
  const scroll = $('ntListScroll');
  if (!scroll) return;
  scroll.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    const row = document.createElement('div');
    row.className = 'nt-note-row nt-skeleton';
    row.innerHTML =
      `<div class="nt-note-body">` +
        `<div class="nt-note-top">` +
          `<div class="nt-sk-title"></div>` +
          `<div class="nt-sk-time"></div>` +
        `</div>` +
        `<div class="nt-sk-preview"></div>` +
      `</div>`;
    scroll.appendChild(row);
  }
}

// ── Mode ─────────────────────────────────────────────────────────────────

const EXPANDED_KEY = 'qm_notes_expanded';
function prefersExpanded() { try { return localStorage.getItem(EXPANDED_KEY) === '1'; } catch { return false; } }
function rememberExpanded(on) { try { localStorage.setItem(EXPANDED_KEY, on ? '1' : '0'); } catch { /* a convenience */ } }

/** Show the page as the list, a note beside it, or the note on its own. */
function setMode(mode) {
  _mode = mode === 'split' || mode === 'expanded' ? mode : 'list';
  const shell = $('ntShell');
  if (shell) shell.dataset.mode = _mode;
  const exp = $('ntExpandBtn');
  if (exp) {
    const expanded = _mode === 'expanded';
    exp.title = expanded ? 'Show the list' : 'Expand';
    exp.setAttribute('aria-label', expanded ? 'Show the list beside the note' : 'Expand the note');
  }
  if (_mode === 'list') closeTransforms();
}
const editorOpen = () => _mode !== 'list';
const listVisible = () => _mode !== 'expanded';

// ── Render list ──────────────────────────────────────────────────────────

/** The filter is whatever the search box says — never an argument that can
 *  disagree with it (the list used to re-render unfiltered on re-entry while
 *  the box still showed the query). */
function currentFilter() { return ($('ntSearch')?.value || '').trim(); }

function renderCount(shown, filter) {
  const el = $('ntCount');
  if (!el) return;
  if (filter) el.textContent = `${shown} ${shown === 1 ? 'match' : 'matches'}`;
  else el.textContent = _notes.length ? `${_notes.length} ${_notes.length === 1 ? 'note' : 'notes'} · newest first` : '';
}

function renderList() {
  const scroll = $('ntListScroll');
  if (!scroll) return;
  const keepScroll = scroll.scrollTop;
  scroll.innerHTML = '';

  const filter = currentFilter();
  let filtered = _notes;
  if (filter) {
    const q = filter.toLowerCase();
    filtered = _notes.filter(n =>
      (n.title || '').toLowerCase().includes(q) ||
      (n.body || '').toLowerCase().includes(q)
    );
  }
  renderCount(filtered.length, filter);

  if (!filtered.length) {
    if (filter) {
      scroll.innerHTML = `<div class="qm-empty"><div class="qm-empty__title">No matches</div><p class="qm-empty__sub">Nothing in your notes contains “${esc(filter)}”.</p></div>`;
    } else {
      scroll.innerHTML =
        '<div class="qm-empty"><svg class="qm-empty__icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>' +
        '<div class="qm-empty__title">No notes yet</div>' +
        '<p class="qm-empty__sub">Start one with New note, or ask QuickMind to take one for you.</p>' +
        '<button class="sn-add-btn nt-empty-new" type="button">New note</button></div>';
      scroll.querySelector('.nt-empty-new')?.addEventListener('click', () => newNote());
    }
    return;
  }

  // Newest first, grouped by day.
  const sorted = [...filtered].sort((a, b) => _ts(b) - _ts(a));
  const openId = editorOpen() && _editingNote && _editingNote.id != null ? String(_editingNote.id) : null;
  let currentLabel = '';
  sorted.forEach(n => {
    const label = dateLabel(_ts(n));
    if (label !== currentLabel) {
      currentLabel = label;
      const el = document.createElement('div');
      el.className = 'nt-date-label';
      el.textContent = label;
      scroll.appendChild(el);
    }

    const row = document.createElement('div');
    row.className = 'nt-note-row';
    if (openId != null && String(n.id) === openId) row.classList.add('is-open');
    row.innerHTML =
      `<div class="nt-note-body" role="button" tabindex="0">` +
        `<div class="nt-note-top">` +
          `<div class="nt-note-titlewrap">` +
            `<span class="nt-note-title">${esc(n.title || 'Untitled note')}</span>` +
          `</div>` +
          `<span class="nt-note-time">${timeLabel(_ts(n))}</span>` +
        `</div>` +
        `<div class="nt-note-preview">${esc(mdToPlain(n.body || '').slice(0, 300))}</div>` +
      `</div>` +
      `<div class="nt-note-actions">` +
        `<button class="nt-note-act nt-note-act-del" title="Delete note" aria-label="Delete note">` +
          `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>` +
        `</button>` +
      `</div>`;
    const body = row.querySelector('.nt-note-body');
    body.addEventListener('click', () => openEditor(n));
    body.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openEditor(n); }
    });
    row.querySelector('.nt-note-act-del').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteNote(n);
    });
    scroll.appendChild(row);
  });
  scroll.scrollTop = keepScroll;
}

function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }

/** Keep the in-memory list in step with one note (insert, replace or remove). */
function upsertLocal(note) {
  if (!note || note.id == null) return;
  const idx = _notes.findIndex(n => String(n.id) === String(note.id));
  if (idx >= 0) _notes[idx] = { ..._notes[idx], ...note }; else _notes.unshift(note);
}
function removeLocal(id) { _notes = _notes.filter(n => String(n.id) !== String(id)); }

// ── Save status ──────────────────────────────────────────────────────────
// In the note's toolbar: "Saving…", then "Saved" with a green dot once the
// save lands; "Not saved" (amber) stays until one does. Its saves used to run
// on blur with no check of the result: a failure looked exactly like success.
function setSaveStatus(state, info) {
  const el = $('ntSaveStatus');
  if (!el) return;
  el.classList.remove('is-saved', 'is-unsaved');
  if (state === 'saved') {
    el.textContent = 'Saved';
    el.classList.add('is-saved');
    el.hidden = false;
  } else if (state === 'saving') {
    el.textContent = 'Saving…';
    el.hidden = false;
  } else if (state === 'unsaved') {
    el.textContent = info && info.offline ? 'Offline — will save when back' : 'Not saved — retrying';
    el.classList.add('is-unsaved');
    el.hidden = false;
  } else {
    el.hidden = true;
  }
}

/** "Edited today at 2:14 PM" for the open note; nothing for one not saved yet. */
function renderMeta() {
  const el = $('ntMeta');
  if (!el) return;
  el.textContent = _editingNote && _editingNote.id != null ? editedLabel(_ts(_editingNote)) : '';
}

// ── Write-out ────────────────────────────────────────────────────────────
// What the AI writes into the open note types itself in (shared/write-out.js),
// as the meeting page's live notes do. Everything that reads the body reads
// writer.final(): while a change types, that is the text it ends on. The note
// scrolls as a page (title and all), so the page keeps the typing in view.
const writer = createWriteOut($('ntBodyEditor'), { scroller: $('ntEditorArea') || undefined });
const bodyMd = () => notesHtmlToMd(writer.final());

// ── Autosave ─────────────────────────────────────────────────────────────
// The saver is shared/note-saver.js — the same state machine the strip runs.
// It owns the debounce, the in-flight/queued snapshots, the generation check
// that stops a late response from rebinding a moved-on editor, the retry, and
// the local draft. This file only feeds it the DOM.
const saver = createNoteSaver({
  create: (title, body) => window.electronAPI.createNote(title, body),
  update: (id, title, body, base) => window.electronAPI.updateNote(id, title, body, base),
  read: () => ({ title: $('ntTitleInput')?.value || '', body: bodyMd() }),
  onState: (s, info) => {
    if (s === 'saved' && info && info.note) {
      // Keep the list and the editor's idea of the note current — id after a
      // create, updated_at after every save. 'saved' is only reported for the
      // LIVE generation, so the saver's id is this editor's note.
      if (_editingNote && String(saver.noteId()) === String(info.note.id)) {
        _editingNote = { ..._editingNote, ...info.note };
        renderMeta();
      }
      upsertLocal(info.note);
      if (listVisible()) renderList();
    }
    setSaveStatus(s, info);
  },
});

// ── Editor ───────────────────────────────────────────────────────────────

function renderEditor(content) {
  writer.finish();
  const titleInput = $('ntTitleInput');
  const bodyEditor = $('ntBodyEditor');
  if (titleInput) titleInput.value = content?.title || '';
  if (bodyEditor) bodyEditor.innerHTML = content?.body ? mdToHtml(content.body) : '';
  const area = $('ntEditorArea');
  if (area) area.scrollTop = 0;
}

/** Is the open note on screen, in a window someone can see? */
function notesOnScreen() {
  return !document.hidden && !!$('notesView')?.classList.contains('active') && editorOpen();
}

/** A version saved elsewhere, into the open editor. writeOut: what the AI
 *  wrote types itself in; anything else (the strip's editor saving the same
 *  note) is drawn at once. The caret stays where it was either way. */
function showChange(note, { writeOut = false } = {}) {
  const titleInput = $('ntTitleInput');
  if (titleInput && titleInput.value !== (note.title || '')) titleInput.value = note.title || '';
  renderMeta();
  const editor = $('ntBodyEditor');
  if (!editor) return;
  const html = note.body ? mdToHtml(note.body) : '';
  if (!writer.active && editor.innerHTML === html) return;   // already on screen
  writer.write(html, { animate: writeOut });
}

/** Open a note (or a new one) beside the list, or on its own if that is how
 *  the user last had it. */
function openEditor(note, { focus = null } = {}) {
  // The note already open: nothing to reload (that could only lose typing).
  if (note && editorOpen() && _editingNote && _editingNote.id != null && String(_editingNote.id) === String(note.id)) {
    if (focus === 'body') $('ntBodyEditor')?.focus();
    return;
  }
  // saver.open() flushes the previous note (reading the DOM as it still is)
  // and bumps the generation — so it runs BEFORE the DOM is replaced. What it
  // returns is what to show: the server copy, or a newer local draft.
  const content = saver.open(note);
  _editingNote = note ? { ...note } : { id: null, title: '', body: '' };
  _pendingExternal = null;
  _xformRange = null;
  renderEditor(content);
  renderMeta();
  setSaveStatus('idle');
  if (content.restored) showOk('Restored unsaved changes');
  setMode(prefersExpanded() ? 'expanded' : 'split');
  renderList();
  if (focus === 'title') setTimeout(() => $('ntTitleInput')?.focus(), 0);
  else if (focus === 'body') setTimeout(() => $('ntBodyEditor')?.focus(), 0);
}

function newNote() {
  openEditor(null, { focus: 'title' });
}

/** Back to the list. The note is saved first, and one left without a title is
 *  titled from its text, by id (autoTitle). */
async function closeNote() {
  const wasOpen = editorOpen();
  const titleVal = ($('ntTitleInput')?.value || '').trim();
  const bodyText = bodyMd();
  setMode('list');
  renderList();
  if (!wasOpen) return;
  // Flush first so the note has an id, THEN title it by that id.
  const id = await saveCurrentNote();
  if (!titleVal && bodyText && id != null) autoTitle({ noteId: id, body: bodyText });
}

/** Flush the open note and resolve with its id (null if it was never created). */
async function saveCurrentNote() {
  await saver.flush();
  return saver.noteId();
}

function toggleExpanded() {
  if (!editorOpen()) return;
  const expand = _mode !== 'expanded';
  rememberExpanded(expand);
  setMode(expand ? 'expanded' : 'split');
  if (listVisible()) renderList();
}

// ── Formatting commands ──────────────────────────────────────────────────

function execFormat(cmd) {
  const editor = $('ntBodyEditor');
  if (!editor) return;
  editor.focus();

  switch (cmd) {
    case 'bold':          document.execCommand('bold'); break;
    case 'italic':        document.execCommand('italic'); break;
    case 'underline':     document.execCommand('underline'); break; // saved as ++x++ (shared/notes-md.js)
    case 'strikethrough': document.execCommand('strikeThrough'); break;
    case 'h1':            document.execCommand('formatBlock', false, 'h1'); break;
    case 'h2':            document.execCommand('formatBlock', false, 'h2'); break;
    case 'ul':            document.execCommand('insertUnorderedList'); break;
    case 'ol':            document.execCommand('insertOrderedList'); break;
  }
  saver.markDirty();
}

// ── Transforms ───────────────────────────────────────────────────────────

// The menu is a NATIVE ACRYLIC WINDOW (ipc/transformsWindow.js), not a div in
// this page. An in-page position:fixed menu is captured by `.app`'s
// backdrop-filter / `.view.active`'s retained transform, which both offset it
// and clip it at the Notes view's edge — it opened cut off at the window's
// right side — and its CSS glass could only imitate the strip's acrylic. Main
// anchors the window below the button (zoom-aware, kept on-screen) and follows
// the overlay; this page draws its rows (note-transforms.js transformsMenuHtml)
// and the window relays the chosen one back through onTransformsAction.
let _transformsOpen = false;
let _mine = [];            // the user's own: their QuickDot prompts that change text
let _xformRange = null;    // the selection in the note when the menu was opened
let _xformRangeAt = 0;

/** The selection in the note body, if there is one worth transforming. */
function selectionInNote() {
  const editor = $('ntBodyEditor');
  const sel = window.getSelection ? window.getSelection() : null;
  if (!editor || !sel || sel.rangeCount === 0) return null;
  const r = sel.getRangeAt(0);
  return usableRange(r) ? r.cloneRange() : null;
}
function usableRange(r) {
  const editor = $('ntBodyEditor');
  if (!r || !editor || r.collapsed) return false;
  if (!editor.contains(r.startContainer) || !editor.contains(r.endContainer)) return false;
  return !!r.toString().trim();
}

/** Ask for the user's QuickDot prompts again; whether their transforms changed. */
async function refreshMine() {
  let list;
  try { list = await window.electronAPI.getQuickDotPrompts?.(); } catch { return false; }
  if (!Array.isArray(list)) return false;
  const next = noteTransformsFrom(list);
  const key = (arr) => JSON.stringify(arr.map(p => [p.id, p.name, p.prompt, p.description || '']));
  const changed = key(next) !== key(_mine);
  _mine = next;
  return changed;
}

function sendMenu() {
  const btn = $('ntTransformsBtn');
  if (!btn) return false;
  const r = btn.getBoundingClientRect();
  const html = transformsMenuHtml({ mine: _mine, hasSelection: usableRange(_xformRange) });
  try {
    window.electronAPI.transformsMenuOpen({ anchorRel: { x: r.left, y: r.top, width: r.width, height: r.height }, html });
  } catch { return false; }
  return true;
}

function openTransforms() {
  const btn = $('ntTransformsBtn');
  if (!btn || btn.classList.contains('working') || !editorOpen()) return;
  // Opened from the keyboard there was no mousedown to read the selection on.
  if (Date.now() - _xformRangeAt > 1000) _xformRange = selectionInNote();
  if (!sendMenu()) return;
  _transformsOpen = true;
  btn.classList.add('open');
  // A prompt made or changed in QuickDot since: the menu shows it once known.
  refreshMine().then((changed) => { if (changed && _transformsOpen) sendMenu(); }).catch(() => {});
}

function closeTransforms() {
  if (_transformsOpen) { try { window.electronAPI.transformsMenuClose(); } catch {} }
  _transformsOpen = false;
  $('ntTransformsBtn')?.classList.remove('open');
}

function toggleTransforms() {
  if (_transformsOpen) closeTransforms(); else openTransforms();
}

function setTransformBusy(on) {
  const btn = $('ntTransformsBtn');
  const label = $('ntTransformsLabel');
  if (!btn) return;
  btn.classList.toggle('working', !!on);
  btn.disabled = !!on;
  btn.setAttribute('aria-busy', on ? 'true' : 'false');
  if (label) label.textContent = on ? 'Transforming…' : 'Transforms';
}

/** Put the transformed piece of the note (note-selection.js: the characters
 *  in one block, whole list items, or whole blocks) back where it was. Built
 *  on the live DOM, then typed in by the writer from the old text, so only
 *  what changed writes itself out. */
function replacePiece(piece, md) {
  const editor = $('ntBodyEditor');
  const before = editor.innerHTML;
  piece.replace(mdToHtml(md));
  const after = editor.innerHTML;
  editor.innerHTML = before;
  writer.write(after, { animate: notesOnScreen() });
}

/**
 * Run a transform ({ label, instruction }) on the selection, or on the whole
 * note. The result lands only on the note it was asked about, and only if the
 * note did not change while the model worked: writing it over newer typing
 * would lose that typing.
 */
async function applyTransform(spec) {
  const editor = $('ntBodyEditor');
  if (!editor || !spec || !spec.instruction) return;
  closeTransforms();
  writer.finish();
  const range = usableRange(_xformRange) ? _xformRange : null;
  _xformRange = null;
  // The selection as a piece of the note: the characters inside one block,
  // whole list items, or whole blocks (note-selection.js), so a list goes as
  // a list and comes back one.
  const piece = range ? selectionPiece(range, editor) : null;
  if (piece && piece.kind === 'none') { showErr('Nothing to change', 'Select text inside the note.'); return; }
  const text = piece ? notesHtmlToMd(piece.holder) : bodyMd();
  if (!text.trim()) { showErr('Nothing to change', piece ? 'The selection is empty.' : 'This note is empty.'); return; }

  const startHtml = editor.innerHTML;
  setTransformBusy(true);
  const gen = saver.generation();
  try {
    let r = await window.electronAPI.notesTransform(spec.instruction, text);
    if (r && r.tooLong) {
      // Refused for its length by a server from before 2026-11-08 (today's
      // does a long note in pieces): the command pipeline, as every
      // transform ran before.
      const res = await window.electronAPI.processCommand({
        command: `${spec.instruction} Return only the result, with no commentary or preamble.`,
        screenContext: text,
        conversation: [],
        skipSave: true,
      });
      const out = (res?.reply || res?.result || '').trim();
      r = out ? { ok: true, result: out } : { ok: false, error: 'The transform came back empty.' };
    }
    // The user may have opened another note while the model worked. The
    // result belongs to the note it was asked about, not to whatever is open.
    if (saver.generation() !== gen) return;
    if (!r || !r.ok) {
      if (r && r.declined) showErr(`${spec.label} didn’t run`, r.reason);
      else showErr(`${spec.label} didn’t run`, (r && r.error) || 'Try again in a moment.');
      return;
    }
    if (editor.innerHTML !== startHtml || (piece && !piece.valid())) {
      showErr(`${spec.label} wasn’t applied`, 'The note changed while it ran. Run it again.');
      return;
    }
    // Rendered, not innerText: the model answers in markdown. It writes itself
    // out like any AI change; the save reads the final text.
    if (piece) replacePiece(piece, r.result);
    else writer.write(mdToHtml(r.result), { animate: notesOnScreen() });
    saver.markDirty();
    showOk(`✓ ${spec.label} applied`);
  } catch (e) {
    console.error('[notes] transform error:', e);
    showErr(`${spec.label} didn’t run`, 'Try again in a moment.');
  } finally {
    setTransformBusy(false);
  }
}

function applyBuiltIn(id) {
  const t = BUILT_IN_TRANSFORMS.find(x => x.id === id) || BUILT_IN_TRANSFORMS[0];
  applyTransform({ label: t.label, instruction: t.instruction });
}

function applyMine(id) {
  const p = _mine.find(x => String(x.id) === String(id));
  if (!p) return;
  applyTransform({ label: p.name, instruction: p.prompt });
}

/** New or edit: the dialog, then back to the menu with the change in it. */
async function transformDialog(existing) {
  closeTransforms();
  // A company's app has no QuickDot: its transforms are Notes' alone.
  const inQuickDot = !featureOff('quickDot');
  const r = await openTransformDialog({
    existing,
    save: (prompt) => window.electronAPI.saveQuickDotPromptChecked(prompt),
    remove: (id) => window.electronAPI.deleteQuickDotPrompt(id),
    confirmRemove: (name) => qmConfirm({
      title: `Delete “${name}”?`,
      body: inQuickDot ? 'It goes from Notes and from QuickDot.' : 'It goes from Notes.',
      confirmText: 'Delete',
      danger: true,
    }),
    seePlans: () => { try { window._qm_switchView?.('subscription'); } catch { /* nowhere to go */ } },
  });
  if (r && Array.isArray(r.prompts)) _mine = noteTransformsFrom(r.prompts);
  if (r && r.action === 'saved') showOk(`Saved “${toastName(r.prompt.name)}”`, inQuickDot ? 'It’s in QuickDot too.' : undefined);
  if (r && r.action === 'deleted') showOk(`Deleted “${toastName(r.prompt.name)}”`);
  // Back to the menu, as the design has it: a new one is there to run. After
  // this click has finished bubbling, or the page's outside-click would shut it.
  if (r && r.action !== 'cancel' && editorOpen()) setTimeout(openTransforms, 0);
}

function editTransform(id) {
  const p = _mine.find(x => String(x.id) === String(id));
  if (p) transformDialog(p);
}

// ── Auto title ───────────────────────────────────────────────────────────
// Writes to the NOTE it was asked about, by id — not to whichever title input
// happens to be on screen when the model answers. Measured: leaving a body-only
// note fired this, the user opened a new note, and the generated title landed
// in the new note's input (and, in the normal case, in a hidden input that the
// next open() discarded — so the feature never persisted a title at all).

async function autoTitle({ noteId = saver.noteId(), body = null } = {}) {
  const editor = $('ntBodyEditor');
  const titleInput = $('ntTitleInput');
  const btn = $('ntAutoTitle');
  if (!editor || !titleInput) return;
  const text = body != null ? body : bodyMd();
  if (!text.trim()) return;

  const gen = saver.generation();
  if (btn) { btn.textContent = 'Generating…'; btn.style.pointerEvents = 'none'; }
  try {
    const res = await window.electronAPI.processCommand({
      command: 'Generate a short, descriptive title (max 6 words) for this note. Return only the title, no quotes or punctuation.',
      screenContext: text,
      conversation: [],
      skipSave: true,
    });
    const result = (res?.reply || res?.result || '').trim().slice(0, 500);
    if (!result) return;
    if (saver.generation() === gen) {
      // Still on the same note: set it here and let the saver carry it.
      titleInput.value = result;
      saver.markDirty();
      await saver.flush();
    } else if (noteId != null) {
      // The user moved on. Write the title straight to that note; the
      // broadcast brings the list up to date.
      const cur = _notes.find(n => String(n.id) === String(noteId));
      const r = await window.electronAPI.updateNote(noteId, result, cur ? cur.body : text, cur ? cur.updated_at : null);
      if (r && r.ok && r.note) upsertLocal(r.note);
    } else {
      return;
    }
    showOk('Title generated');
    if (listVisible()) renderList();
  } catch (e) {
    console.error('[notes] auto-title error:', e);
  } finally {
    if (btn) { btn.textContent = 'Auto title'; btn.style.pointerEvents = ''; }
  }
}

// ── Delete ──────────────────────────────────────────────────────────────

async function deleteNote(note) {
  if (!note?.id) return;
  const title = toastName(note.title || '');
  if (!await qmConfirm({
    title: 'Delete this note?',
    body: title ? `“${title}” will be removed.` : 'This note will be removed.',
    confirmText: 'Delete',
    danger: true,
  })) return;
  try {
    await window.electronAPI.deleteNote(note.id);
    removeLocal(note.id);
    // If we're editing this note, go back to the list
    if (_editingNote && String(_editingNote.id) === String(note.id)) {
      saver.forget(note.id);
      _editingNote = null;
      setMode('list');
    }
    renderList();
    showOk('Note deleted', toastName(note.title || ''));
  } catch (e) {
    console.error('[notes] delete error:', e);
    showErr('Couldn’t delete that note');
  }
}

// ── Wire events ──────────────────────────────────────────────────────────

function setup() {
  // The list: New note, search (Esc clears it).
  $('ntNewBtn')?.addEventListener('click', () => newNote());
  const search = $('ntSearch');
  search?.addEventListener('input', () => renderList());
  search?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; renderList(); }
  });

  // The open note: back, expand / show the list, close.
  $('ntBackBtn')?.addEventListener('click', () => closeNote());
  $('ntCloseBtn')?.addEventListener('click', () => closeNote());
  $('ntExpandBtn')?.addEventListener('click', () => toggleExpanded());

  // Format buttons
  document.querySelectorAll('.nt-fmt-btn[data-cmd]').forEach(btn => {
    btn.addEventListener('click', () => execFormat(btn.dataset.cmd));
  });

  // Transforms — the menu is a native window; its rows come back as actions.
  // The selection is read on mousedown, before the press can move it, and the
  // press keeps the focus in the note so the selection stays drawn.
  const xfBtn = $('ntTransformsBtn');
  xfBtn?.addEventListener('mousedown', (e) => {
    _xformRange = selectionInNote();
    _xformRangeAt = Date.now();
    e.preventDefault();
  });
  xfBtn?.addEventListener('click', toggleTransforms);
  try {
    window.electronAPI.onTransformsAction?.((p) => {
      if (!p) return;
      if (p.action === 'transform' && p.transform) applyBuiltIn(p.transform);
      else if (p.action === 'mine' && p.id != null) applyMine(p.id);
      else if (p.action === 'edit' && p.id != null) editTransform(p.id);
      else if (p.action === 'new') transformDialog(null);
    });
    // Dismissed by main (Esc in the menu, outside click, overlay hidden) —
    // drop the button's open state without sending a redundant close.
    window.electronAPI.onTransformsClosed?.(() => {
      _transformsOpen = false;
      $('ntTransformsBtn')?.classList.remove('open');
    });
  } catch {}

  // Any click in the overlay outside the button closes the menu (main ignores
  // overlay clicks on purpose so this decides), as does Escape. The window
  // follows the overlay when it moves; a relayout inside the overlay does not
  // move the anchor with it, so a resize simply closes the menu.
  document.addEventListener('click', e => {
    const wrap = document.querySelector('.nt-transforms-wrap');
    if (wrap && !wrap.contains(e.target)) closeTransforms();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTransforms(); });
  window.addEventListener('resize', () => closeTransforms());

  // Auto title
  $('ntAutoTitle')?.addEventListener('click', () => autoTitle());

  // Auto-save: debounced on input (the strip's model — the overlay used to save
  // on blur ONLY, so text typed and then lost to a quit or a crash had never
  // left the window), flushed on blur.
  const body = $('ntBodyEditor');
  const title = $('ntTitleInput');
  body?.addEventListener('input', () => saver.markDirty());
  title?.addEventListener('input', () => saver.markDirty());
  // Enter in the title goes on into the note.
  title?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); body?.focus(); }
  });
  // An IME composing a word fires no input until it commits: a version drawn
  // under it would break the word. Counted as typing.
  let composing = false;
  body?.addEventListener('compositionstart', () => { composing = true; });
  body?.addEventListener('compositionend', () => { composing = false; });
  const onBlur = () => {
    saver.flush();
    // A newer version arrived while the user was typing; now that they have
    // left the field (and nothing of theirs is pending), show it.
    if (_pendingExternal && saver.externalUpdate(_pendingExternal) === 'apply') {
      _editingNote = { ..._editingNote, ..._pendingExternal };
      showChange(_pendingExternal);
    }
    _pendingExternal = null;
  };
  body?.addEventListener('blur', onBlur);
  title?.addEventListener('blur', onBlur);

  // Window-level exits. Hiding the main window keeps the DOM, so the debounce
  // would fire regardless; these cover the paths that tear the renderer down.
  document.addEventListener('visibilitychange', () => { if (document.hidden) saver.flush({ timeoutMs: 800 }); });
  window.addEventListener('pagehide', () => saver.flush({ timeoutMs: 800 }));
  // Main asks before quitting / signing out and waits (capped) for the reply.
  try {
    window.electronAPI.onNotesFlush(async ({ token } = {}) => {
      try { await saver.flush({ timeoutMs: 1200 }); } finally { try { window.electronAPI.notesFlushed(token); } catch {} }
    });
  } catch {}

  // Notes changed elsewhere — the strip editor, an AI note action, a wipe.
  // There was no such signal before; the second surface to save won, silently.
  try {
    window.electronAPI.onNotesUpdated(({ type, note, id, source } = {}) => {
      if (type === 'wipe') {
        saver.forget(null);
        _notes = [];
        _editingNote = null;
        _pendingExternal = null;
        renderEditor(null);
        setSaveStatus('idle');
        setMode('list');
        renderList();
        return;
      }
      if (type === 'delete') {
        removeLocal(id);
        if (_editingNote && String(_editingNote.id) === String(id)) {
          saver.forget(id);
          _editingNote = null;
          if (editorOpen()) setMode('list');
        }
        renderList();
        return;
      }
      if (!note) return;
      upsertLocal(note);
      if (editorOpen() && _editingNote && String(_editingNote.id) === String(note.id)) {
        // IDLE IS THE TEST, NOT FOCUS (2026-11-05: "it doesn't update the
        // notes live in real time. I have to go back and go back to the thing
        // and see it change"). This waited for the caret to leave the field,
        // and the caret stays in it while the user speaks a command about the
        // note: document.activeElement does not move when the window loses
        // focus to the strip or another app. So every change the AI made to
        // the open note waited for a click elsewhere. Idle means nothing of
        // the user's is unsaved, so drawing the new version loses nothing; the
        // caret is put back where it was. Typing (or an IME word) still wins.
        if (!composing && saver.externalUpdate(note) === 'apply') {
          _editingNote = { ..._editingNote, ...note };
          _pendingExternal = null;
          showChange(note, { writeOut: source === 'ai' && notesOnScreen() });
        } else {
          _pendingExternal = note;
        }
      }
      if (listVisible()) renderList();
    });
  } catch {}
}

// ── Public init ──────────────────────────────────────────────────────────

/** Bring the list up to date (on entry, and when an AI note action lands). */
export async function loadNotesView() {
  // A skeleton only when there is nothing to show yet; on re-entry the list
  // is already on screen and a flash of grey bars is just a flash.
  if (!_notes.length) renderSkeletons();
  await loadNotes();
  renderList();
}

/** Opening Notes from the sidebar: the list ("if we first click on notes,
 *  its just the list"). A note left open is saved and closed first. */
export function enterNotesView() {
  if (editorOpen()) closeNote(); else setMode('list');
  refreshMine().catch(() => {});
  return loadNotesView();
}

setup();
setMode('list');
window._qm_loadNotes = loadNotesView;
window._qm_enterNotes = enterNotesView;

// Open a specific note by id (used by note action cards in the strip/overlay
// chat). Always fetches fresh so the latest content is shown.
window._qm_openNoteById = async (id) => {
  if (id == null) return;
  await loadNotes();
  renderList();
  const note = _notes.find(n => String(n.id) === String(id));
  if (note) openEditor(note);
};

/* ── Dictation indicator ──────────────────────────────────────────────────────
 *
 * Notes is written by voice more than anything else in the app, and until now
 * nothing in it said so. The only "we are listening" signal was the floating
 * pill — a separate window, usually behind this one, never where the eye is
 * while you dictate into a note.
 *
 * The signal itself did not exist to draw. preload.js has carried an
 * `onDictationStart` binding for a `dictation-start` channel that nothing has
 * ever sent, so main knew the state and no renderer could. lib/dictationState.js
 * is where that flag now lives and broadcasts from.
 *
 * Shown only while the Notes view is the visible one: dictation is global, and
 * a "Listening" chip on a note the user cannot see, for speech going into
 * another app entirely, would be a lie about where the words are landing.
 */
(() => {
  const el = document.getElementById('ntDictation');
  if (!el) return;
  const bars = el.querySelectorAll('.nt-dictation-bars i');

  const notesVisible = () => {
    const v = document.getElementById('notesView');
    return !!(v && v.classList.contains('active'));
  };

  // ── DRIVEN BY THE REAL VOICE ────────────────────────────────────────────────
  // The mic analyser lives in the strip window; main relays its per-frame level
  // here (dictation:level). While a level is arriving the bars follow it and the
  // canned CSS animation is switched off; if no level comes for a moment (mic
  // warming up, relay hiccup) the animation resumes so the chip never looks
  // dead. Same bar-shape maths as lib/waveform.js: an envelope that peaks in the
  // middle, scaled by the level.
  const MIN_H = 3, SPAN = 11;
  let _lastLevelAt = 0, _raf = null;
  const _env = (i, n) => { const c = (n - 1) / 2; return 1 - Math.abs(i - c) / (c + 1) * 0.7; };
  function paint(level) {
    const t = Date.now() * 0.001;
    for (let i = 0; i < bars.length; i++) {
      const wob = 0.6 + 0.4 * Math.sin(t * 6 + i);
      const h = MIN_H + Math.max(0, Math.min(1, level)) * _env(i, bars.length) * wob * SPAN;
      bars[i].style.height = h.toFixed(1) + 'px';
    }
  }
  function _tick() {
    _raf = requestAnimationFrame(_tick);
    // No fresh level for 200ms → fall back to the canned CSS wave (clear inline
    // heights so the stylesheet animation shows again).
    if (Date.now() - _lastLevelAt > 200) {
      el.classList.remove('is-live');
      for (const b of bars) b.style.removeProperty('height');
    }
  }
  // A command wears the pill's command blue (.is-command); dictation keeps the
  // neutral chip. `mode` comes from main (lib/dictationState.js).
  function show(mode) {
    if (!notesVisible()) return;
    el.classList.toggle('is-command', mode === 'command');
    el.hidden = false;
    if (_raf == null) _tick();
  }
  function hide() {
    el.hidden = true;
    if (_raf != null) { cancelAnimationFrame(_raf); _raf = null; }
    el.classList.remove('is-live', 'is-command');
    for (const b of bars) b.style.removeProperty('height');
  }

  try {
    window.electronAPI.onDictationState(({ recording, mode } = {}) => {
      if (recording) show(mode); else hide();
    });
  } catch {}
  try {
    window.electronAPI.onDictationLevel((lvl) => {
      if (el.hidden) return;
      _lastLevelAt = Date.now();
      el.classList.add('is-live');   // suppresses the CSS animation
      paint(Number(lvl) || 0);
    });
  } catch {}

  // Leaving Notes mid-dictation takes the chip with it — it is about THIS
  // editor, and the pill still covers the global case.
  try {
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.addEventListener('click', () => { if (!notesVisible()) hide(); });
    });
  } catch {}
})();
