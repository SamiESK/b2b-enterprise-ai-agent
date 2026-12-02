import { adjustHeight, _closeAllPanels, _syncMinimizeBtn, clearFadeTimer } from './fade.js';
import { _renderMarkdown } from './conv-renderer.js';
import { qmConfirm } from './dialog.js';
import { notesMdToHtml, notesHtmlToMd } from '../shared/notes-md.js';
import { createNoteSaver } from '../shared/note-saver.js';
import { createWriteOut } from '../shared/write-out.js';

const editorPanel = document.getElementById('notesEditorPanel');
const viewerPanel = document.getElementById('noteViewerPanel');
const titleInput  = document.getElementById('noteTitleInput');
const bodyEditor  = document.getElementById('noteBodyEditor');
const savedChip   = document.getElementById('noteSavedChip');

const editorWriter = createWriteOut(bodyEditor);
let _viewerWriter = null;
let _viewerWriterRoot = null;
function _viewerWriterFor(el) {
  if (!el) return null;
  if (_viewerWriterRoot !== el) {
    if (_viewerWriter) _viewerWriter.finish();
    _viewerWriter = createWriteOut(el, { scroller: document.getElementById('noteViewerBody') || el });
    _viewerWriterRoot = el;
  }
  return _viewerWriter;
}

function _resetScroll() {
  for (const el of [document.documentElement, document.body, document.querySelector('.strip')]) {
    if (el) { el.scrollLeft = 0; el.scrollTop = 0; }
  }
}

let _viewingNote = null;
let _viewerFromChat = false;
let _cameFromViewer = false;

let _savedHideTimer = null;
const SAVED_VISIBLE_MS = 2000;
const unsavedChip = document.getElementById('noteUnsavedChip');
function _showSaved() {
  if (!savedChip) return;
  unsavedChip?.classList.remove('show');
  clearTimeout(_savedHideTimer);
  savedChip.classList.add('show');
  _savedHideTimer = setTimeout(() => { savedChip.classList.remove('show'); }, SAVED_VISIBLE_MS);
}
function _showUnsaved(info) {
  if (!unsavedChip) return;
  clearTimeout(_savedHideTimer);
  savedChip?.classList.remove('show');
  const label = unsavedChip.querySelector('[data-label]') || unsavedChip;
  label.textContent = info && info.offline ? 'Offline — will save when back' : 'Not saved — retrying';
  unsavedChip.classList.add('show');
}
function _hideSaved() {
  clearTimeout(_savedHideTimer);
  savedChip?.classList.remove('show');
  unsavedChip?.classList.remove('show');
}

const saver = createNoteSaver({
  create: (title, body) => window.stripAPI.createNote(title, body),
  update: (id, title, body, base) => window.stripAPI.updateNote(id, title, body, base),
  read: () => ({ title: titleInput?.value || '', body: notesHtmlToMd(editorWriter.final()) }),
  onState: (s, info) => {
    if (s === 'saved') _showSaved();
    else if (s === 'unsaved') _showUnsaved(info);
    else if (s === 'idle') _hideSaved();
  },
});

titleInput?.addEventListener('input', () => saver.markDirty());
bodyEditor?.addEventListener('input', () => saver.markDirty());
let _composing = false;
bodyEditor?.addEventListener('compositionstart', () => { _composing = true; });
bodyEditor?.addEventListener('compositionend', () => { _composing = false; });

document.addEventListener('visibilitychange', () => { if (document.hidden) saver.flush({ timeoutMs: 800 }); });
window.addEventListener('pagehide', () => saver.flush({ timeoutMs: 800 }));
try {
  window.stripAPI.onNotesFlush(async ({ token } = {}) => {
    try { await saver.flush({ timeoutMs: 1200 }); } finally { try { window.stripAPI.notesFlushed(token); } catch {} }
  });
} catch {}

function _renderEditor(note) {
  editorWriter.finish();
  if (titleInput) titleInput.value = note?.title || '';
  if (bodyEditor) bodyEditor.innerHTML = note?.body ? notesMdToHtml(note.body) : '';
}

function _showEditorChange(note, { writeOut }) {
  if (titleInput && titleInput.value !== (note.title || '')) titleInput.value = note.title || '';
  if (!bodyEditor) return;
  const html = note.body ? notesMdToHtml(note.body) : '';
  if (!editorWriter.active && bodyEditor.innerHTML === html) return;
  editorWriter.write(html, { animate: writeOut });
}

const ON_SCREEN_MS = 2 * 60 * 1000;
let _onScreen = null;
let _streams = 0;

export function noteOnScreenAtCommand({ streamStart = false } = {}) {
  const now = Date.now();
  if (editorPanel?.classList.contains('open') && saver.noteId() != null) _onScreen = { id: saver.noteId(), kind: 'editor', at: now, streams: _streams };
  else if (viewerPanel?.classList.contains('open') && _viewingNote && _viewingNote.id != null) _onScreen = { id: _viewingNote.id, kind: 'viewer', at: now, streams: _streams };
  if (streamStart) _streams++;
}
function _takeOnScreen(id) {
  const r = _onScreen;
  if (!r || String(r.id) !== String(id)) return null;
  _onScreen = null;
  return Date.now() - r.at <= ON_SCREEN_MS && _streams - r.streams <= 1 ? r : null;
}
function _answerInFront() {
  if (document.querySelector('.settings-panel.open')) return false;
  return !document.getElementById('meetingNotesView')?.classList.contains('show');
}

try {
  window.stripAPI.onNotesUpdated(({ type, note, id, source } = {}) => {
    const open = editorPanel?.classList.contains('open');
    if (type === 'wipe') {
      _onScreen = null;
      saver.forget(null);
      if (open) { _hideSaved(); _renderEditor(null); }
      if (viewerPanel?.classList.contains('open')) _closeViewer();
      return;
    }
    if (type === 'delete') {
      if (_onScreen && String(_onScreen.id) === String(id)) _onScreen = null;
      if (String(saver.noteId()) === String(id)) { saver.forget(id); if (open) _closeEditor({ skipFlush: true }); }
      if (_viewingNote && String(_viewingNote.id) === String(id)) _closeViewer();
      return;
    }
    if (!note) return;
    const ai = source === 'ai';
    const back = ai ? _takeOnScreen(note.id) : null;
    if (String(saver.noteId()) === String(note.id) && !_composing && saver.externalUpdate(note) === 'apply') {
      if (!open && back && back.kind === 'editor' && _answerInFront()) _showEditorPanel();
      _showEditorChange(note, { writeOut: ai && !!editorPanel?.classList.contains('open') });
    }
    if (_viewingNote && String(_viewingNote.id) === String(note.id)) {
      const viewerOpen = viewerPanel?.classList.contains('open');
      if (viewerOpen || (back && back.kind === 'viewer' && _answerInFront())) {
        _showViewerChange(note, { writeOut: ai, reopen: !viewerOpen });
      } else {
        _viewingNote = { ..._viewingNote, ...note };
      }
    }
  });
} catch {}

const _toolbar = document.getElementById('noteToolbar');
_toolbar?.addEventListener('mousedown', (e) => e.preventDefault());
_toolbar?.addEventListener('click', (e) => {
  const btn = e.target.closest('.fmt-btn');
  if (!btn) return;
  const cmd = btn.dataset.cmd;
  bodyEditor?.focus();
  if (cmd === 'h1' || cmd === 'h2') {
    const cur = document.queryCommandValue('formatBlock').toLowerCase();
    document.execCommand('formatBlock', false, cur === cmd ? '<p>' : `<${cmd}>`);
  } else {
    document.execCommand(cmd, false, null);
  }
  _syncToolbarState();
  saver.markDirty();
});

function _syncToolbarState() {
  if (!_toolbar) return;
  const states = {
    bold: 'bold', italic: 'italic', underline: 'underline', strikeThrough: 'strikeThrough',
    insertUnorderedList: 'insertUnorderedList', insertOrderedList: 'insertOrderedList',
  };
  for (const [cmd, qc] of Object.entries(states)) {
    const btn = _toolbar.querySelector(`[data-cmd="${cmd}"]`);
    if (btn) { try { btn.classList.toggle('active', document.queryCommandState(qc)); } catch {} }
  }
  let block = '';
  try { block = (document.queryCommandValue('formatBlock') || '').toLowerCase(); } catch {}
  _toolbar.querySelector('[data-cmd="h1"]')?.classList.toggle('active', block === 'h1');
  _toolbar.querySelector('[data-cmd="h2"]')?.classList.toggle('active', block === 'h2');
}
document.addEventListener('selectionchange', () => {
  if (editorPanel?.classList.contains('open') && document.activeElement === bodyEditor) _syncToolbarState();
});

export function openNoteEditor(note = null, { fromViewer = false } = {}) {
  const content = saver.open(note);
  _onScreen = null;
  _cameFromViewer = fromViewer;
  _renderEditor(content);
  _hideSaved();

  _showEditorPanel();
  setTimeout(() => {
    try { (note ? bodyEditor : titleInput)?.focus({ preventScroll: true }); } catch {}
    _resetScroll();
  }, 340);
}

function _showEditorPanel() {
  _closeAllPanels();
  editorPanel?.classList.add('open');
  document.getElementById('notesBtn')?.classList.add('active');
  clearFadeTimer();
  _syncMinimizeBtn();
  adjustHeight();
  setTimeout(() => adjustHeight(), 80);
}

function _closeEditor({ skipFlush = false } = {}) {
  const noteId = saver.noteId();
  const flushed = skipFlush ? Promise.resolve() : saver.flush();
  try { bodyEditor?.blur(); titleInput?.blur(); } catch {}
  _resetScroll();
  editorPanel?.classList.remove('open');
  document.getElementById('notesBtn')?.classList.remove('active');
  if (_cameFromViewer && _viewingNote && _viewerFromChat) {
    flushed.then(() => window.stripAPI.getNotes()).then(notes => {
      const fresh = (notes || []).find(n => String(n.id) === String(noteId));
      openNoteViewer(fresh || _viewingNote, { fromChat: true });
    }).catch(() => openNoteViewer(_viewingNote, { fromChat: true }));
  } else if (_cameFromViewer && _viewingNote) {
    _viewingNote = null;
    _viewerFromChat = false;
    import('./history.js').then(m => m.openHistoryPanel()).catch(() => _closeAllPanels());
  } else {
    _closeAllPanels();
  }
}

function _viewerDate(note) {
  const d = new Date(note.updated_at || note.created_at || Date.now());
  const dateStr = d.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
  const timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: true });
  return `${dateStr} · ${timeStr}`;
}

export function openNoteViewer(note, { fromChat = false } = {}) {
  if (!note) return;
  _viewingNote = note;
  _viewerFromChat = !!fromChat;
  _onScreen = null;

  const titleEl = document.getElementById('noteViewerTitle');
  const bodyEl  = document.getElementById('noteViewerBody');
  if (titleEl) titleEl.textContent = note.title || 'Untitled note';
  if (bodyEl) {
    if (_viewerWriter) _viewerWriter.finish();
    bodyEl.innerHTML =
      `<div class="note-viewer-date">${_viewerDate(note)}</div>` +
      `<div class="note-viewer-title">${(note.title || 'Untitled note').replace(/</g, '&lt;')}</div>` +
      `<div class="note-viewer-content">${_renderMarkdown(note.body || '')}</div>`;
  }
  _showViewerPanel();
}

function _showViewerPanel() {
  _closeAllPanels();
  viewerPanel?.classList.add('open');
  clearFadeTimer();
  _syncMinimizeBtn();
  adjustHeight();
  setTimeout(() => { adjustHeight(); _resetScroll(); }, 80);
}

function _showViewerChange(note, { writeOut, reopen }) {
  _viewingNote = { ..._viewingNote, ...note };
  const titleEl = document.getElementById('noteViewerTitle');
  const bodyEl  = document.getElementById('noteViewerBody');
  const contentEl = bodyEl?.querySelector('.note-viewer-content');
  if (!contentEl) { openNoteViewer(_viewingNote, { fromChat: _viewerFromChat }); return; }
  const title = note.title || 'Untitled note';
  if (titleEl) titleEl.textContent = title;
  const dateEl = bodyEl.querySelector('.note-viewer-date');
  if (dateEl) dateEl.textContent = _viewerDate(note);
  const titleRow = bodyEl.querySelector('.note-viewer-title');
  if (titleRow) titleRow.textContent = title;
  if (reopen) _showViewerPanel();
  const w = _viewerWriterFor(contentEl);
  if (w) w.write(_renderMarkdown(note.body || ''), { animate: writeOut });
  adjustHeight();
}

function _closeViewer() {
  viewerPanel?.classList.remove('open');
  const fromChat = _viewerFromChat;
  _viewerFromChat = false;
  _viewingNote = null;
  if (fromChat) {
    _closeAllPanels();
  } else {
    import('./history.js').then(m => m.openHistoryPanel()).catch(() => _closeAllPanels());
  }
}

document.getElementById('notesBtn')?.addEventListener('click', () => {
  if (editorPanel?.classList.contains('open')) { _closeEditor(); return; }
  openNoteEditor(null);
});

document.getElementById('noteEditorBack')?.addEventListener('click', () => _closeEditor());
document.getElementById('noteViewerBack')?.addEventListener('click', () => _closeViewer());

document.getElementById('noteViewerOpenEditor')?.addEventListener('click', () => {
  if (_viewingNote) openNoteEditor(_viewingNote, { fromViewer: true });
});

document.getElementById('noteViewerDelete')?.addEventListener('click', async () => {
  if (!_viewingNote?.id) return;
  const ok = await qmConfirm({
    title: 'Delete this note?',
    body: 'This cannot be undone.',
    confirmText: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try { await window.stripAPI.deleteNote(_viewingNote.id); } catch {}
  _closeViewer();
});

(() => {
  const el   = document.getElementById('noteDictation');
  const bars = document.getElementById('noteDictationBars');
  if (!el) return;

  const barNodes = bars ? bars.querySelectorAll('i') : null;
  const BARS = { min: 3, span: 9 };
  const _bind   = () => { try { if (barNodes) window.QMWave?.bind(barNodes, BARS); } catch {} };
  const _unbind = () => { try { if (barNodes) window.QMWave?.unbind(barNodes); } catch {} };

  function targetsThisNote() {
    if (!editorPanel?.classList.contains('open')) return false;
    if (!document.hasFocus()) return false;
    const a = document.activeElement;
    if (!a) return false;
    return a === titleInput || a === bodyEditor || !!bodyEditor?.contains(a);
  }

  function show(mode) {
    if (!targetsThisNote()) return;
    el.classList.toggle('is-command', mode === 'command');
    el.hidden = false;
    _bind();
  }

  function hide() {
    _unbind();
    el.hidden = true;
    el.classList.remove('is-command');
  }

  try {
    window.stripAPI.onDictationState(({ recording, mode } = {}) => {
      if (recording) show(mode); else hide();
    });
  } catch {}

  const _pushTarget = () => {
    try { window.stripAPI.setDictationTarget(targetsThisNote()); } catch {}
  };
  try {
    for (const node of [titleInput, bodyEditor]) {
      node?.addEventListener('focus', _pushTarget);
      node?.addEventListener('blur',  _pushTarget);
    }
    window.addEventListener('blur',  _pushTarget);
    window.addEventListener('focus', _pushTarget);
  } catch {}

  function _insertAtCaret(text) {
    editorWriter.finish();
    const a = document.activeElement;
    if (a === titleInput && titleInput) {
      const s = titleInput.selectionStart ?? titleInput.value.length;
      const e = titleInput.selectionEnd ?? titleInput.value.length;
      titleInput.value = titleInput.value.slice(0, s) + text + titleInput.value.slice(e);
      const caret = s + text.length;
      titleInput.setSelectionRange(caret, caret);
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    if (a === bodyEditor || bodyEditor?.contains(a)) {
      bodyEditor.focus();
      const ok = document.execCommand('insertText', false, text);
      if (!ok) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0);
          r.deleteContents();
          r.insertNode(document.createTextNode(text));
          r.collapse(false);
          bodyEditor.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      return true;
    }
    return false;
  }

  try {
    window.stripAPI.onInsertDictation(({ id, text } = {}) => {
      let ok = false;
      try {
        if (text && targetsThisNote()) ok = _insertAtCaret(text);
      } catch { ok = false; }
      try { window.stripAPI.dictationInserted(id, ok); } catch {}
    });
  } catch {}

  try {
    document.getElementById('noteEditorBack')?.addEventListener('click', () => { hide(); _hideSaved(); });
  } catch {}
})();
