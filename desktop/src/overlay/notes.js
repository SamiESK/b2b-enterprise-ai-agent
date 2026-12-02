import { $, showOk, showErr, toastName } from './utils.js';
import { qmConfirm } from './dialog.js';
import { notesMdToHtml, notesHtmlToMd, notesMdToPlain } from '../shared/notes-md.js';
import { createNoteSaver } from '../shared/note-saver.js';
import { createWriteOut } from '../shared/write-out.js';
import { BUILT_IN_TRANSFORMS, noteTransformsFrom, transformsMenuHtml, openTransformDialog } from './note-transforms.js';
import { selectionPiece } from './note-selection.js';
import { featureOff } from '../shared/company-features.js';

let _notes = [];
let _editingNote = null;
let _pendingExternal = null;
let _mode = 'list';


async function loadNotes() {
  try {
    _notes = await window.electronAPI.getNotes();
  } catch { _notes = []; }
  if (!Array.isArray(_notes)) _notes = [];
}

const mdToHtml = notesMdToHtml;
const mdToPlain = notesMdToPlain;


const _ts = (n) => new Date(n.updated_at || n.updatedAt || 0).getTime();

function daysAgo(ts) {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((today - day) / 86400000);
}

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

export function timeLabel(ts) {
  const diff = daysAgo(ts);
  const d = new Date(ts);
  if (diff <= 0) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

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


const EXPANDED_KEY = 'qm_notes_expanded';
function prefersExpanded() { try { return localStorage.getItem(EXPANDED_KEY) === '1'; } catch { return false; } }
function rememberExpanded(on) { try { localStorage.setItem(EXPANDED_KEY, on ? '1' : '0'); } catch { } }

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

function upsertLocal(note) {
  if (!note || note.id == null) return;
  const idx = _notes.findIndex(n => String(n.id) === String(note.id));
  if (idx >= 0) _notes[idx] = { ..._notes[idx], ...note }; else _notes.unshift(note);
}
function removeLocal(id) { _notes = _notes.filter(n => String(n.id) !== String(id)); }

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

function renderMeta() {
  const el = $('ntMeta');
  if (!el) return;
  el.textContent = _editingNote && _editingNote.id != null ? editedLabel(_ts(_editingNote)) : '';
}

const writer = createWriteOut($('ntBodyEditor'), { scroller: $('ntEditorArea') || undefined });
const bodyMd = () => notesHtmlToMd(writer.final());

const saver = createNoteSaver({
  create: (title, body) => window.electronAPI.createNote(title, body),
  update: (id, title, body, base) => window.electronAPI.updateNote(id, title, body, base),
  read: () => ({ title: $('ntTitleInput')?.value || '', body: bodyMd() }),
  onState: (s, info) => {
    if (s === 'saved' && info && info.note) {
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


function renderEditor(content) {
  writer.finish();
  const titleInput = $('ntTitleInput');
  const bodyEditor = $('ntBodyEditor');
  if (titleInput) titleInput.value = content?.title || '';
  if (bodyEditor) bodyEditor.innerHTML = content?.body ? mdToHtml(content.body) : '';
  const area = $('ntEditorArea');
  if (area) area.scrollTop = 0;
}

function notesOnScreen() {
  return !document.hidden && !!$('notesView')?.classList.contains('active') && editorOpen();
}

function showChange(note, { writeOut = false } = {}) {
  const titleInput = $('ntTitleInput');
  if (titleInput && titleInput.value !== (note.title || '')) titleInput.value = note.title || '';
  renderMeta();
  const editor = $('ntBodyEditor');
  if (!editor) return;
  const html = note.body ? mdToHtml(note.body) : '';
  if (!writer.active && editor.innerHTML === html) return;
  writer.write(html, { animate: writeOut });
}

function openEditor(note, { focus = null } = {}) {
  if (note && editorOpen() && _editingNote && _editingNote.id != null && String(_editingNote.id) === String(note.id)) {
    if (focus === 'body') $('ntBodyEditor')?.focus();
    return;
  }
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

async function closeNote() {
  const wasOpen = editorOpen();
  const titleVal = ($('ntTitleInput')?.value || '').trim();
  const bodyText = bodyMd();
  setMode('list');
  renderList();
  if (!wasOpen) return;
  const id = await saveCurrentNote();
  if (!titleVal && bodyText && id != null) autoTitle({ noteId: id, body: bodyText });
}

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


function execFormat(cmd) {
  const editor = $('ntBodyEditor');
  if (!editor) return;
  editor.focus();

  switch (cmd) {
    case 'bold':          document.execCommand('bold'); break;
    case 'italic':        document.execCommand('italic'); break;
    case 'underline':     document.execCommand('underline'); break;
    case 'strikethrough': document.execCommand('strikeThrough'); break;
    case 'h1':            document.execCommand('formatBlock', false, 'h1'); break;
    case 'h2':            document.execCommand('formatBlock', false, 'h2'); break;
    case 'ul':            document.execCommand('insertUnorderedList'); break;
    case 'ol':            document.execCommand('insertOrderedList'); break;
  }
  saver.markDirty();
}


let _transformsOpen = false;
let _mine = [];
let _xformRange = null;
let _xformRangeAt = 0;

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
  if (Date.now() - _xformRangeAt > 1000) _xformRange = selectionInNote();
  if (!sendMenu()) return;
  _transformsOpen = true;
  btn.classList.add('open');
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

function replacePiece(piece, md) {
  const editor = $('ntBodyEditor');
  const before = editor.innerHTML;
  piece.replace(mdToHtml(md));
  const after = editor.innerHTML;
  editor.innerHTML = before;
  writer.write(after, { animate: notesOnScreen() });
}

async function applyTransform(spec) {
  const editor = $('ntBodyEditor');
  if (!editor || !spec || !spec.instruction) return;
  closeTransforms();
  writer.finish();
  const range = usableRange(_xformRange) ? _xformRange : null;
  _xformRange = null;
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
      const res = await window.electronAPI.processCommand({
        command: `${spec.instruction} Return only the result, with no commentary or preamble.`,
        screenContext: text,
        conversation: [],
        skipSave: true,
      });
      const out = (res?.reply || res?.result || '').trim();
      r = out ? { ok: true, result: out } : { ok: false, error: 'The transform came back empty.' };
    }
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

async function transformDialog(existing) {
  closeTransforms();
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
    seePlans: () => { try { window._qm_switchView?.('subscription'); } catch { } },
  });
  if (r && Array.isArray(r.prompts)) _mine = noteTransformsFrom(r.prompts);
  if (r && r.action === 'saved') showOk(`Saved “${toastName(r.prompt.name)}”`, inQuickDot ? 'It’s in QuickDot too.' : undefined);
  if (r && r.action === 'deleted') showOk(`Deleted “${toastName(r.prompt.name)}”`);
  if (r && r.action !== 'cancel' && editorOpen()) setTimeout(openTransforms, 0);
}

function editTransform(id) {
  const p = _mine.find(x => String(x.id) === String(id));
  if (p) transformDialog(p);
}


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
      titleInput.value = result;
      saver.markDirty();
      await saver.flush();
    } else if (noteId != null) {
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


function setup() {
  $('ntNewBtn')?.addEventListener('click', () => newNote());
  const search = $('ntSearch');
  search?.addEventListener('input', () => renderList());
  search?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; renderList(); }
  });

  $('ntBackBtn')?.addEventListener('click', () => closeNote());
  $('ntCloseBtn')?.addEventListener('click', () => closeNote());
  $('ntExpandBtn')?.addEventListener('click', () => toggleExpanded());

  document.querySelectorAll('.nt-fmt-btn[data-cmd]').forEach(btn => {
    btn.addEventListener('click', () => execFormat(btn.dataset.cmd));
  });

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
    window.electronAPI.onTransformsClosed?.(() => {
      _transformsOpen = false;
      $('ntTransformsBtn')?.classList.remove('open');
    });
  } catch {}

  document.addEventListener('click', e => {
    const wrap = document.querySelector('.nt-transforms-wrap');
    if (wrap && !wrap.contains(e.target)) closeTransforms();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTransforms(); });
  window.addEventListener('resize', () => closeTransforms());

  $('ntAutoTitle')?.addEventListener('click', () => autoTitle());

  const body = $('ntBodyEditor');
  const title = $('ntTitleInput');
  body?.addEventListener('input', () => saver.markDirty());
  title?.addEventListener('input', () => saver.markDirty());
  title?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); body?.focus(); }
  });
  let composing = false;
  body?.addEventListener('compositionstart', () => { composing = true; });
  body?.addEventListener('compositionend', () => { composing = false; });
  const onBlur = () => {
    saver.flush();
    if (_pendingExternal && saver.externalUpdate(_pendingExternal) === 'apply') {
      _editingNote = { ..._editingNote, ..._pendingExternal };
      showChange(_pendingExternal);
    }
    _pendingExternal = null;
  };
  body?.addEventListener('blur', onBlur);
  title?.addEventListener('blur', onBlur);

  document.addEventListener('visibilitychange', () => { if (document.hidden) saver.flush({ timeoutMs: 800 }); });
  window.addEventListener('pagehide', () => saver.flush({ timeoutMs: 800 }));
  try {
    window.electronAPI.onNotesFlush(async ({ token } = {}) => {
      try { await saver.flush({ timeoutMs: 1200 }); } finally { try { window.electronAPI.notesFlushed(token); } catch {} }
    });
  } catch {}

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


export async function loadNotesView() {
  if (!_notes.length) renderSkeletons();
  await loadNotes();
  renderList();
}

export function enterNotesView() {
  if (editorOpen()) closeNote(); else setMode('list');
  refreshMine().catch(() => {});
  return loadNotesView();
}

setup();
setMode('list');
window._qm_loadNotes = loadNotesView;
window._qm_enterNotes = enterNotesView;

window._qm_openNoteById = async (id) => {
  if (id == null) return;
  await loadNotes();
  renderList();
  const note = _notes.find(n => String(n.id) === String(id));
  if (note) openEditor(note);
};

(() => {
  const el = document.getElementById('ntDictation');
  if (!el) return;
  const bars = el.querySelectorAll('.nt-dictation-bars i');

  const notesVisible = () => {
    const v = document.getElementById('notesView');
    return !!(v && v.classList.contains('active'));
  };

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
    if (Date.now() - _lastLevelAt > 200) {
      el.classList.remove('is-live');
      for (const b of bars) b.style.removeProperty('height');
    }
  }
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
      el.classList.add('is-live');
      paint(Number(lvl) || 0);
    });
  } catch {}

  try {
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.addEventListener('click', () => { if (!notesVisible()) hide(); });
    });
  } catch {}
})();
