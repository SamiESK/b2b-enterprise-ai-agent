/* ══ STRIP NOTES — editor + viewer panels (design: NotesView) ══
   Create/edit notes directly in the mini strip, mirroring the overlay's Notes.
   Notes are stored as markdown (same as the overlay editor and AI-created
   notes). The EDITOR renders with shared/notes-md.js and serializes back with
   its inverse — the same pair the overlay editor uses, so a note can be opened
   on either surface without being rewritten. The read-only VIEWER below still
   uses the chat renderer, where nothing serializes back.

   Saving is shared/note-saver.js — one state machine for both editors. This
   file only wires it to this DOM and this chip.
*/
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

// What the AI writes into the open note types itself in (shared/write-out.js),
// as the meeting page's live notes do. The viewer's content element is made
// anew on every open, so its writer is too (_viewerWriterFor).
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

/* Focusing an element inside a sliding panel horizontally scrolls the strip's
   overflow:hidden containers (focus scrolls even overflow-hidden boxes), and
   the offset sticks — shifting the whole strip. Always focus with
   preventScroll AFTER the slide-in transition, and reset any stray scroll. */
function _resetScroll() {
  for (const el of [document.documentElement, document.body, document.querySelector('.strip')]) {
    if (el) { el.scrollLeft = 0; el.scrollTop = 0; }
  }
}

let _viewingNote = null;     // note shown in the viewer
let _viewerFromChat = false; // viewer opened from a chat note-card (back → chat, not history)
let _cameFromViewer = false; // editor opened via "Open in editor"

/* ── Save chips ── */
// "Auto Saved" IS AN EVENT, NOT A PROPERTY OF THE NOTE.
//
// It was shown and never hidden, and openEditor lit it for any note with an id
// — so it read "Auto Saved" from the moment an existing note opened, before
// anything had been typed, and stayed lit forever after. A confirmation that is
// always on screen confirms nothing; the one moment it matters (the save that
// just happened) is exactly when it looks identical to every other moment.
//
// So it appears when a save actually lands and takes itself away again. And it
// appears ONLY then: it used to light after any non-throwing IPC call, which
// included every failure — the IPC layer returned null for offline, 404, 500
// and a crashed API alike, and the chip said "Auto Saved" over all of them.
// "Not saved" is the other chip, and it STAYS until a save actually lands.
let _savedHideTimer = null;
const SAVED_VISIBLE_MS = 2000;
const unsavedChip = document.getElementById('noteUnsavedChip');
// A class, not an inline style: the fade lives in css/strip/12-notes.css
// (.notes-saved / .show), and an inline visibility would sit on top of it and
// turn the ease back into a light switch.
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

/* ── Auto-save ── */
// Titles are sent as typed (empty stays empty). Every list and viewer falls back
// to "Untitled note" for display, so the fallback lives in one kind of place —
// and the overlay's auto-title, which fires only for an EMPTY title, is not
// defeated by a literal "Untitled note" written from here.
const saver = createNoteSaver({
  create: (title, body) => window.stripAPI.createNote(title, body),
  update: (id, title, body, base) => window.stripAPI.updateNote(id, title, body, base),
  // final(): while a change is typing itself in, the text it ends on, never
  // the half-typed DOM.
  read: () => ({ title: titleInput?.value || '', body: notesHtmlToMd(editorWriter.final()) }),
  onState: (s, info) => {
    if (s === 'saved') _showSaved();
    else if (s === 'unsaved') _showUnsaved(info);
    else if (s === 'idle') _hideSaved();
  },
});

titleInput?.addEventListener('input', () => saver.markDirty());
bodyEditor?.addEventListener('input', () => saver.markDirty());
// An IME composing a word fires no input until it commits: a change drawn
// under it then would break the word. Treated as typing.
let _composing = false;
bodyEditor?.addEventListener('compositionstart', () => { _composing = true; });
bodyEditor?.addEventListener('compositionend', () => { _composing = false; });

// Leaving — the window hiding, the page being torn down — flushes. The strip
// collapsing does NOT destroy the renderer, so the debounce would fire anyway;
// this is for the paths that do: quit, sign-out, a crash of the other window.
document.addEventListener('visibilitychange', () => { if (document.hidden) saver.flush({ timeoutMs: 800 }); });
window.addEventListener('pagehide', () => saver.flush({ timeoutMs: 800 }));
// Main asks before quitting and before signing out (lib/notesFlush.js) and
// waits — capped — for the answer, so the last 700 ms of typing are not lost
// to `app.quit()`.
try {
  window.stripAPI.onNotesFlush(async ({ token } = {}) => {
    try { await saver.flush({ timeoutMs: 1200 }); } finally { try { window.stripAPI.notesFlushed(token); } catch {} }
  });
} catch {}

/* ── Notes changed elsewhere (overlay editor, AI action, wipe) ── */
// There was no such event: two surfaces could hold the same note and the
// second to save silently discarded the first's paragraph. Main now broadcasts
// every create/update/delete/wipe. If THIS editor is idle on that note, take
// the new version; if the user is mid-edit here, keep theirs — the next save
// carries a base version, the server answers 409, and the saver rebases.
//
// IDLE IS THE TEST, NOT FOCUS (2026-11-05: "it doesn't update the notes live
// in real time. I have to go back and go back to the thing and see it
// change"). It also skipped the redraw whenever the caret sat in the note,
// which is where it sits while the user speaks a command about the note
// (document.activeElement does not move when the window loses focus), and
// still took the new version's base: the next keystroke then saved the OLD
// text over the AI's on that base, and the server took it. Idle means nothing
// of the user's is unsaved, so drawing the new version loses nothing; the
// caret is put back where it was.
function _renderEditor(note) {
  editorWriter.finish();
  if (titleInput) titleInput.value = note?.title || '';
  if (bodyEditor) bodyEditor.innerHTML = note?.body ? notesMdToHtml(note.body) : '';
}

/** A version from elsewhere into the editor: what the AI wrote types itself in. */
function _showEditorChange(note, { writeOut }) {
  if (titleInput && titleInput.value !== (note.title || '')) titleInput.value = note.title || '';
  if (!bodyEditor) return;
  const html = note.body ? notesMdToHtml(note.body) : '';
  if (!editorWriter.active && bodyEditor.innerHTML === html) return;   // already on screen: the caret stays put
  editorWriter.write(html, { animate: writeOut });
}

/* ── The note on screen when a command began ──
   A command closes every panel to show its answer (ipc-handlers.js), so a
   note open in the strip went away the moment the user asked to change it,
   and they had to find it again to see the change. A command records it
   here first; when the AI then changes THAT note, it opens again where the
   user was and the change writes itself out. Back returns to the answer. */
const ON_SCREEN_MS = 2 * 60 * 1000;
let _onScreen = null;   // { id, kind: 'editor'|'viewer', at, streams }
let _streams = 0;       // answers begun (strip-stream-intent)

/**
 * A command is starting and will close every panel: remember the note in
 * front. Called from every place that closes the panels as a command begins
 * (ipc-handlers.js: a new chat main started for it, the user's message, the
 * answer's start), so whichever comes first finds the note still open.
 * `streamStart`: this is the answer beginning. The record belongs to ONE
 * command: once a second answer begins it is gone, so a later command never
 * brings back a note an earlier one closed.
 */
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
/** Nothing else is in front: the answer is (no panel, no meeting notes). The
 *  note only comes back over the conversation, never over somewhere the user
 *  went since. */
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
    // The editor holds this note whether its panel is open or a command closed it.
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

/* ── Toolbar ── */
const _toolbar = document.getElementById('noteToolbar');
_toolbar?.addEventListener('mousedown', (e) => e.preventDefault()); // keep editor selection
_toolbar?.addEventListener('click', (e) => {
  const btn = e.target.closest('.fmt-btn');
  if (!btn) return;
  const cmd = btn.dataset.cmd;
  bodyEditor?.focus();
  if (cmd === 'h1' || cmd === 'h2') {
    // Toggle: if the block is already that heading, revert to paragraph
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

/* ── Open / close ── */
export function openNoteEditor(note = null, { fromViewer = false } = {}) {
  // saver.open() snapshots and queues whatever the PREVIOUS note still had
  // pending — it reads this DOM, so it runs before the DOM is replaced. (The
  // line it replaces was a clearTimeout under a comment that said "flush".)
  // It hands back what to show: the server's copy, or a local draft newer than
  // it, left by a crash or an offline session.
  const content = saver.open(note);
  _onScreen = null;   // the user went somewhere themselves
  _cameFromViewer = fromViewer;
  _renderEditor(content);
  // Opening a note is not a save. It used to light the chip for anything with
  // an id, which is why it appeared to be permanent.
  _hideSaved();

  _showEditorPanel();
  // Focus only after the 300ms slide-in completes — focusing mid-transition
  // scrolls the strip horizontally and the offset sticks.
  setTimeout(() => {
    try { (note ? bodyEditor : titleInput)?.focus({ preventScroll: true }); } catch {}
    _resetScroll();
  }, 340);
}

/** The editor panel in front, as it is: what it shows is the caller's business. */
function _showEditorPanel() {
  _closeAllPanels();
  editorPanel?.classList.add('open');
  document.getElementById('notesBtn')?.classList.add('active'); // header button lit while editor open
  clearFadeTimer();
  _syncMinimizeBtn();
  adjustHeight();
  setTimeout(() => adjustHeight(), 80);
}

function _closeEditor({ skipFlush = false } = {}) {
  const noteId = saver.noteId();
  // Flush — and only THEN re-fetch for the viewer below, or it shows the
  // version from before the edit that was still on the wire.
  const flushed = skipFlush ? Promise.resolve() : saver.flush();
  try { bodyEditor?.blur(); titleInput?.blur(); } catch {}
  _resetScroll();
  editorPanel?.classList.remove('open');
  document.getElementById('notesBtn')?.classList.remove('active');
  if (_cameFromViewer && _viewingNote && _viewerFromChat) {
    // Viewer was opened from a chat note-card → re-open it so the next Back
    // still returns to that conversation. Re-fetch to reflect the edits.
    flushed.then(() => window.stripAPI.getNotes()).then(notes => {
      const fresh = (notes || []).find(n => String(n.id) === String(noteId));
      openNoteViewer(fresh || _viewingNote, { fromChat: true });
    }).catch(() => openNoteViewer(_viewingNote, { fromChat: true }));
  } else if (_cameFromViewer && _viewingNote) {
    // Viewer was opened from the History panel → Back lands straight in
    // History instead of the intermediate preview (no double-back). The
    // history list re-fetches on open, so the edit is reflected there.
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
  _onScreen = null;   // the user went somewhere themselves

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

/** A new version of the note the viewer shows: drawn in place, and what the AI
 *  wrote types itself in. `reopen`: a command closed the viewer; it comes back. */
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
    // Opened from a chat note-card → back returns to the conversation, not history.
    _closeAllPanels();
  } else {
    // Opened from the history panel → back returns there.
    // Lazy import avoids a static history.js ↔ notes-panel.js cycle.
    import('./history.js').then(m => m.openHistoryPanel()).catch(() => _closeAllPanels());
  }
}

/* ── Wiring ── */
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

/* ── Dictation indicator ──────────────────────────────────────────────────────
 *
 * This editor is the one people dictate into: the strip floats over whatever
 * they are working on, so it is where a note gets spoken rather than typed. It
 * was also the one surface with no listening signal — the pill's own recording
 * chrome belongs to a rung this panel replaces, so while the editor is open
 * there is nothing on screen saying the mic is live.
 *
 * The state comes from main (lib/dictationState.js), which owns the flag and
 * now broadcasts it to both windows that host a notes editor.
 */
(() => {
  const el   = document.getElementById('noteDictation');
  const bars = document.getElementById('noteDictationBars');
  if (!el) return;

  // The SAME waveform the pill runs. The pill owns the microphone and already
  // calls QMWave.drive() with its analyser while recording; any number of bar
  // rows bind to that one rms and are painted on the same frame
  // (lib/waveform.js). So this row needs no analyser, no stream and no
  // animation loop of its own, and it cannot fall out of step with the pill's
  // waveform, because it IS the pill's waveform drawn somewhere else.
  const barNodes = bars ? bars.querySelectorAll('i') : null;
  // Sized for a chip on a line of text, not the pill's 4→26px row.
  const BARS = { min: 3, span: 9 };
  const _bind   = () => { try { if (barNodes) window.QMWave?.bind(barNodes, BARS); } catch {} };
  const _unbind = () => { try { if (barNodes) window.QMWave?.unbind(barNodes); } catch {} };

  /**
   * Is this dictation going into THIS note?
   *
   * "Editor is open" was not enough. Dictation is global — it is far more often
   * aimed at some other app, with the strip sitting open behind it — and a
   * waveform pulsing on a note that is not receiving a word of it is a claim
   * about where the text is landing, made confidently and wrongly.
   *
   * Three conditions, each ruling out a real case: the editor is the panel on
   * screen; this WINDOW has focus, which it does not when the user is speaking
   * at another app; and the caret is in the title or the body, so the note is
   * genuinely the field about to receive the text.
   */
  function targetsThisNote() {
    if (!editorPanel?.classList.contains('open')) return false;
    if (!document.hasFocus()) return false;
    const a = document.activeElement;
    if (!a) return false;
    return a === titleInput || a === bodyEditor || !!bodyEditor?.contains(a);
  }

  /** `mode` is main's name for the recording (lib/dictationState.js): a
   *  COMMAND wears the pill's command blue here too (.is-command, the same rim
   *  and glow as the pill), so speaking a command over a note does not look
   *  like dictating into it. Dictation keeps the neutral chip. */
  function show(mode) {
    if (!targetsThisNote()) return;
    el.classList.toggle('is-command', mode === 'command');
    el.hidden = false;
    _bind();
  }

  /** Nothing lingers: with no label left there is no state to spell out, so the
   *  bars simply stop being there. */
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

  /* ── The transcript actually LANDS in the note ────────────────────────────
   *
   * The indicator above only says the mic is live; the words still travelled
   * the normal dictation path, which on macOS activates the frontmost app and
   * ⌘V's into it. The strip is a non-activating panel, so "frontmost app" is
   * whatever sits BEHIND the strip (the editor the user came from) — never this
   * note. Dictating into the open note pasted into VS Code, iMessage, the last
   * thing that had focus.
   *
   * So main asks us first. When it has a finished dictation and believes this
   * note is the target, it sends `dictation:insert-into-note`; we re-check that
   * the caret is genuinely still here (targetsThisNote — main's mirror can be a
   * beat stale) and, if so, insert at the caret and tell main we took it. If
   * we can't, we say so and main pastes as it always did — the text is never
   * dropped.
   *
   * Main only asks when its mirror flag is set, so it needs to know when this
   * note becomes, and stops being, the place the text would go. Every event
   * that can change targetsThisNote()'s answer — focus crossing in or out of
   * the fields, the editor opening or closing — pushes the current answer. */
  const _pushTarget = () => {
    try { window.stripAPI.setDictationTarget(targetsThisNote()); } catch {}
  };
  try {
    for (const node of [titleInput, bodyEditor]) {
      node?.addEventListener('focus', _pushTarget);
      node?.addEventListener('blur',  _pushTarget);
    }
    // hasFocus() flips with the WINDOW, not a field, so a click away that never
    // touches the fields (onto another app entirely) still has to retract.
    window.addEventListener('blur',  _pushTarget);
    window.addEventListener('focus', _pushTarget);
  } catch {}

  /** Insert `text` at the caret in whichever field holds it. Returns whether it
   *  landed — the title is a plain input, the body a contenteditable, and only
   *  execCommand keeps the paste inside the browser's own undo stack and fires
   *  the `input` event the autosave debounce listens for. */
  function _insertAtCaret(text) {
    // A change still typing itself in lands first: the words go into the
    // whole text, never into a run the typing is about to rewrite.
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
      // insertText respects the selection, is undoable, and dispatches `input`.
      const ok = document.execCommand('insertText', false, text);
      if (!ok) {
        // Older engines can refuse execCommand; fall back to a manual range so
        // the text still lands rather than being lost to the paste we skipped.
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
    // Leaving the editor takes BOTH chips with it. The saved chip now lives in
    // the header, which Settings and History share — a save landing a moment
    // before Back would otherwise carry "Auto Saved" into a panel that saved
    // nothing.
    document.getElementById('noteEditorBack')?.addEventListener('click', () => { hide(); _hideSaved(); });
  } catch {}
})();
