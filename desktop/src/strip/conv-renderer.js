/* ══ CONV RENDERER ══ */
import { conversation, streamText, CFG, modelDisplayLabel, getResolvedModel, getStatusLabel } from './state.js';
import { buildCreditsOutCard } from '../shared/credits-out.js';
import { isWriteStep, DEFAULT_TAIL } from '../shared/step-trail.js';
import { createRunCard, buildConfirmRow, isShowableLabel } from '../shared/run-card.js';
import { convThread, _streamingBubbleEl, setStreamingBubbleEl, _streamingThinkRowEl, setStreamingThinkRowEl, _firstChunkReceived, setFirstChunkReceived, _hideThinking, setConvScrollTop } from './elements.js';
import { adjustHeight } from './fade.js';
import { makeSpeakBtn, speak, ttsStreamReset, ttsStreamFeed, ttsStreamFlush } from './tts.js';
import { renderMarkdown, renderReply } from '../shared/markdown.js';
import { openImageLightbox, buildImageGrid } from '../shared/image-lightbox.js';
import { renderCitations } from '../shared/citations.js';
import { parseUtcInstant } from '../shared/message-time.js';
import { stripControlBlocks, normalizeControlMarkers } from '../shared/control-blocks.js';
import { hasDraft, stripDraftMarkers, emailWithoutBlock } from '../shared/drafts.js';
import { noteCardSummary, addedPreviewHtml, fillNoteTitle, withPreview } from '../shared/note-card.js';
import { actionCard, cardButton, setCardSub, setButton, busyCard, renderDiff, parseFileMeta } from '../shared/action-cards.js';
import { addDriveButton } from '../shared/drive-save.js';
import { glyphHTML, setGlyph } from '../shared/status-line.js';
import { taskBlocks } from '../shared/tasks.js';
import { taskCard, taskFailedCard } from '../shared/task-card.js';

// Shared renderer, re-exported under the historical name for the strip modules
// (run-command.js, notes-panel.js) that import _renderMarkdown from here.
export const _renderMarkdown = renderMarkdown;
// An AI reply's own renderer: a new email the model wrote without its block is
// a card too (shared/markdown.js renderReply). Notes keep _renderMarkdown.
const _renderReply = renderReply;

// Escape text destined for innerHTML. Used for any value that can originate from
// the AI's output (reminder titles, file names in [REMINDER]/[FILE] blocks),
// which can be steered by prompt-injection in screen/email/web content the model
// reads. _renderMarkdown does its own escaping; this is for raw template literals.
function _escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ── Note action blocks ([NOTE_CREATE]/[NOTE_UPDATE]/[NOTE_DELETE]) ────── */
const NOTE_BLOCK_RE = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/;
const NOTE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

function _stripNoteBlocks(text) {
  return text.replace(/\[NOTE_(CREATE|UPDATE|DELETE)\][\s\S]*?\[\/NOTE_\1\]/g, '').trim();
}

/* ── Rule action blocks ([RULE_SUGGEST]/[RULE_CREATE]/[RULE_UPDATE]/[RULE_DELETE]) ── */
// Just the opener — models routinely FORGET the [/RULE_*] closer, so anything
// that relies on the paired form silently misses those blocks and the raw JSON
// leaks into the chat. Use this to DETECT a rule block; use _extractRuleBlocks to
// parse + strip it whether or not a closer is present.
const RULE_OPEN_RE = /\[RULE_(SUGGEST|CREATE|UPDATE|DELETE)\]/;
const RULE_BLOCK_RE = RULE_OPEN_RE;
const RULE_LABELS = { SUGGEST: 'Suggested rule', CREATE: 'Rule created', UPDATE: 'Rule updated', DELETE: 'Rule deleted' };
const RULE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`;

// Parse + remove every [RULE_*] block, tolerating a MISSING [/RULE_*] closer and
// trailing junk (walks balanced, string-aware braces from the block's '{'), then
// scrubs any bare marker. Returns the cleaned text and the parsed rule specs.
function _extractRuleBlocks(text) {
  const src = String(text || '');
  const rules = [];
  let out = '', i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    const mm = rest.match(RULE_OPEN_RE);
    if (!mm) { out += rest; break; }
    const idx = i + mm.index;
    out += src.slice(i, idx);
    const action = mm[1];
    const j = src.indexOf('{', idx);
    if (j === -1) { i = idx + mm[0].length; continue; }
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let k = j; k < src.length; k++) {
      const ch = src[k];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
    }
    if (end === -1) { try { rules.push({ action, data: JSON.parse(src.slice(j)) }); } catch {} break; }
    try { rules.push({ action, data: JSON.parse(src.slice(j, end + 1)) }); } catch {}
    let after = end + 1;
    const close = src.slice(after).match(new RegExp('^[\\s\\}]*\\[\\/RULE_' + action + '\\]'));
    if (close) after += close[0].length;
    i = after;
  }
  out = out.replace(/\[\/?RULE_(SUGGEST|CREATE|UPDATE|DELETE)\]/g, '');
  return { text: out.trim(), rules };
}

function _stripRuleBlocks(text) {
  return _extractRuleBlocks(text).text;
}

/* ── Image showcase block ([IMAGES]{"query":"…"}) — grid renders via a separate
   'images' event; the marker itself must never appear in the answer text. ── */
function _stripImageBlocks(text) {
  return text.replace(/\[IMAGES\][\s\S]*?\[\/IMAGES\]/g, '').trim();
}

// Remove [FILE]{…} blocks whether or not a [/FILE] closer is present, and return
// the first parsed spec. Models routinely forget [/FILE], emit the block twice,
// or trail prose after it — a plain /\[FILE\][\s\S]*?\[\/FILE\]/ misses all of
// those and the raw JSON leaks into the chat. This walks balanced, string-aware
// braces from the first [FILE], strips every such block, and keeps trailing prose.
export function extractFileBlocks(text) {
  if (!text || text.indexOf('[FILE]') === -1) return { text, spec: null };
  let spec = null, out = '', i = 0;
  while (i < text.length) {
    const idx = text.indexOf('[FILE]', i);
    if (idx === -1) { out += text.slice(i); break; }
    out += text.slice(i, idx);                       // prose before this block
    const j = text.indexOf('{', idx);
    const closerIdx = text.indexOf('[/FILE]', idx);  // may be -1 (model forgot it)
    const nextFile = text.indexOf('[FILE]', idx + 6);

    // No JSON object at all → strip the marker region to the closer / next block / end.
    if (j === -1) {
      i = closerIdx !== -1 ? closerIdx + 7 : (nextFile !== -1 ? nextFile : text.length);
      continue;
    }

    // Walk string-aware balanced braces from the first '{'.
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let k = j; k < text.length; k++) {
      const ch = text[k];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
    }

    // CRITICAL: only trust the brace-walk if the slice actually PARSES. A model
    // that puts an unescaped quote inside a body string (common in long presenter
    // notes) desyncs the string tracking → a premature '}' → the JSON TAIL after it
    // used to leak into the chat as raw text. When the walk is unreliable, fall
    // back to the [/FILE] closer, else the next [FILE], else end-of-message — so a
    // broken block is always fully removed, never partially. (The download card
    // still renders: finalize prefers the server's file_ready bytes over this spec.)
    let parsed = null;
    if (end !== -1) { try { parsed = JSON.parse(text.slice(j, end + 1)); } catch {} }
    if (parsed) {
      if (!spec) spec = parsed;
      let after = end + 1;
      // Swallow junk between the JSON and the closer — a stray '}' ("}}[/FILE]"),
      // whitespace, newlines — plus the [/FILE] tag itself.
      const close = text.slice(after).match(/^[\s\}]*\[\/FILE\]/);
      if (close) after += close[0].length;
      i = after;
    } else {
      // Unreliable walk → strip the whole region so nothing leaks; best-effort spec.
      const regionEnd = closerIdx !== -1 ? closerIdx : (nextFile !== -1 ? nextFile : text.length);
      if (!spec) { try { spec = JSON.parse(text.slice(j, regionEnd)); } catch {} }
      i = closerIdx !== -1 ? closerIdx + 7 : regionEnd;
    }
  }
  // Belt-and-suspenders: no bare action marker should ever survive into prose.
  out = out.replace(/\[\/?FILE\]/g, '');
  return { text: out, spec };
}

// Build the ONE download card used everywhere (live finalize, file_ready upgrade,
// and history re-render). `file` may carry ready bytes ({filename, base64, size})
// from the server's file_ready event — preferred, so Download saves instantly —
// or just a {spec} to regenerate on click when bytes aren't in hand (history).
const _DL_ICON = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
const _CHECK_ICON = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
const _FILE_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
function _fileCardMeta(file) {
  const fname = file.filename || (file.spec && file.spec.filename) || `file.${(file.spec && file.spec.type) || 'txt'}`;
  const ext = (fname.split('.').pop() || '').toUpperCase();
  const sizeStr = file.size
    ? (file.size < 1048576 ? `${Math.round(file.size / 1024)} KB` : `${(file.size / 1048576).toFixed(1)} MB`)
    : '';
  return { fname, ext, sizeStr };
}

export function buildFileCard(file) {
  const { fname, ext, sizeStr } = _fileCardMeta(file);
  // Action-card design (qmac-*): neutral tile + green "done" badge.
  const card = actionCard({ kind: 'file', badge: 'done', icon: _FILE_ICON, title: fname, sub: [ext, sizeStr] });
  // The card holds a LIVE reference to its file. onFileReady can swap in the real
  // bytes later (upgradeFileCard) — the download reads card._file at click time,
  // so a cross-channel race (finalize before file_ready) can't strand a card on
  // the regenerate path, which for an image PDF produces an image-less file.
  card._file = file;
  card.dataset.fileCard = '1';
  const btn = cardButton({ label: 'Download', icon: _DL_ICON });
  card.querySelector('.qmac-cact').appendChild(btn);
  btn.addEventListener('click', async () => {
    if (btn.dataset.savedPath) { window.stripAPI.showInFolder(btn.dataset.savedPath); return; }
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      const f = card._file || {};
      let filename = f.filename || (f.spec && f.spec.filename) || fname;
      let base64 = f.base64;
      // Only regenerate when we have NO bytes (e.g. a history card). Regeneration
      // can't reproduce embedded images (the spec has none), so bytes always win.
      if (!base64 && f.spec) {
        const result = await window.stripAPI.regenFile(f.spec);
        if (!result || !result.success) throw new Error('regen failed');
        filename = result.filename; base64 = result.base64;
      }
      if (!base64) throw new Error('no file bytes');
      const r = await window.stripAPI.downloadFile(filename, base64);
      btn.disabled = false;
      if (r?.path) {
        btn.dataset.savedPath = r.path;
        setButton(btn, { label: 'Saved to Downloads', icon: _CHECK_ICON, variant: 'done' });
      } else {
        setButton(btn, { label: 'Download', icon: _DL_ICON });
        if (r?.error && r.error !== 'canceled') { try { window._qm_showError?.('Couldn’t save file: ' + r.error); } catch {} }
      }
    } catch (e) {
      btn.disabled = false; setButton(btn, { label: 'Download', icon: _DL_ICON });
      try { window._qm_showError?.('Couldn’t save file'); } catch {}
    }
  });
  // Save to Drive — reads the same live file reference Download does.
  card._driveFile = file;
  addDriveButton(card, window.stripAPI, (msg) => { try { window._qm_showError?.(msg); } catch {} });
  return card;
}

// Swap the real server bytes into an already-rendered card (handles file_ready
// arriving AFTER finalize already drew a spec-only placeholder).
export function upgradeFileCard(card, file) {
  if (!card || !file) return;
  card._file = file;
  card._driveFile = file;
  const { ext, sizeStr } = _fileCardMeta(file);
  setCardSub(card, [ext, sizeStr]);
}

// Action-block markers ([FILE]/[NOTE_…]/[REMINDER]) must NEVER appear in the
// streamed text — not even momentarily. The word queue is append-only, so once a
// partial marker like "[FIL" (before its closing "]") is rendered it can't be
// retracted. This hides complete blocks, an opened-but-unclosed block, AND any
// trailing partial marker prefix, so the raw markers never leak on screen.
const _MARKER_KEYWORDS = [
  'FILE', '/FILE', 'REMINDER', '/REMINDER', 'IMAGES', '/IMAGES',
  'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  '/NOTE_CREATE', '/NOTE_UPDATE', '/NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE',
  '/RULE_SUGGEST', '/RULE_CREATE', '/RULE_UPDATE', '/RULE_DELETE',
  'TASK', '/TASK', 'TASK_STOP', '/TASK_STOP', 'TASK_UPDATE', '/TASK_UPDATE',
  // A draft's markers (ADR 0039) render as a card once whole; half-typed
  // ("[DRA") they would flash as text for a tick.
  'DRAFT', '/DRAFT',
];

// Matches a *complete* marker-opening token (not bare '[', so normal prose,
// citations like "[1]", and code like "arr[0]" never match). Used to decide
// whether a stream needs the (expensive) marker-stripping pass at all.
// Also matches the markdown-escaped forms (\[REMINDER, NOTE\_CREATE, ACTION\_JSON),
// which shared/control-blocks.js normalizeControlMarkers turns back into markers.
const _MARKER_OPEN_RE = /\\?\[\\?\/?(?:FILE|REMINDER|IMAGES|NOTE\\?_(?:CREATE|UPDATE|DELETE)|RULE\\?_(?:SUGGEST|CREATE|UPDATE|DELETE)|TASK(?:\\?_(?:STOP|UPDATE))?|DRAFT)|ACTION\\?_JSON|\[D(?:R(?:A(?:F(?:T)?)?)?)?$/;
// Per-stream: have we seen an action marker yet, and how far has new-text scanning
// reached. While false, display text == raw text — no per-chunk regex at all.
let _streamHasMarker = false;
let _streamMarkerScanFrom = 0;
function _hideStreamingMarkers(text) {
  if (!text) return text;
  // 0. Defensive: strip a leaked first-line header (INTENT:… PASTE:… IMAGES:…).
  //    The server normally removes it, but a header-only model response (no body)
  //    can slip the raw line through — it must never render as answer text.
  let t = text.replace(/^\s*INTENT:\s*[a-z_]+\b[^\n]*(?:\n|$)/i, '');
  // 1. Remove fully-formed blocks — shared/control-blocks.js owns the list, so
  //    this surface and the history viewer cannot drift apart again.
  t = stripControlBlocks(t);
  // 2. An opening/closing tag whose pair hasn't streamed yet → cut from it
  //    (also drops any '[' inside the block's JSON payload).
  const openIdx = t.search(/\[(?:\/?FILE|\/?REMINDER|\/?IMAGES|\/?NOTE_(?:CREATE|UPDATE|DELETE)|\/?RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|\/?TASK(?:_STOP|_UPDATE)?)\]/);
  if (openIdx !== -1) t = t.slice(0, openIdx);
  // Same for a half-streamed ACTION_JSON: the closing brace has not arrived, so
  // the line above cannot match it yet. Cut from the marker and let the rest of
  // the stream fill in behind it.
  const actIdx = t.search(/\bACTION_JSON\s*:?/);
  if (actIdx !== -1) t = t.slice(0, actIdx);
  // 3. A trailing PARTIAL marker (no ']' yet): "[", "[FIL", "[NOTE_CRE", "[FILE{…".
  const lastOpen = t.lastIndexOf('[');
  if (lastOpen !== -1 && !t.slice(lastOpen).includes(']')) {
    const partial = t.slice(lastOpen + 1).replace(/\\/g, '');
    if (_MARKER_KEYWORDS.some(k => k.startsWith(partial) || partial.startsWith(k))) {
      t = t.slice(0, lastOpen);
    }
  }
  // An escaped marker ("\\[REMINDER") leaves its backslash behind the cut.
  return t.replace(/\\+$/, '');
}

const NOTE_BADGE = { CREATE: 'done', UPDATE: 'edit', DELETE: null };
function _buildNoteCard(action, data) {
  // The note's title, what changed, and the added lines (src/shared/note-card.js),
  // from the block itself, so a chat reopened from history shows the same card.
  const s = noteCardSummary(action, data);
  // Violet note tile (CREATE=check, UPDATE=pencil); DELETE drains to "gone".
  const card = actionCard({
    kind: action === 'DELETE' ? 'gone' : 'note',
    badge: NOTE_BADGE[action],
    icon: NOTE_ICON_SVG,
    title: s.title || 'Note',
    sub: [s.sub],
  });
  withPreview(card, addedPreviewHtml(s.added));
  // Tag so the post-stream note-action event (which carries the real note id +
  // body) can find this card — CREATE/UPDATE become clickable, DELETE gets Undo.
  card.dataset.noteAction = action;
  const id = data && data.id != null ? String(data.id) : '';
  if (id && action !== 'DELETE') {
    // A reopened chat never gets that event: open the note by the block's id.
    card.classList.add('qmac-clickable');
    card.title = 'Open note';
    card.addEventListener('click', async () => {
      if (card.dataset.noteId) return;   // wired by the live event: it opens the note
      let list = [];
      try { const r = await window.stripAPI.getNotes(); list = Array.isArray(r) ? r : (r && r.notes) || []; } catch {}
      const note = list.find((n) => n && String(n.id) === id);
      if (note) import('./notes-panel.js').then((m) => m.openNoteViewer(note, { fromChat: true })).catch(() => {});
    });
    if (!s.title && window.stripAPI?.getNotes) fillNoteTitle(card, id, () => window.stripAPI.getNotes()).catch(() => {});
  }
  return card;
}

// Replace a simple note-UPDATE card with an expanded card showing the +/- diff
// and an Undo (revert to the prior body). Falls back to a plain clickable card
// if the server didn't send prev_body (older build).
function _wireNoteUpdateDiff(card, note) {
  if (!card || !note || note.id == null) return;
  if (note.prev_body == null) { _wireNoteCard(card, note); return; }
  const diffHtml = renderDiff(note.prev_body || '', note.body || '');
  const ex = document.createElement('div');
  ex.className = 'qmac-card qmac-col qmac-clickable';
  ex.dataset.noteId = note.id;
  ex.title = 'Open note';
  ex.innerHTML =
    `<div class="qmac-crow"><span class="qmac-tile qmac-note qmac-edit">${NOTE_ICON_SVG}</span>` +
      `<div class="qmac-cbody"><span class="qmac-ctitle">${_escHtml(note.title || 'Note')}</span>` +
        `<span class="qmac-csub">${_escHtml(noteCardSummary('UPDATE', note).sub)}</span></div></div>` +
    (diffHtml ? `<div class="qmac-cdet">${diffHtml}</div>` : '') +
    `<div class="qmac-foot"></div>`;
  ex.addEventListener('click', () => {
    import('./notes-panel.js').then(m => m.openNoteViewer(note, { fromChat: true })).catch(() => {});
  });
  const undoBtn = cardButton({ label: 'Undo', variant: 'gh' });
  ex.querySelector('.qmac-foot').appendChild(undoBtn);
  undoBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    undoBtn.disabled = true; undoBtn.textContent = 'Restoring…';
    try {
      // No base version on purpose: undo overwrites whatever is there now.
      const r = await window.stripAPI.updateNote(note.id, note.title || 'Note', note.prev_body || '');
      if (!r || r.ok === false) throw new Error((r && r.error) || 'not saved');
      undoBtn.textContent = 'Restored';
    } catch { undoBtn.disabled = false; undoBtn.textContent = 'Undo'; }
  });
  card.replaceWith(ex);
}

// Wire an Undo action on a deleted-note card. The note is already hard-deleted,
// so Undo re-creates it (new id) from the title+body the delete event carried.
function _wireNoteUndo(card, note) {
  if (!card || !note || note.id == null) return;
  card.dataset.noteId = note.id;
  const titleEl = card.querySelector('.qmac-ctitle');
  if (titleEl && note.title) titleEl.textContent = note.title;
  const cact = card.querySelector('.qmac-cact');
  if (!cact || cact.querySelector('[data-undo]')) return;
  const btn = cardButton({ label: 'Undo', variant: 'gh' });
  btn.dataset.undo = '1';
  cact.appendChild(btn);
  btn.addEventListener('click', async () => {
    btn.disabled = true; btn.textContent = 'Restoring…';
    try {
      const r = await window.stripAPI.createNote(note.title || 'Note', note.body || '');
      if (!r || r.ok === false) throw new Error((r && r.error) || 'not saved');
      card.replaceWith(actionCard({ kind: 'note', badge: 'done', icon: NOTE_ICON_SVG, title: note.title || 'Note', sub: ['Note restored'] }));
    } catch { btn.disabled = false; btn.textContent = 'Undo'; }
  });
}

// Post-stream, the server reports each note action with the real id + full
// content via "strip-note-action". That event can arrive EITHER before or after
// the card is appended to the DOM (the card is built when the word queue finishes
// draining, which may lag the event). So we queue events and reconcile against
// unbound cards from both sides — fixing the update card that previously never
// got wired because its event landed before the card existed.
const _pendingNoteActions = [];

function _noteActionTag(action) {
  return action === 'note_updated' ? 'UPDATE' : action === 'note_deleted' ? 'DELETE' : 'CREATE';
}

// Wire a built card to open the note IN THE STRIP (not the overlay). The event
// already carries the full, up-to-date note row, so the viewer needs no fetch.
function _wireNoteCard(card, note) {
  if (!card || !note || note.id == null) return;
  card.dataset.noteId = note.id;
  card._note = note;
  card.classList.add('qmac-clickable');
  card.title = 'Open note';
  card.addEventListener('click', () => {
    import('./notes-panel.js').then(m => m.openNoteViewer(card._note, { fromChat: true })).catch(() => {});
  });
}

// Match queued note-action events to unbound cards of the same action type.
// Events that find no card yet stay queued until the card is built (then this is
// called again from the card-append paths).
function _reconcileNoteActions() {
  for (let i = 0; i < _pendingNoteActions.length; ) {
    const { action, note } = _pendingNoteActions[i];
    const tag = _noteActionTag(action);
    if (!note || note.id == null) { _pendingNoteActions.splice(i, 1); continue; }
    const cards = document.querySelectorAll(`.qmac-card[data-note-action="${tag}"]:not([data-note-id])`);
    if (cards.length) {
      const card = cards[cards.length - 1];
      if (tag === 'DELETE') _wireNoteUndo(card, note);
      else if (tag === 'UPDATE') _wireNoteUpdateDiff(card, note);
      else _wireNoteCard(card, note);
      _pendingNoteActions.splice(i, 1);
    } else {
      i++;
    }
  }
}

try {
  window.stripAPI.onNoteAction(({ action, note }) => {
    _pendingNoteActions.push({ action, note });
    _reconcileNoteActions();
  });
} catch {}

function _appendNoteCards(fullText, container) {
  const re = new RegExp(NOTE_BLOCK_RE.source, 'g');
  let m;
  while ((m = re.exec(fullText)) !== null) {
    let data = null;
    try { data = JSON.parse(m[2]); } catch {}
    container.appendChild(_buildNoteCard(m[1], data));
  }
}

function _ruleUid() { return 'rule_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// Persist a suggested rule into settings.writingRules — the same data the
// Styles & Rules tab itself reads/writes (saveSettings syncs to the server,
// which busts the AI's rules cache). Returns the saved rule object.
async function _saveSuggestedRule(name, instructions, appScope) {
  const settings = await window.stripAPI.getSettings().catch(() => ({}));
  const existing = Array.isArray(settings && settings.writingRules) ? settings.writingRules : [];
  const rule = { id: _ruleUid(), name, instructions, appScope: appScope || null, addedAt: Date.now() };
  await window.stripAPI.saveSettings({ writingRules: [rule, ...existing] });
  return rule;
}

// "Only on Slack" style badge text for a scoped rule, blank for a global one.
function _ruleScopeLabel(appScope) {
  if (!appScope) return '';
  const label = String(appScope).charAt(0).toUpperCase() + String(appScope).slice(1);
  return ` · only on ${_escHtml(label)}`;
}

// RULE_CREATE/UPDATE/DELETE (unlike SUGGEST) are executed directly on the
// server — they write user_settings.writingRules in Postgres but never touch
// this desktop's LOCAL settings store, so the Styles & Rules tab (which reads
// the local store) wouldn't see the change until the next cloud settings pull
// (e.g. on window focus). Patch the local copy the moment the event arrives so
// it's already correct by the time a click can navigate there.
async function _syncRuleActionToLocalSettings(action, rule) {
  if (!rule || rule.id == null) return;
  try {
    const settings = await window.stripAPI.getSettings().catch(() => ({}));
    const rules = Array.isArray(settings && settings.writingRules) ? settings.writingRules.slice() : [];
    const idx = rules.findIndex(r => r && r.id === rule.id);
    if (action === 'rule_deleted') {
      if (idx !== -1) { rules.splice(idx, 1); await window.stripAPI.saveSettings({ writingRules: rules }); }
    } else {
      if (idx !== -1) rules[idx] = rule; else rules.unshift(rule);
      await window.stripAPI.saveSettings({ writingRules: rules });
    }
  } catch {}
}

// Builds a chat card for a rule action. SUGGEST never persists anything on its
// own — it renders Save/Dismiss buttons, and only the Save click writes the
// rule (mirrors how the Styles & Rules tab itself saves a rule). CREATE/UPDATE/
// DELETE reuse the reminder-card layout with a rule modifier, same as notes.
// Plain "only on <App>" scope part for a card's meta line (no leading dot — the
// action card renders the dot separator between meta parts itself).
function _ruleScopeName(appScope) {
  if (!appScope) return '';
  return `only on ${String(appScope).charAt(0).toUpperCase()}${String(appScope).slice(1)}`;
}

function _buildRuleCard(action, data) {
  const name = (data && data.name) || 'Rule';

  if (action === 'SUGGEST') {
    const instructions = (data && data.instructions) || '';
    const appScope = (data && data.appScope) || null;
    // Expanded (.col) card: header row + rule preview + Dismiss/Save footer.
    const card = document.createElement('div');
    card.className = 'qmac-card qmac-col';
    card.innerHTML =
      `<div class="qmac-crow"><span class="qmac-tile qmac-rule">${RULE_ICON_SVG}</span>` +
        `<div class="qmac-cbody"><span class="qmac-ctitle">${_escHtml(name)}</span>` +
          `<span class="qmac-csub">Suggested rule${_ruleScopeLabel(appScope)}</span></div></div>` +
      (instructions ? `<div class="qmac-cdet"><div class="qmac-fld"><span class="qmac-flab">Rule</span><span class="qmac-fval">${_escHtml(instructions)}</span></div></div>` : '') +
      `<div class="qmac-foot"></div>`;
    const foot = card.querySelector('.qmac-foot');
    const dismissBtn = cardButton({ label: 'Dismiss', variant: 'gh' });
    const saveBtn = cardButton({ label: 'Save', variant: 'pri' });
    foot.appendChild(dismissBtn);
    foot.appendChild(saveBtn);
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true; dismissBtn.disabled = true; saveBtn.textContent = 'Saving…';
      try {
        await _saveSuggestedRule(name, instructions, appScope);
        // Collapse to a simple saved card that opens Styles & Rules on click.
        const scope = _ruleScopeName(appScope);
        const saved = actionCard({ kind: 'rule', badge: 'done', icon: RULE_ICON_SVG, title: name, sub: scope ? ['Rule saved', scope] : ['Rule saved'] });
        _wireRuleCard(saved);
        card.replaceWith(saved);
      } catch {
        saveBtn.disabled = false; dismissBtn.disabled = false; saveBtn.textContent = 'Save';
      }
    });
    dismissBtn.addEventListener('click', () => {
      card.replaceWith(actionCard({ kind: 'gone', icon: RULE_ICON_SVG, title: name, sub: ['Dismissed'] }));
    });
    return card;
  }

  // CREATE/UPDATE/DELETE all navigate to the same place — Styles & Rules — so
  // they don't need the rule's real/confirmed id to be clickable (unlike a note
  // card, which needs a specific note to open). Wire it immediately: this makes
  // historical cards (reopening/resuming a past conversation, long after any
  // live rule-action event could ever arrive) clickable too, not just fresh ones.
  const scope = _ruleScopeName(data && data.appScope);
  const label = RULE_LABELS[action] || 'Rule';
  const card = actionCard({
    kind: action === 'DELETE' ? 'gone' : 'rule',
    badge: action === 'UPDATE' ? 'edit' : action === 'DELETE' ? null : 'done',
    icon: RULE_ICON_SVG,
    title: name,
    sub: scope ? [label, scope] : [label],
  });
  _wireRuleCard(card);
  return card;
}

// Wire a built card to open Styles & Rules. The strip has no Rules view of its
// own, so this asks the main process to show/focus the overlay and switch it.
function _wireRuleCard(card) {
  if (!card) return;
  card.classList.add('qmac-clickable');
  card.title = 'Open in Styles & Rules';
  card.addEventListener('click', () => {
    // Dedicated channel (not openOverlayView) — Styles & Rules has its own
    // Styles/Rules sub-tab that must be forced to Rules, not just the view.
    try { window.stripAPI.openRulesTab(); } catch {}
  });
}

try {
  window.stripAPI.onRuleAction(({ action, rule }) => {
    // rule_suggested never wrote anything server-side — the SUGGEST card is
    // self-contained (built straight from the marker text) and needs no event.
    if (action === 'rule_suggested') return;
    // Keep the local settings cache (read by the Styles & Rules tab) in sync —
    // unrelated to card click-ability, which no longer depends on this event.
    _syncRuleActionToLocalSettings(action, rule);
  });
} catch {}

function _appendRuleCards(fullText, container) {
  for (const { action, data } of _extractRuleBlocks(fullText).rules) {
    container.appendChild(_buildRuleCard(action, data));
  }
}

/* ── Reminder card ──────────────────────────────────────────────────────── */
const REMINDER_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.2V7L8.7 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// Amber reminder card with a status chip (Upcoming / Fired). Used by both the
// live finalize path and history rendering so they never drift.
function _buildReminderCard(data, { live = false } = {}) {
  const d = data || {};
  // parseUtcInstant, not new Date: remind_at is UTC, and the LIVE card is built
  // from the model's raw string, which often omits the Z. new Date() would read
  // that as local and shift the card by the user's offset (1:30 PM → 5:30 PM).
  const rTime = d.remind_at ? parseUtcInstant(d.remind_at) : null;
  const isPast = rTime && rTime.getTime() <= Date.now();
  const timeStr = rTime ? rTime.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const card = actionCard({ kind: 'rem', badge: 'done', icon: REMINDER_ICON_SVG, title: d.title || 'Reminder', sub: timeStr ? [timeStr] : [] });
  const chip = document.createElement('span');
  chip.className = 'qmac-chip ' + (isPast ? 'qmac-n' : 'qmac-a');
  chip.textContent = isPast ? 'Fired' : 'Upcoming';
  card.querySelector('.qmac-cact').appendChild(chip);
  // Live path only: mark the card so the reminder-action event (which carries the
  // row id) can attach a working Dismiss. History cards have no id source.
  if (live) card.dataset.reminderPending = '1';
  return card;
}

// Attach a Dismiss action once the reminder id arrives (reminder-action event).
function _wireReminderCard(card, reminder) {
  if (!card || !reminder || reminder.id == null) return;
  card.dataset.reminderId = reminder.id;
  const cact = card.querySelector('.qmac-cact');
  if (!cact || cact.querySelector('[data-dismiss]')) return;
  // In a run card the reminder was just made for you, so the button undoes it.
  const inRun = !!card.closest('.qmrun');
  const btn = cardButton({ label: inRun ? 'Undo' : 'Dismiss', variant: 'gh' });
  btn.dataset.dismiss = '1';
  cact.appendChild(btn);
  btn.addEventListener('click', async () => {
    btn.disabled = true; btn.textContent = inRun ? 'Undoing…' : 'Dismissing…';
    try {
      await window.stripAPI.dismissReminder(reminder.id);
      const title = reminder.title || card.querySelector('.qmac-ctitle')?.textContent || 'Reminder';
      const gone = actionCard({ kind: 'gone', icon: REMINDER_ICON_SVG, title, sub: [inRun ? 'Reminder removed' : 'Dismissed'] });
      if (inRun) gone.classList.add('qmrun-row');
      card.replaceWith(gone);
    } catch { btn.disabled = false; btn.textContent = inRun ? 'Undo' : 'Dismiss'; }
  });
}

// Queue + reconcile reminder-action events against the (possibly not-yet-built)
// reminder card — the note-card pattern, applied to reminders.
const _pendingReminderActions = [];
function _reconcileReminderActions() {
  for (let i = 0; i < _pendingReminderActions.length; ) {
    const { reminder } = _pendingReminderActions[i];
    if (!reminder || reminder.id == null) { _pendingReminderActions.splice(i, 1); continue; }
    const cards = document.querySelectorAll('.qmac-card[data-reminder-pending]:not([data-reminder-id])');
    if (cards.length) { _wireReminderCard(cards[cards.length - 1], reminder); _pendingReminderActions.splice(i, 1); }
    else { i++; }
  }
}
try {
  window.stripAPI.onReminderAction(({ reminder }) => {
    _pendingReminderActions.push({ reminder });
    _reconcileReminderActions();
  });
} catch {}

/* ── Task cards (ADR 0023) ─────────────────────────────────────────────────
   A reply that made a scheduled task shows its card. It is drawn from the
   [TASK] block (live, and on reopen) and filled in when the server's
   task_created brings the task; Open shows the task's chat in the main
   window, where its updates are. */
function _taskCardsFrom(text) {
  return taskBlocks(text).map((b) => {
    const card = taskCard(b, { state: 'pending' });
    card.dataset.taskPending = '1';
    const open = cardButton({ label: 'Open', variant: 'gh' });
    open.addEventListener('click', () => window.stripAPI.openTask({ title: b.title }));
    card.querySelector('.qmac-cact').appendChild(open);
    return card;
  });
}

function _liveTaskCard(task, state) {
  const card = taskCard(task, { state });
  if (state !== 'stopped' && task && task.id) {
    const open = cardButton({ label: 'Open', variant: 'gh' });
    open.addEventListener('click', () => window.stripAPI.openTask({ id: task.id }));
    card.querySelector('.qmac-cact').appendChild(open);
  }
  return card;
}

// task_* events can land while the answer is still being written out; the
// finalize pass rebuilds that bubble, so they wait for it (the reminder
// pattern above).
const _pendingTaskActions = [];
function _reconcileTaskActions() {
  const bubbles = document.querySelectorAll('.conv-msg-ai');
  const last = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (!last || last.classList.contains('streaming')) return;
  while (_pendingTaskActions.length) {
    const { action, task, message } = _pendingTaskActions.shift();
    if (action === 'task_failed') {
      const pending = last.querySelector('.qmac-taskcard[data-task-pending]');
      const card = taskFailedCard({ message });
      if (pending) pending.replaceWith(card); else last.appendChild(card);
      continue;
    }
    if (!task) continue;
    const state = action === 'task_created' ? 'made' : action === 'task_stopped' ? 'stopped' : 'changed';
    const title = String(task.title || '').toLowerCase();
    const pending = [...last.querySelectorAll('.qmac-taskcard[data-task-pending]')].find((c) => c.dataset.taskTitle === title)
      || (state === 'made' ? last.querySelector('.qmac-taskcard[data-task-pending]') : null);
    const card = _liveTaskCard(task, state);
    if (pending) pending.replaceWith(card); else last.appendChild(card);
  }
}
try {
  window.stripAPI.onTaskAction((data = {}) => {
    _pendingTaskActions.push(data);
    _reconcileTaskActions();
  });
} catch {}

export function detectArtifact(text) {
  if (!text || text.length < 50) return null;
  // A reply with a draft (ADR 0039) shows the message as its own card, with
  // its own Copy: a second card around the whole reply would copy the chat too.
  // So does a new email the model wrote without its block (renderReply).
  if (hasDraft(text) || emailWithoutBlock(text)) return null;
  if (/^subject\s*:/im.test(text)) return { type: 'email', label: 'Email' };
  // Only flag as "Code" if >60% of the content is inside code fences.
  // Responses that mix prose with small code blocks should render normally.
  const codeMatches = text.match(/```[\s\S]*?```/g);
  if (codeMatches) {
    const codeLen = codeMatches.reduce((sum, m) => sum + m.length, 0);
    if (codeLen / text.length > 0.6) return { type: 'code', label: 'Code' };
  }
  if (/^dear\b/im.test(text) && /\b(sincerely|regards|best regards|yours truly|warm regards|cordially)\b/im.test(text)) return { type: 'letter', label: 'Letter' };
  return null;
}

function _makeTimestamp(date) {
  const el = document.createElement('span');
  el.className = 'conv-timestamp';
  if (!date) return el; // no timestamp data — return empty element

  const d = date;
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const full = d.toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' }) + ' at ' + time;
  el.textContent = time;

  let tip = null;
  el.addEventListener('mouseenter', () => {
    tip = document.createElement('div');
    tip.className = 'conv-timestamp-tip';
    tip.textContent = full;
    document.body.appendChild(tip);
    const r = el.getBoundingClientRect();
    const tipH = tip.offsetHeight;
    // Default: show below
    let top = r.bottom + 6;
    // If it would overflow the viewport, flip above
    if (top + tipH > window.innerHeight - 8) {
      top = r.top - tipH - 6;
    }
    tip.style.left = r.left + 'px';
    tip.style.top = top + 'px';
  });
  el.addEventListener('mouseleave', () => {
    if (tip) { tip.remove(); tip = null; }
  });
  return el;
}

function _makeResponseActions(getTextFnRaw, getUserTextFn, date) {
  // The whole reply as text: a draft's markers gone, its words kept (ADR 0039).
  const getTextFn = () => stripDraftMarkers(getTextFnRaw() || '');
  const row = document.createElement('div');
  row.className = 'conv-action-row';

  row.appendChild(_makeTimestamp(date));

  const regenBtn = document.createElement('button');
  regenBtn.className = 'conv-action-btn';
  regenBtn.title = 'Regenerate response';
  regenBtn.innerHTML = '<img src="assets/icons/li_refresh-cw.svg" alt="Regenerate" style="width:14px;height:14px;">';
  regenBtn.addEventListener('click', e => {
    e.stopPropagation();
    const userText = getUserTextFn ? getUserTextFn() : '';
    if (userText) {
      const cmdInput = document.getElementById('cmdInput');
      if (cmdInput) cmdInput.textContent = userText;
      if (typeof window._qm_runCommand === 'function') window._qm_runCommand();
    }
  });
  row.appendChild(regenBtn);

  const copyBtn = document.createElement('button');
  copyBtn.className = 'conv-action-btn';
  copyBtn.title = 'Copy response';
  const iconCopy = '<img src="assets/icons/li_copy.svg" alt="Copy" style="width:14px;height:14px;">';
  const iconCheck = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>`;
  copyBtn.innerHTML = iconCopy;
  copyBtn.addEventListener('click', async e => {
    e.stopPropagation();
    try { window.stripAPI.copyToClipboard(getTextFn()); } catch { await navigator.clipboard.writeText(getTextFn()).catch(() => {}); }
    copyBtn.innerHTML = iconCheck;
    copyBtn.classList.add('copied');
    setTimeout(() => { copyBtn.innerHTML = iconCopy; copyBtn.classList.remove('copied'); }, 1500);
  });
  row.appendChild(copyBtn);

  // Speaker — read this response aloud (text-to-speech).
  row.appendChild(makeSpeakBtn(getTextFn));

  return row;
}

function _insertActionsInline(aBubble, actions) {
  let target = aBubble;
  const mdDiv = aBubble.querySelector('.conv-md');
  if (mdDiv) {
    const blocks = mdDiv.querySelectorAll('p, li, div, h1, h2, h3, h4, h5, h6, blockquote, pre');
    if (blocks.length > 0) {
      target = blocks[blocks.length - 1];
    } else {
      target = mdDiv;
    }
  }
  target.appendChild(actions);
}

// Artifact copy hands the user the code itself — the ``` fence marker lines
// are markdown plumbing and must never land in their editor.
function _artifactCopyText(text) {
  return String(text).replace(/^[ \t]*```[^\n]*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

function _makeCopyBtn(getTextFn) {
  const btn = document.createElement('button');
  btn.className = 'conv-action-btn';
  btn.title = 'Copy response';
  const iconCopy = '<img src="assets/icons/li_copy.svg" alt="Copy" style="width:14px;height:14px;">';
  const iconCheck = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>`;
  btn.innerHTML = iconCopy;
  btn.addEventListener('click', async e => {
    e.stopPropagation();
    try { window.stripAPI.copyToClipboard(getTextFn()); } catch { await navigator.clipboard.writeText(getTextFn()).catch(() => {}); }
    btn.innerHTML = iconCheck;
    btn.classList.add('copied');
    setTimeout(() => { btn.innerHTML = iconCopy; btn.classList.remove('copied'); }, 1500);
  });
  return btn;
}

// A long message you sent shows its first lines, with Show more. At full
// length it filled the strip, and the reply it was waiting on started below
// the fold with no sign anything was happening. Measured once it is on the
// page (a forced layout, once per message).
const USER_CLAMP_LINES = 6;
function _userTextEl(text) {
  const span = document.createElement('span');
  span.className = 'conv-user-text';
  span.textContent = text;
  return span;
}
function _clampLongUser(span) {
  if (!span || !span.isConnected || span._clampDone) return;
  span._clampDone = true;
  span.style.webkitLineClamp = String(USER_CLAMP_LINES);
  span.classList.add('conv-user-text--clamp');
  if (span.scrollHeight <= span.clientHeight + 2) { span.classList.remove('conv-user-text--clamp'); return; }
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'conv-user-more';
  more.textContent = 'Show more';
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = span.classList.toggle('conv-user-text--clamp') === false;
    more.textContent = open ? 'Show less' : 'Show more';
    try { adjustHeight(); } catch {}
  });
  span.after(more);
}

export function _appendCompletedExchange(userText, aiText, intent, aiTs, turnIdx, userImage, animate = false, userMsg = null, aiImages = null, aiSources = null) {
  const wrap = document.createElement('div');
  // Animate the whole exchange in only for live responses; re-renders appear instantly.
  wrap.className = animate ? 'conv-exchange conv-exchange--enter' : 'conv-exchange';
  const uBubble = document.createElement('div');
  uBubble.className = 'conv-msg-user';

  // Render chips above user text if available. Live turns come from
  // _chipsByTurn (in-memory); conversations reopened from history fall back
  // to the context label/icon PERSISTED on the message itself.
  let chips = turnIdx !== undefined ? (_chipsByTurn.get(turnIdx) || []) : [];
  if (chips.length === 0 && userMsg) {
    const _okIcon = (i) => (i && /^data:image\//.test(i)) ? i : null;
    if (Array.isArray(userMsg.ctxChips) && userMsg.ctxChips.length) {
      chips = userMsg.ctxChips.map(c => ({
        label: c.label || c.title || '',
        icon: _okIcon(c.icon),
        tooltip: c.title || c.label || '',
      })).filter(c => c.label);
    } else if (userMsg.ctxLabel) {
      chips = [{ label: userMsg.ctxLabel, icon: _okIcon(userMsg.ctxIcon), tooltip: userMsg.ctxLabel }];
    }
  }
  const chipRow = _makeChipRow(chips);
  if (chipRow) uBubble.appendChild(chipRow);

  let _userDisplay = userText;
  // Persisted UPLOADED FILE (PDF/DOCX/…) — show a file chip on reopen so the user
  // sees what they attached, instead of a raw "[File: name]" text prefix.
  if (userMsg && userMsg.attachedFile && userMsg.attachedFile.name) {
    const fchip = document.createElement('div');
    fchip.className = 'conv-uploaded-file';
    fchip.title = userMsg.attachedFile.name;
    fchip.innerHTML =
      `<span class="conv-uploaded-file__icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>` +
      `<span class="conv-uploaded-file__name">${_escHtml(userMsg.attachedFile.name)}</span>`;
    uBubble.appendChild(fchip);
    _userDisplay = (_userDisplay || '').replace(/^\[File:[^\]]+\]\s*/i, '');
  }
  // Persisted image attachment (e.g. a chat reopened from history) — show the
  // inline preview and drop the "[File: name]" text prefix since the image is shown.
  if (userImage && !chips.some(c => c.imageData)) {
    const img = document.createElement('img');
    img.className = 'conv-msg-image';
    img.src = userImage;
    img.title = 'Click to expand';
    img.onerror = () => img.remove();
    img.addEventListener('click', () => openImageLightbox(userImage));
    uBubble.appendChild(img);
    _userDisplay = (_userDisplay || '').replace(/^\[File:[^\]]+\]\s*/i, '');
  }

  uBubble.appendChild(_userTextEl(_userDisplay));
  const aBubble = document.createElement('div');
  aBubble.className = 'conv-msg-ai';

  // Strip [REMINDER] and [FILE] blocks and render cards for history.
  // ACTION_JSON goes too — conversations saved before the server started
  // stripping it still carry the raw line, and it is not prose.
  const _histRaw = normalizeControlMarkers(String(aiText || ''));   // blocks are read from this
  let _cleanAiText = stripControlBlocks(_histRaw);                   // and this is what's shown
  const _histReminderMatch = _histRaw.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
  if (_histReminderMatch) {
    _cleanAiText = _cleanAiText.replace(/\[REMINDER\][\s\S]*?\[\/REMINDER\]/g, '').trim();
    try {
      const rData = JSON.parse(_histReminderMatch[1]);
      aBubble.appendChild(_buildReminderCard(rData));
    } catch {}
  }
  const _histFile = _histRaw.indexOf('[FILE]') !== -1 ? extractFileBlocks(_histRaw) : { text: _histRaw, spec: null };
  if (_cleanAiText.indexOf('[FILE]') !== -1) _cleanAiText = extractFileBlocks(_cleanAiText).text.trim();
  if (_histFile.spec) {
    try { aBubble.appendChild(buildFileCard({ spec: _histFile.spec, filename: _histFile.spec.filename })); } catch {}
  }
  // Even if the spec failed to parse, never leave a bare marker in history prose.
  _cleanAiText = _cleanAiText.replace(/\[\/?FILE\]/g, '').trim();

  _cleanAiText = _stripImageBlocks(_cleanAiText);

  if (NOTE_BLOCK_RE.test(_histRaw)) {
    _appendNoteCards(_histRaw, aBubble);
    _reconcileNoteActions(); // wire any note-action event that arrived before this card
    _cleanAiText = _stripNoteBlocks(_cleanAiText);
  }

  if (RULE_BLOCK_RE.test(_histRaw)) {
    _appendRuleCards(_histRaw, aBubble); // each card wires its own click handler
    _cleanAiText = _stripRuleBlocks(_cleanAiText);
  }

  // A scheduled task this reply made: its card, with Open (ADR 0023).
  const _histTaskCards = _histRaw.indexOf('[TASK]') !== -1 ? _taskCardsFrom(_histRaw) : [];

  const artifact = detectArtifact(_cleanAiText);
  if (artifact) {
    aBubble.classList.add('conv-artifact');
    const hdr = document.createElement('div');
    hdr.className = 'conv-artifact-hdr';
    const lbl = document.createElement('span');
    lbl.className = 'conv-artifact-label';
    lbl.textContent = artifact.label;
    hdr.appendChild(lbl);
    hdr.appendChild(_makeCopyBtn(() => _artifactCopyText(_cleanAiText)));
    const body = document.createElement('div');
    body.className = 'conv-artifact-body';
    body.innerHTML = _renderMarkdown(_cleanAiText);
    aBubble.appendChild(hdr);
    aBubble.appendChild(body);
  } else {
    if (intent && intent !== 'general') {
      const badge = document.createElement('div');
      badge.className = 'conv-intent-badge';
      badge.textContent = intent.replace(/_/g,' ').toUpperCase();
      aBubble.appendChild(badge);
    }
    const txt = document.createElement('div');
    txt.className = 'conv-md';
    txt.innerHTML = _renderReply(_cleanAiText);
    // Only fade words in for a freshly-arrived (live) response. Re-renders —
    // opening a chat from history, hiding/showing the strip, or rendering prior
    // exchanges — pass animate=false so finished text appears instantly, fully
    // revealed, instead of replaying the streaming animation every time.
    // (word-by-word fade-in removed — text renders instantly)
    aBubble.appendChild(txt);
    aBubble.appendChild(_makeResponseActions(() => _cleanAiText, () => userText, aiTs ? new Date(aiTs) : undefined));
  }

  // Persisted photo grid (chat reopened from history) — images above the text,
  // same as the live render. Clicking opens the shared gallery lightbox.
  if (Array.isArray(aiImages) && aiImages.length) {
    aBubble.insertBefore(buildImageGrid(aiImages), aBubble.firstChild);
  }

  // Persisted web-search sources. Inline chips at the end of the point each one
  // backs — there is no source list, because the favicon IS the attribution.
  // With no sources too: a bare-domain link is a chip either way.
  try { renderCitations(aBubble, Array.isArray(aiSources) ? aiSources : []); } catch { /* never break a replay */ }
  for (const c of _histTaskCards) aBubble.appendChild(c);

  wrap.appendChild(uBubble);
  wrap.appendChild(aBubble);
  convThread.appendChild(wrap);
  _clampLongUser(wrap.querySelector('.conv-user-text'));
}

export function renderConvThread() {
  convThread.innerHTML = '';
  setStreamingBubbleEl(null);
  for (let i = 0; i < conversation.length; i++) {
    if (conversation[i].role === 'user' && conversation[i + 1]?.role === 'assistant') {
      _appendCompletedExchange(conversation[i].content, conversation[i + 1].content, null, conversation[i + 1].ts, i / 2, conversation[i].image, false, conversation[i], conversation[i + 1].images, conversation[i + 1].sources);
      i++; // skip the assistant message we just rendered
    }
  }
  // A QuickMind Assistant run's card goes back under its request (see reattachAssistantRun).
  try { window._qm_reattachAssistantRun && window._qm_reattachAssistantRun(); } catch { /* no run */ }
  _scrollToLast();
  adjustHeight();
  // adjustHeight() resizes the window, which changes what "at the bottom" means.
  // Re-check the jump-to-bottom button once that settles so it doesn't linger
  // over a conversation that now fully fits.
  try { requestAnimationFrame(() => { try { _updateScrollBtn(); } catch {} }); } catch {}
}

export function beginStreamingBubble(userText, messageChips) {
  _hideThinking();
  setFirstChunkReceived(false);
  // Drop any previous turn's file so THIS response's card comes only from THIS
  // turn's file_ready (finalize reads window._qm_lastFileReady).
  window._qm_lastFileReady = null;
  // Same for web-search sources — a stale stash must never attach to this turn.
  window._qm_lastSources = null;
  // And the out-of-credits note: it belongs to the turn whose stream sent it.
  window._qm_premiumExhausted = null;
  // A new turn starts with no run card (ADR 0018): one appears with the first
  // step, or the first thing the answer makes.
  _run = null; _runMarks = {}; _fileMetaKey = '';
  // Pause the title→tooltip observer for the duration of the stream — otherwise it
  // fires on every appended word node (see strip-init.js). Resumed on finalize.
  try { window._qm_pauseTitleObserver && window._qm_pauseTitleObserver(); } catch {}

  // Store chips keyed by current turn index
  const turnIdx = Math.floor(conversation.length / 2);
  if (messageChips && messageChips.length > 0) {
    _chipsByTurn.set(turnIdx, messageChips);
  }

  const wrap = document.createElement('div');
  wrap.className = 'conv-exchange conv-exchange--enter';
  if (userText) {
    const uBubble = document.createElement('div');
    uBubble.className = 'conv-msg-user';
    const chipRow = _makeChipRow(messageChips);
    if (chipRow) uBubble.appendChild(chipRow);
    uBubble.appendChild(_userTextEl(userText));
    wrap.appendChild(uBubble);
  }
  const thinkRow = document.createElement('div');
  thinkRow.className = 'conv-think-row';
  const _initLabel = getResolvedModel() ? `Using ${getResolvedModel()}\u2026` : (getStatusLabel() || 'Thinking\u2026');
  // Phase glyph + shimmering label. The glyph starts on the "thinking" pulse and
  // is refined live as the server narrates each phase (see _applyStatus in
  // ipc-handlers.js); if a model is already resolved, swap straight to its mark.
  thinkRow.innerHTML = `${glyphHTML('thinking')}<span class="conv-think-label qms-sh">${_initLabel}</span>`;
  if (getResolvedModel()) setGlyph(thinkRow.querySelector('.qms-glyph'), { phase: 'model', model: getResolvedModel() });
  wrap.appendChild(thinkRow);

  // No skeleton bars under it. The status line already says what is
  // happening; four grey bars that never turn into anything just read as
  // "loading" twice, and pushed the line itself toward the fold.

  const thinkTimer = setTimeout(() => {
    if (_streamingThinkRowEl === thinkRow) {
      const lbl = thinkRow.querySelector('.conv-think-label');
      if (lbl) lbl.textContent = getResolvedModel() ? `Using ${getResolvedModel()}\u2026` : (getStatusLabel() || modelDisplayLabel());
      if (getResolvedModel()) setGlyph(thinkRow.querySelector('.qms-glyph'), { phase: 'model', model: getResolvedModel() });
    }
  }, 1800);
  thinkRow._timer = thinkTimer;

  const aBubble = document.createElement('div');
  aBubble.className = 'conv-msg-ai conv-md streaming';
  wrap.appendChild(aBubble);
  convThread.appendChild(wrap);
  _clampLongUser(wrap.querySelector('.conv-user-text'));
  setStreamingBubbleEl(aBubble);
  setStreamingThinkRowEl(thinkRow);
  _serverStreaming = true;

  // AI Voice mode — start a fresh streaming-TTS run for this response.
  if (CFG.aiVoiceMode) ttsStreamReset();

  // Pin this exchange to viewport top synchronously (no RAF/IPC can race).
  _pinToTop(wrap);
}

/**
 * THE REST OF AN ANSWER, IN THE SAME BUBBLE (2026-11-09).
 *
 * An answer that reached its length limit gets a Continue (shared/cut-notice.js),
 * and the rest streams into the answer it finishes, not a bubble of its own: a
 * list, table or code block that spans the cut then renders as one, and Copy
 * copies all of it. This reopens a finished bubble for streaming: what it
 * showed is put back as the stream's starting text (only the new words animate),
 * and finalize renders the whole once the rest is in. The caller sets
 * streamText to `priorText` first. Returns false when there is nothing to reopen.
 */
export function resumeStreamingBubble(bubbleEl, priorText, { sources = null } = {}) {
  if (!bubbleEl || !bubbleEl.isConnected || _serverStreaming) return false;
  const prior = String(priorText || '');
  _hideThinking();
  // This stream's own stash, as at a new turn; the first half's web sources go
  // back in, or the final render would lose their chips.
  window._qm_lastFileReady = null;
  window._qm_lastSources = Array.isArray(sources) && sources.length ? sources : null;
  window._qm_premiumExhausted = null;
  // The answer's run card (and what it announced) stays this turn's: the final
  // render draws the whole answer's cards again, and run-card attach() puts
  // each in its own row, so a first-half card is replaced, never doubled.
  try { window._qm_pauseTitleObserver && window._qm_pauseTitleObserver(); } catch {}

  bubbleEl._qmResumed = true;
  bubbleEl._qmPrior = prior;
  // The cards the first half made (a note, a reminder) stay where they are:
  // the final render draws cards only for what the rest adds (_qmCardsFrom),
  // so none is drawn twice. The text, its badge, the action row and the cut
  // card go; the text comes back as the stream's start.
  bubbleEl._qmCardsFrom = normalizeControlMarkers(prior).length;
  for (const el of [...bubbleEl.children]) {
    if (el.matches('.conv-md, .conv-intent-badge, .conv-action-row, .qm-cut-notice, .conv-artifact-hdr, .conv-artifact-body, .qmac-credits-out')) el.remove();
    else el._qmKeep = true;
  }
  bubbleEl.classList.remove('conv-artifact');
  bubbleEl.classList.add('streaming');
  setStreamingBubbleEl(bubbleEl);
  setStreamingThinkRowEl(null);
  setFirstChunkReceived(true);

  _streamHasMarker = _MARKER_OPEN_RE.test(prior);
  _streamMarkerScanFrom = prior.length;
  const shown = _streamHasMarker ? _hideStreamingMarkers(prior) : prior;
  _streamTextNode = document.createElement('div');
  _streamTextNode.className = 'conv-md streaming';
  _streamTextNode._stableEl = document.createElement('div');
  _streamTextNode._tailEl = document.createElement('div');
  _streamTextNode.appendChild(_streamTextNode._stableEl);
  _streamTextNode.appendChild(_streamTextNode._tailEl);
  _streamTextNode._revealed = shown;
  _streamTextNode._fed = shown.length;
  _streamTextNode._stableSrc = '';
  _streamTextNode._wq = [];
  bubbleEl.appendChild(_streamTextNode);
  _streamCursor = null;
  _prevText = prior;
  _renderStreamingMd(_streamTextNode);
  _serverStreaming = true;
  try { _updateScrollBtn(); } catch {}
  return true;
}

let _streamTextNode = null;
let _streamCursor = null;
let _prevText = '';

// Smooth, constant word-stream WITH live markdown. Server chunks arrive in
// irregular bursts, so we buffer the text and release it at a steady pace —
// and render markdown AS IT STREAMS using a stable/tail split that keeps the
// cost bounded: completed blocks (everything up to the last blank line) are
// rendered ONCE and never touched again; only the small in-progress tail
// block re-parses per tick. Bold/italic/headings/lists appear live instead of
// snapping in at completion (which also shrinks the end-of-stream height jump).
let _wordTimer = null;
const WORD_PACE_MS = 16; // steady tick (~one frame)

function _renderStreamingMd(node) {
  const text = node._revealed || '';
  let cut = text.lastIndexOf('\n\n');
  let stable = cut >= 0 ? text.slice(0, cut + 2) : '';
  // Never split inside an unclosed ``` fence — hold the whole fence in the tail
  // so partial code blocks don't render as broken markdown.
  if (stable && (stable.split('```').length % 2) === 0) {
    stable = stable.slice(0, stable.lastIndexOf('```'));
  }
  // Same for a draft still being written (ADR 0039): the whole card stays in
  // the tail, so it renders as one card that grows, not a card and loose text.
  const _openDraft = stable.lastIndexOf('[DRAFT]');
  if (_openDraft !== -1 && stable.indexOf('[/DRAFT]', _openDraft) === -1) {
    stable = stable.slice(0, _openDraft);
  }
  // …and a new email written without its block: from its Subject line on, the
  // whole reply is the email, one card that grows.
  if (stable && emailWithoutBlock(text)) stable = '';
  if (stable !== node._stableSrc) {
    node._stableEl.innerHTML = _renderReply(stable);
    node._stableSrc = stable;
  }
  node._tailEl.innerHTML = _renderReply(text.slice(stable.length));
}

function _streamWords() {
  if (_wordTimer) return;
  _wordTimer = setInterval(() => {
    const node = _streamTextNode;
    const q = node && node._wq;
    if (!node || !q || q.length === 0) { clearInterval(_wordTimer); _wordTimer = null; return; }
    // ~1 token per tick (smooth, typewriter-like); mild catch-up if a burst backs up
    // so the stream never lags far behind the server. Tokens alternate word/whitespace.
    let n = q.length > 30 ? 3 : 1;
    while (n-- > 0 && q.length) node._revealed += q.shift();
    _renderStreamingMd(node);
    try { _scrollThread(); } catch {}
  }, WORD_PACE_MS);
}

// ── Run card (ADR 0018, shared/run-card.js) ──────────────────────────────────
// One card per request that does real work: its head line is the only
// "working" indicator (it takes over from the status line the moment the
// first step arrives), lookups are rows that fold away when it's done, and
// each thing the answer makes — reminder, note, file, email — is ONE row that
// starts as a placeholder and becomes the real card in the same slot. It
// replaces the step trail and the separate busy/result cards, which used to
// pile into the strip one after another.
let _run = null;        // this turn's run card
let _lastRun = null;    // the most recent one (an email can arrive after finalize)
let _runMarks = {};     // which action markers this stream has already announced
let _fileMetaKey = '';
const _WRITE_KIND = { w1: 'rem', w2: 'note', w3: 'file', w4: 'mail' };

function _runResized() { try { adjustHeight(); } catch {} _updateRunDock(); }

/** This turn's run card, created on first use. Before the answer starts it
 *  goes above it (in the status line's place); once the answer is streaming it
 *  goes BELOW, so nothing already being read gets pushed down. */
function _ensureRun() {
  if (_run && _run.el.isConnected) return _run;
  const bubble = _streamingBubbleEl;
  if (!bubble || !bubble.parentNode) return null;
  const think = _streamingThinkRowEl;
  const thinkLabel = think ? (think.querySelector('.conv-think-label')?.textContent || '') : '';
  _run = createRunCard({ label: isShowableLabel(thinkLabel) ? thinkLabel : 'Getting ready\u2026', onResize: _runResized });
  if (_firstChunkReceived) bubble.parentNode.insertBefore(_run.el, bubble.nextSibling);
  else bubble.parentNode.insertBefore(_run.el, think && think.parentNode === bubble.parentNode ? think : bubble);
  if (think) { think.style.display = 'none'; if (think._skelRow) think._skelRow.style.display = 'none'; }
  _lastRun = _run;
  return _run;
}

/** A status line arrived (ipc-handlers.js): once the run card is up it is the
 *  card's head line. Model names ("Using Gemini Flash…") are never shown. */
export function setStepTail(label) {
  if (!label || !_run || _run.finished) return;
  _run.head(label);
}
export function onStreamStep(step) {
  if (!step || !step.id) return;
  const run = _ensureRun();
  if (!run) return;
  if (isWriteStep(step)) {
    const id = String(step.id).slice(0, 2);
    run.action(id, { state: step.state, kind: _WRITE_KIND[id], title: step.label, sub: step.state === 'wait' ? 'Waiting for you' : step.result });
    return;
  }
  run.read(step);
  // Between steps the model is picking what to do next.
  if (step.state !== 'run') run.head(DEFAULT_TAIL);
}

// Announce what the answer is making, the moment its marker streams in.
function _announceFromMarkers(text) {
  const r = () => _ensureRun();
  if (!_runMarks.rem && /\[REMINDER/.test(text)) { _runMarks.rem = 1; const run = r(); if (run && !run.has('w1')) run.action('w1', { state: 'run', kind: 'rem', title: 'Setting a reminder' }); }
  if (!_runMarks.note && /\[NOTE_/.test(text)) { _runMarks.note = 1; const run = r(); if (run && !run.has('w2')) run.action('w2', { state: 'run', kind: 'note', title: /\[NOTE_CREATE/.test(text) ? 'Saving a note' : 'Updating your notes' }); }
  if (/\[FILE/.test(text)) {
    const meta = parseFileMeta(text);
    const key = meta ? `${meta.format || ''}|${meta.name || ''}` : '-';
    if (!_runMarks.file || key !== _fileMetaKey) {
      _runMarks.file = 1; _fileMetaKey = key;
      const run = r();
      if (run && !run.hasReal('w3')) run.action('w3', { state: 'run', kind: 'file', title: meta && meta.format ? `Making the ${meta.format}` : 'Making the file', sub: meta && meta.name ? meta.name : '' });
    }
  }
  // The kind of action is only known once its type streams in; until then
  // the row says it is preparing something, then names it.
  if (/ACTION\\?_JSON/.test(text) && _runMarks.act !== (/send_email/.test(text) ? 'mail' : 'any')) {
    _runMarks.act = /send_email/.test(text) ? 'mail' : 'any';
    const run = _ensureRun();
    if (run && !run.hasReal('w4')) run.action('w4', { state: 'run', kind: 'mail', title: _runMarks.act === 'mail' ? 'Writing the email' : 'Preparing it for you' });
  }
}

// ── The docked "waiting for you" bar ─────────────────────────────────────────
// Something that waits on the user (the email's Send) must never get lost off
// screen: while its row is scrolled out of view, a slim bar sits above the input.
let _runDock = null;
function _updateRunDock() {
  try {
    if (!_runDock) _runDock = document.getElementById('runDock');
    if (!_runDock) return;
    const run = _lastRun && _lastRun.el.isConnected ? _lastRun : null;
    const w = run ? run.waiting() : [];
    let show = false;
    if (w.length) {
      const a = w[0].node.getBoundingClientRect(), b = convThread.getBoundingClientRect();
      show = a.bottom < b.top + 16 || a.top > b.bottom - 16;
      _runDock._target = w[0].node;
      const t = w[0].node.querySelector('.qmac-ctitle');
      const lbl = _runDock.querySelector('.run-dock-lbl');
      if (lbl) lbl.textContent = (t ? t.textContent : 'Something') + ' is waiting for you';
    }
    _runDock.classList.toggle('show', show);
  } catch {}
}
function _wireRunDock() {
  const d = document.getElementById('runDock');
  if (!d || d._wired) return;
  d._wired = true;
  d.querySelector('button')?.addEventListener('click', () => {
    const node = d._target; if (!node) return;
    const card = node.querySelector('.qmrun-confirm');
    _scrollRowIntoView(node);
    if (card && card.openReview) card.openReview();
  });
}
try {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _wireRunDock);
  else _wireRunDock();
} catch {}
function _scrollRowIntoView(node) {
  try {
    const a = node.getBoundingClientRect(), b = convThread.getBoundingClientRect();
    if (a.bottom > b.bottom - 8) _scrollTo(convThread.scrollTop + (a.bottom - b.bottom) + 12);
    else if (a.top < b.top) _scrollTo(convThread.scrollTop - (b.top - a.top) - 8);
  } catch {}
}

/** The action waiting for confirmation (email, calendar, Drive, a tool) as a
 *  row of this turn's run card — Review opens it in place, Send runs it. */
export function attachConfirmRow(action, execute) {
  let run = _run && _run.el.isConnected ? _run : (_lastRun && _lastRun.el.isConnected ? _lastRun : null);
  if (!run) {
    // Nothing on screen for this turn yet: a card of its own under the answer.
    const bubbles = convThread.querySelectorAll('.conv-msg-ai');
    const last = bubbles[bubbles.length - 1];
    if (!last || !last.parentNode) return false;
    run = createRunCard({ onResize: _runResized });
    last.parentNode.insertBefore(run.el, last.nextSibling);
    _lastRun = run;
  }
  const row = buildConfirmRow(action, {
    execute,
    onChange: (open) => { _runResized(); if (open) _scrollRowIntoView(open); },
    onSettle: (how) => { run.settle('w4', how === 'done' ? 'done' : how === 'fail' ? 'wait' : 'cancel'); _updateRunDock(); },
  });
  run.attach('w4', row, 'wait');
  if (!run.finished && !_serverStreaming) run.finish();
  _runResized();
  return true;
}

/** QuickMind Assistant's run card (src/shared/assistant-surface.js): at the end
 *  of the exchange whose answer proposed the action. */
export function mountAssistantRun(el) {
  const bubbles = convThread.querySelectorAll('.conv-msg-ai');
  const last = bubbles[bubbles.length - 1];
  const host = last && last.parentNode;
  if (!host || !el) return false;
  // Which request it belongs to, so it can find its way back (reattachAssistantRun).
  const u = host.querySelector('.conv-user-text');
  el.dataset.forUser = _sameUser(u ? u.textContent : '');
  host.appendChild(el);
  _runResized();
  _scrollRowIntoView(el);
  return true;
}

const _sameUser = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 400);

/**
 * Put a run card back under the request it belongs to. 2026-10-12: the strip
 * folding itself away (auto-dismiss) resets it and empties the thread, and
 * opening it again rebuilds the thread from the saved conversation, which has
 * no run card: the run's summary was gone. Called after every rebuild; the
 * card goes back only under its own request.
 */
export function reattachAssistantRun(el) {
  if (!el || el.isConnected || !el.dataset.forUser) return false;
  const wraps = [...convThread.querySelectorAll('.conv-exchange')].reverse();
  const host = wraps.find((w) => {
    const u = w.querySelector('.conv-user-text');
    return u && _sameUser(u.textContent) === el.dataset.forUser;
  });
  if (!host || !host.querySelector('.conv-msg-ai')) return false;
  host.appendChild(el);
  _runResized();
  return true;
}

/** file_ready landed after finalize: upgrade the file row, or add it. */
export function placeLateFile(file) {
  const run = _lastRun && _lastRun.el.isConnected ? _lastRun : null;
  const existing = (run && run.el.querySelector('[data-file-card]')) || null;
  if (existing) { upgradeFileCard(existing, file); return true; }
  if (run) { run.attach('w3', buildFileCard(file)); _runResized(); return true; }
  return false;
}

export function updateStreamingBubble(text) {
  if (!_streamingBubbleEl) return;
  if (!_firstChunkReceived) {
    setFirstChunkReceived(true);
    if (_run && !_run.finished) _run.head('Writing the answer\u2026');
    if (_streamingThinkRowEl) {
      clearTimeout(_streamingThinkRowEl._timer);
      const lbl = _streamingThinkRowEl.querySelector('.conv-think-label');
      if (lbl) lbl.textContent = getResolvedModel() ? `Using ${getResolvedModel()}\u2026` : (getStatusLabel() || modelDisplayLabel());
      if (getResolvedModel()) setGlyph(_streamingThinkRowEl.querySelector('.qms-glyph'), { phase: 'model', model: getResolvedModel() });
      // Hide skeleton loading bars
      if (_streamingThinkRowEl._skelRow) _streamingThinkRowEl._skelRow.style.display = 'none';
    }
    _streamTextNode = document.createElement('div');
    _streamTextNode.className = 'conv-md streaming';
    _streamCursor = null;
    // Stable/tail split for live markdown (see _renderStreamingMd): completed
    // blocks land in _stableEl once; the in-progress block re-renders in _tailEl.
    _streamTextNode._stableEl = document.createElement('div');
    _streamTextNode._tailEl = document.createElement('div');
    _streamTextNode.appendChild(_streamTextNode._stableEl);
    _streamTextNode.appendChild(_streamTextNode._tailEl);
    _streamTextNode._revealed = '';
    _streamTextNode._stableSrc = '';
    _streamingBubbleEl.appendChild(_streamTextNode);
    _prevText = '';
    _streamHasMarker = false;
    _streamMarkerScanFrom = 0;
    // First chunk — content exists and the window height has settled, so
    // auto-follow can start without fighting the thinking-phase resize.
    _startFollowLoop();
  }

  if (_streamTextNode && text !== _prevText) {
    // Action-block markers ([FILE]/[NOTE_*]/[REMINDER]) must be hidden from the
    // chat, but the full strip pass is O(n) per chunk → O(n²) over a long stream,
    // which is what made the strip stutter. So scan only NEW text (+overlap for a
    // marker split across chunks) for a real marker opening; until one appears,
    // display text == raw text and we skip the regex AND the indicator scans
    // entirely. Once a marker is seen we fall back to the full pass (rare — file/
    // note/reminder generations only).
    if (!_streamHasMarker) {
      const from = Math.max(0, _streamMarkerScanFrom - 16);
      if (_MARKER_OPEN_RE.test(text.slice(from))) _streamHasMarker = true;
      _streamMarkerScanFrom = text.length;
    }
    const displayText = _streamHasMarker ? _hideStreamingMarkers(text) : text;

    // AI Voice mode — speak sentences as they complete during streaming.
    if (CFG.aiVoiceMode) ttsStreamFeed(displayText);

    // What the answer makes becomes a row of the run card the moment its
    // marker streams in (announced, then filled in at finalize).
    if (_streamHasMarker) _announceFromMarkers(text);

    if (_streamHasMarker && /\[RULE_/.test(text) && !_streamingBubbleEl.querySelector('.qmac-proc-rule')) {
      const c = busyCard({ kind: 'rule', icon: RULE_ICON_SVG, title: 'Updating rules' });
      c.classList.add('qmac-processing', 'qmac-proc-rule');
      _streamingBubbleEl.insertBefore(c, _streamTextNode);
    }

    // Queue the new tokens and let _streamWords release them at a steady pace.
    const fed = _streamTextNode._fed || 0;
    if (displayText.length > fed) {
      const delta = displayText.slice(fed);
      if (!_streamTextNode._wq) _streamTextNode._wq = [];
      _streamTextNode._wq.push(...delta.split(/(\s+)/).filter(Boolean));
      _streamTextNode._fed = displayText.length;
      _streamWords();
    } else if (displayText.length < fed) {
      // Text shrank (an action-block marker was stripped mid-stream) — re-sync.
      _streamTextNode._revealed = displayText;
      _streamTextNode._stableSrc = null; // force a stable re-render
      _streamTextNode._wq = [];
      _streamTextNode._fed = displayText.length;
      _renderStreamingMd(_streamTextNode);
    }
    _prevText = text;
  }
}

let _pendingFinalizeIntent = null;
let _finalizeOnComplete = null;
// `onComplete` fires only AFTER the word-fade queue has fully drained (the
// response is done VISUALLY, not just on the wire) — used to flip the send/stop
// button back to "send" at the right moment instead of mid-animation.
export function finalizeStreamingBubble(intent, onComplete) {
  _pendingFinalizeIntent = intent;
  _finalizeOnComplete = onComplete || null;
  // Server has delivered the full response — stop showing "generating" NOW, even
  // though the word-fade below still has buffered words to reveal.
  _serverStreaming = false;
  try { _updateScrollBtn(); } catch {}
  if (_streamingThinkRowEl) {
    clearTimeout(_streamingThinkRowEl._timer);
    _streamingThinkRowEl.style.display = 'none';
    setStreamingThinkRowEl(null);
  }

  // Stop the word pacer and finalize immediately — _finishFinalize re-renders the
  // FULL markdown from streamText, so any words still queued in the pacer are included.
  const _doFinalize = () => {
    if (_wordTimer) { clearInterval(_wordTimer); _wordTimer = null; }
    _prevText = '';
    _streamTextNode = null;
    _streamCursor = null;
    _finishFinalize();
  };
  _doFinalize();
}

function _finishFinalize() {
  const intent = _pendingFinalizeIntent;
  // Were we following the response to the bottom? If so, re-ground to the bottom
  // after the markdown re-render (below) changes the content height.
  const _wasAtBottom = !_userScrolledUp;
  if (_streamingBubbleEl) {
    _streamingBubbleEl.classList.remove('streaming');
    // Remove processing indicators
    _streamingBubbleEl.querySelectorAll('.qm-reminder-processing, .qmac-processing').forEach(el => el.remove());
    // Strip [REMINDER] and [FILE] blocks, extract data for card rendering
    // Read the blocks from the RAW text, show the stripped one. Reading them
    // from the stripped text found nothing: stripControlBlocks had already
    // removed every complete [REMINDER]/[FILE]/[NOTE_*], so the live reminder
    // and note cards had silently stopped appearing.
    const _raw = normalizeControlMarkers(String(streamText || ''));
    // A continued answer (resumeStreamingBubble): its first half's cards are
    // already in place, so cards come only from the rest. Its text is whole.
    const _cardsFrom = Number.isFinite(_streamingBubbleEl._qmCardsFrom) ? _streamingBubbleEl._qmCardsFrom : 0;
    const _cardsSrc = _cardsFrom ? _raw.slice(_cardsFrom) : _raw;
    const _keptCards = _cardsFrom ? [..._streamingBubbleEl.children].filter((el) => el._qmKeep) : [];
    _streamingBubbleEl._qmCardsFrom = null;
    let snapshotText = stripControlBlocks(_raw);
    let _reminderData = null;
    const _reminderMatch = _cardsSrc.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
    if (_reminderMatch) {
      try { _reminderData = JSON.parse(_reminderMatch[1]); } catch {}
    }
    if (/\[REMINDER\]/.test(snapshotText)) snapshotText = snapshotText.replace(/\[REMINDER\][\s\S]*?\[\/REMINDER\]/g, '').trim();
    let _fileSpec = null;
    if (_cardsSrc.indexOf('[FILE]') !== -1) _fileSpec = extractFileBlocks(_cardsSrc).spec;
    if (snapshotText.indexOf('[FILE]') !== -1) snapshotText = extractFileBlocks(snapshotText).text.trim();
    // Safety net: never let a bare marker survive into the rendered answer.
    snapshotText = snapshotText.replace(/\[\/?FILE\]/g, '').trim();
    snapshotText = _stripImageBlocks(snapshotText);
    const _noteBlocksText = NOTE_BLOCK_RE.test(_cardsSrc) ? _cardsSrc : null;
    if (NOTE_BLOCK_RE.test(_raw)) snapshotText = _stripNoteBlocks(snapshotText);
    const _ruleBlocksText = RULE_BLOCK_RE.test(_cardsSrc) ? _cardsSrc : null;
    if (RULE_BLOCK_RE.test(_raw)) snapshotText = _stripRuleBlocks(snapshotText);
    const artifact = detectArtifact(snapshotText);

    if (artifact) {
      _streamingBubbleEl.classList.add('conv-artifact');
      const hdr = document.createElement('div');
      hdr.className = 'conv-artifact-hdr';
      const lbl = document.createElement('span');
      lbl.className = 'conv-artifact-label';
      lbl.textContent = artifact.label;
      hdr.appendChild(lbl);
      hdr.appendChild(_makeCopyBtn(() => _artifactCopyText(snapshotText)));
      const body = document.createElement('div');
      body.className = 'conv-artifact-body';
      body.innerHTML = _renderMarkdown(snapshotText);
      _streamingBubbleEl.innerHTML = '';
      for (const el of _keptCards) _streamingBubbleEl.appendChild(el);
      _streamingBubbleEl.appendChild(hdr);
      _streamingBubbleEl.appendChild(body);
    } else {
      if (intent && intent !== 'general') {
        const badge = document.createElement('div');
        badge.className = 'conv-intent-badge';
        badge.textContent = intent.replace(/_/g,' ').toUpperCase();
        _streamingBubbleEl.insertBefore(badge, _streamingBubbleEl.firstChild);
      }
      const mdDiv = document.createElement('div');
      mdDiv.className = 'conv-md';
      mdDiv.innerHTML = _renderReply(snapshotText);
      const lastUserMsg = conversation.length >= 2 ? conversation[conversation.length - 2]?.content : '';
      _streamingBubbleEl.innerHTML = '';
      // A continued answer's first-half cards, where they were (before the text).
      for (const el of _keptCards) _streamingBubbleEl.appendChild(el);
      // Each thing the answer made goes into its run-card row (ADR 0018); a
      // turn without one keeps the cards in the answer as before.
      const _place = (id, card) => { if (_run && _run.el.isConnected) _run.attach(id, card); else _streamingBubbleEl.appendChild(card); };
      if (_reminderData) {
        _place('w1', _buildReminderCard(_reminderData, { live: true }));
        _reconcileReminderActions(); // wire any reminder-action event that already arrived
      }
      if (_noteBlocksText) {
        const _nf = document.createElement('div');
        _appendNoteCards(_noteBlocksText, _nf);
        [..._nf.children].forEach((c, i) => _place(i ? `w2.${i}` : 'w2', c));
        _reconcileNoteActions();
      }
      if (_ruleBlocksText) _appendRuleCards(_ruleBlocksText, _streamingBubbleEl); // each card wires its own click handler
      // A scheduled task this reply made (ADR 0023): its card now, filled in
      // by task_created (queued until this pass if it came first).
      if (_cardsSrc.indexOf('[TASK]') !== -1) {
        for (const c of _taskCardsFrom(_cardsSrc)) _streamingBubbleEl.appendChild(c);
      }
      _reconcileTaskActions(); // apply any task event that arrived while it was written out
      // A generated file ALWAYS renders a download card. Prefer the server's
      // file_ready payload (real bytes → instant save); fall back to the spec
      // parsed from the text (regenerate on click) if bytes didn't arrive.
      const _ready = window._qm_lastFileReady;
      if (_ready && (_ready.filename || _ready.spec)) {
        _place('w3', buildFileCard(_ready));
        window._qm_lastFileReady = null;
      } else if (_fileSpec) {
        _place('w3', buildFileCard({ spec: _fileSpec, filename: _fileSpec.filename }));
      }
      _streamingBubbleEl.appendChild(mdDiv);
      // Out of premium credits on the model they picked: say why this answer
      // came from Auto, under it (shared/credits-out.js).
      const _creditsOut = window._qm_premiumExhausted;
      if (_creditsOut) {
        window._qm_premiumExhausted = null;
        try {
          _streamingBubbleEl.appendChild(buildCreditsOutCard({
            ..._creditsOut,
            onAddCredits: () => { try { window.stripAPI.openOverlayView('subscription'); } catch {} },
          }));
        } catch {}
      }
      _streamingBubbleEl.appendChild(_makeResponseActions(() => snapshotText, () => lastUserMsg, new Date()));
      // Web-search sources. Each chip sits at the end of the point it backs —
      // placed by the model's own [N] marker, or by the character span the
      // provider gave us when it wrote no markers at all (see
      // src/shared/citations.js). A source with neither renders nothing rather
      // than being guessed at a position.
      //
      // Sources flush at stream end, usually just before finalize; onSources
      // stashes them here because the innerHTML reset above would wipe a live
      // append.
      const _src = window._qm_lastSources;
      // With no sources too: a bare-domain link is a chip either way.
      try { renderCitations(mdDiv, Array.isArray(_src) ? _src : []); } catch { /* never break finalize */ }
      if (Array.isArray(_src) && _src.length) window._qm_lastSources = null;
    }
    // AI Voice mode — speak any trailing sentence not yet voiced during streaming.
    if (CFG.aiVoiceMode && snapshotText && snapshotText.trim() && !artifact) {
      try { ttsStreamFlush(snapshotText); } catch {}
    }
    setStreamingBubbleEl(null);
  }
  // The request is over: the run card folds its lookups and says what happened.
  if (_run && _run.el.isConnected) _run.finish();
  // Read before _trimSpacer, which ends the pin.
  const _wasFollowing = _following;
  _following = false;
  _trimSpacer();
  // Settle flush at the end of the answer ONLY IF the user chose to follow it.
  // The final markdown re-render makes the content taller (headings, lists,
  // margins) than the plain streamed text, so a follow used to end a sliver
  // short of the new bottom. Anyone else stays where they are: at the start of
  // the answer, or wherever they scrolled to read — never yanked to the end.
  if (_wasFollowing && !_userScrolledUp) {
    _scrollTo(_contentMaxScrollTop());
  }
  try { _updateScrollBtn(); } catch {}
  // Fire the completion hook now that the word-fade has fully drained — this is
  // the true "done" moment for the send/stop button.
  if (_finalizeOnComplete) { const cb = _finalizeOnComplete; _finalizeOnComplete = null; try { cb(); } catch {} }
  // Stream is fully done — re-enable the title→tooltip observer (paused in
  // beginStreamingBubble) and sweep for any titles added meanwhile.
  try { window._qm_resumeTitleObserver && window._qm_resumeTitleObserver(); } catch {}
}

export function clearConvThread(animated = false) {
  const _doClear = () => {
    convThread.classList.remove('conv-swipe-up');
    convThread.innerHTML = '';
    setStreamingBubbleEl(null);
    setStreamingThinkRowEl(null);
    // Thread is now empty — nothing extends below the fold, so the jump-to-bottom
    // button must go. Without this it lingered from the prior conversation into
    // the fresh chat (the empty thread is never re-measured otherwise).
    if (_scrollBtn) _scrollBtn.classList.remove('show', 'generating');
    // Defensive: a reset/new-chat mid-stream must not leave the title observer
    // paused (it would stop converting tooltips until the next stream finalizes).
    try { window._qm_resumeTitleObserver && window._qm_resumeTitleObserver(); } catch {}
    if (animated) _chipsByTurn.clear(); // new chat — chips are no longer relevant
  };
  if (animated && convThread.innerHTML) {
    convThread.classList.add('conv-swipe-up');
    setTimeout(_doClear, 180);
  } else {
    _doClear();
  }
}

// ── Chip state ───────────────────────────────────────────────────────────────
// Maps turn index → chips array, persists across DOM re-renders.
// Cleared only on animated clear (new chat), not on history re-render.
const _chipsByTurn = new Map();

const MAX_VISIBLE_CHIPS = 4;

function _makeChipRow(chips) {
  if (!chips || chips.length === 0) return null;

  // Uploaded images render inline as real previews (click to expand), not as
  // "filename" chips. Everything else stays a chip.
  const images = chips.filter(c => c.imageData);
  const rest   = chips.filter(c => !c.imageData);
  const visible = rest.slice(0, MAX_VISIBLE_CHIPS);
  const hidden  = rest.slice(MAX_VISIBLE_CHIPS);

  const wrap = document.createElement('div');
  wrap.className = 'conv-msg-attachments';

  // Images first, on their own row above the chips.
  if (images.length > 0) {
    const imgRow = document.createElement('div');
    imgRow.className = 'conv-msg-images';
    images.forEach(c => {
      const img = document.createElement('img');
      img.className = 'conv-msg-image';
      img.src = c.imageData;
      img.title = 'Click to expand';
      img.onerror = () => img.remove();
      img.addEventListener('click', () => openImageLightbox(c.imageData));
      imgRow.appendChild(img);
    });
    wrap.appendChild(imgRow);
  }

  const row = document.createElement('div');
  row.className = 'conv-msg-chips';

  visible.forEach(c => {
    const chip = document.createElement('span');
    chip.className = 'conv-ctx-chip';
    if (c.icon) {
      const img = document.createElement('img');
      img.className = 'conv-ctx-chip-icon';
      img.src = c.icon;
      img.onerror = () => img.remove();
      chip.appendChild(img);
    } else if (c.emoji) {
      const em = document.createElement('span');
      em.className = 'conv-ctx-chip-emoji';
      em.textContent = c.emoji;
      chip.appendChild(em);
    }
    const lbl = document.createElement('span');
    lbl.textContent = c.label;
    chip.appendChild(lbl);
    if (c.tooltip) chip.title = c.tooltip;
    row.appendChild(chip);
  });

  if (hidden.length > 0) {
    const ov = document.createElement('span');
    ov.className = 'conv-ctx-chip conv-ctx-chip-overflow';
    ov.textContent = `+${hidden.length}`;
    let tip = null;
    ov.addEventListener('mouseenter', () => {
      tip = document.createElement('div');
      tip.className = 'conv-ctx-overflow-tip';
      hidden.forEach(c => {
        const item = document.createElement('div');
        item.className = 'conv-ctx-overflow-item';
        if (c.icon) {
          const img = document.createElement('img');
          img.src = c.icon; img.width = 12; img.height = 12;
          img.style.borderRadius = '2px';
          img.onerror = () => img.remove();
          item.appendChild(img);
        } else if (c.emoji) {
          const em = document.createElement('span');
          em.textContent = c.emoji;
          em.style.fontSize = '11px';
          item.appendChild(em);
        }
        const lbl = document.createElement('span');
        lbl.textContent = c.label;
        item.appendChild(lbl);
        tip.appendChild(item);
      });
      document.body.appendChild(tip);
      const r = ov.getBoundingClientRect();
      tip.style.left = r.left + 'px';
      tip.style.top  = (r.bottom + 4) + 'px';
    });
    ov.addEventListener('mouseleave', () => { if (tip) { tip.remove(); tip = null; } });
    row.appendChild(ov);
  }

  if (row.childNodes.length > 0) wrap.appendChild(row);
  return wrap.childNodes.length > 0 ? wrap : null;
}

// ── Scroll state ─────────────────────────────────────────────────────────────
// _pinnedTop: the scrollTop value that puts the current streaming exchange at
//   the top of the viewport. Set by _pinToTop, cleared by _trimSpacer.
// _userScrolledUp: true when the user scrolls up during streaming (any upward
//   movement pauses auto-follow; scrolling back to the bottom resumes it).
// _progScroll: true while WE are setting scrollTop — suppresses the scroll
//   event listener so it doesn't misread our moves as user intent.
let _pinnedTop      = -1;
let _userScrolledUp = false;
// _following: the view chases the end of a growing answer. OFF for every new
//   exchange: the question is pinned to the top and the answer opens under
//   it, so a long answer is read from its first line (2026-10-24: "the answer
//   displays at the bottom instead of the beginning — I have to scroll up to
//   read it from the start"). It turns on only when the user asks to follow:
//   they scroll down to the end themselves, or tap the ↓ button mid-stream.
let _following      = false;
let _progScroll     = false;
let _followTimer    = null;
let _lastScrollTop  = 0;

// Track user interaction — any wheel/touch/pointer on the thread pauses auto-follow.
// Resume only when user scrolls to within 30px of the bottom.
let _userInteracting = false;
let _interactTimer = null;

// ── Jump-to-bottom button + auto-hiding scrollbar ────────────────────────────
const _scrollBtn = document.getElementById('convScrollBtn');
let _scrollbarHideTimer = null;
let _smoothTimer = null;

// True only while the SERVER is still streaming the response. Cleared the moment
// the full response arrives (finalizeStreamingBubble) — NOT after the cosmetic
// word-by-word fade drains — so the "generating" dots match the send button,
// which reverts to ↓/send as soon as there's nothing left to stop.
let _serverStreaming = false;
function _isGenerating() { return _serverStreaming; }

// ── Streaming-state probes for the message queue ─────────────────────────────
// `isStreaming()` is true from the moment a response begins until the server
// finishes (the accurate "currently generating" signal — `isProc` is reset too
// early to rely on). `isStreamSettling()` stays true a little longer, until the
// word-by-word fade has fully drained, so the queue won't start the next
// message while the previous one is still finalizing its DOM.
export function isStreaming() { return _serverStreaming; }
export function isStreamSettling() {
  return _serverStreaming || !!_streamTextNode || !!_wordTimer;
}
// Hard-reset streaming state — used on error/cancel where finalize never runs,
// so a stuck `_serverStreaming` doesn't wedge the queue or trap new sends.
export function abortStreaming() {
  _serverStreaming = false;
  _pinnedTop = -1; // also kills the follow rAF loop on its next frame
  _following = false;
  if (_wordTimer) { clearInterval(_wordTimer); _wordTimer = null; }
  _streamTextNode = null;
  _streamCursor = null;
  // The "Thinking…" row and its skeleton bars belong to THIS turn and are only
  // ever retired by finalize. On an error finalize never runs, so they kept
  // shimmering under the error — which read as "still trying" (the plan-limit
  // report). The skeleton is a sibling of the row, not a child: remove both.
  if (_streamingThinkRowEl) {
    clearTimeout(_streamingThinkRowEl._timer);
    try { _streamingThinkRowEl._skelRow?.remove(); } catch {}
    try { _streamingThinkRowEl.remove(); } catch {}
    setStreamingThinkRowEl(null);
  }
  if (_run && _run.el.isConnected && !_run.finished) _run.finish();
  try { _updateScrollBtn(); } catch {}
  // Cancelled/errored mid-stream — make sure the observer is restored.
  try { window._qm_resumeTitleObserver && window._qm_resumeTitleObserver(); } catch {}
}

// Show the button when scrolled up (and there's actually something to scroll);
// swap its icon to the animated dots while the AI is generating.
function _updateScrollBtn() {
  if (!_scrollBtn) return;
  // At rest (not generating), the ONLY reason to show the jump-to-bottom button
  // is that the user has scrolled up with content below them. If we're already
  // at the bottom there is nothing to jump to — never show it. This fixes the
  // button lingering on first open / at the bottom of a settled conversation,
  // where the stale `below` measurement (taken before the programmatic scroll
  // settled) would otherwise keep it visible.
  if (!_isGenerating() && _atBottom()) {
    _scrollBtn.classList.remove('show', 'generating');
    return;
  }
  // Show ONLY when real content extends below the visible area — measured from the
  // last exchange's actual position, NOT scrollHeight. During streaming the strip
  // appends an invisible bottom spacer (so the exchange can pin to the top); that
  // spacer inflates scrollHeight, which would wrongly show the button over empty
  // space. Measuring the last .conv-exchange ignores the spacer.
  let below = false;
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (last) {
    const threadBottom = convThread.getBoundingClientRect().bottom;
    below = last.getBoundingClientRect().bottom > threadBottom + 8;
  }
  // While generating, being detached from the follow is reason enough to show
  // the "…" button — the exchange is pinned to the top with a spacer below it,
  // so its bottom often ISN'T clipped yet even though new content is coming.
  const show = below || (_isGenerating() && _userScrolledUp);
  _scrollBtn.classList.toggle('show', show);
  _scrollBtn.classList.toggle('generating', _isGenerating());
}

// _updateScrollBtn reads layout (getBoundingClientRect ×2). During streaming the
// drain ticks ~60×/sec, so calling it raw every tick reflows constantly and makes
// the strip feel laggy. Throttle it to ~8×/sec — fast enough that the jump-to-
// bottom button still appears promptly, cheap enough to not jank the reveal.
let _scrollBtnTs = 0;
function _updateScrollBtnThrottled() {
  const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (now - _scrollBtnTs < 120) return;
  _scrollBtnTs = now;
  _updateScrollBtn();
}

// Reveal the scrollbar briefly while scrolling, then fade it back out.
function _flashScrollbar() {
  convThread.classList.add('scrolling');
  clearTimeout(_scrollbarHideTimer);
  _scrollbarHideTimer = setTimeout(() => convThread.classList.remove('scrolling'), 1000);
}

// Smooth ease-out scroll to the very bottom. The target is recomputed every frame
// so it lands cleanly even while the response is still growing (it catches up to
// the moving bottom instead of stopping short). The view is left at the bottom.
let _jumpRaf = null;
function _smoothScrollToBottom(duration = 360) {
  if (_jumpRaf) cancelAnimationFrame(_jumpRaf);
  const start = convThread.scrollTop;
  const initialTarget = _contentMaxScrollTop();
  if (Math.abs(initialTarget - start) < 2) { _scrollTo(initialTarget); _updateScrollBtn(); return; }
  const t0 = performance.now();
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const step = (now) => {
    const t = Math.min(1, (now - t0) / duration);
    const target = _contentMaxScrollTop(); // recompute (content may grow)
    _scrollTo(start + (target - start) * easeOutCubic(t));
    _flashScrollbar();
    if (t < 1) {
      _jumpRaf = requestAnimationFrame(step);
    } else {
      _jumpRaf = null;
      _scrollTo(_contentMaxScrollTop()); // settle exactly at the last message
      _updateScrollBtn();
    }
  };
  _jumpRaf = requestAnimationFrame(step);
}

function _jumpToBottom() {
  _userScrolledUp = false;
  // Mid-stream ("…" state): the user asked to follow — the follow rAF loop
  // glides down and KEEPS following, instead of a one-shot tween that stops dead.
  if (_isGenerating() && _pinnedTop >= 0) { _following = true; _startFollowLoop(); _updateScrollBtn(); return; }
  // Idle (↓ state): smooth ease-out scroll to the bottom.
  _smoothScrollToBottom();
}
if (_scrollBtn) _scrollBtn.addEventListener('click', _jumpToBottom);

/**
 * Re-evaluate the jump-to-bottom button.
 *
 * THE STRIP'S DOM OUTLIVES ITS VISIBILITY. Expanding does not rebuild the
 * conversation — the same document is re-shown — so whatever `show` state the
 * button was left in when the strip last closed is still on the element when
 * it reopens. It was last set mid-stream, when being detached from the follow
 * genuinely warranted the button, and nothing re-asked the question on the way
 * back in: "the arrow down shows even though I already am at the bottom last
 * message of the chat."
 *
 * Layout is only correct once the expand animation has settled and the thread
 * has its final clientHeight, so this re-checks across the morph rather than
 * once at the start of it.
 */
export function refreshScrollAffordance() {
  _userScrolledUp = !_atBottom();
  _updateScrollBtn();
  [80, 220, 420].forEach((ms) => setTimeout(() => {
    try { _userScrolledUp = !_atBottom(); _updateScrollBtn(); } catch {}
  }, ms));
}

/**
 * Is the last message fully in view?
 *
 * MEASURED FROM CONTENT, not scrollHeight — and that distinction is the whole
 * bug. During streaming the thread carries a `.conv-bottom-spacer` that
 * manufactures scroll room below the content so a short exchange can pin to
 * the top of the viewport. scrollHeight includes it, so a scroll-geometry
 * "bottom" sits at the end of that empty space, not at the end of the words.
 *
 * The button's own visibility test already measured content (`below` in
 * _updateScrollBtn) while this measured scroll room, and the two disagreeing
 * is exactly what the user saw: the arrow showing at the last message, and a
 * click that "just pushes me down a bit more" — into the spacer.
 *
 * Both now ask the same question of the same geometry, so they cannot drift.
 */
function _atBottom() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (last) {
    return last.getBoundingClientRect().bottom <= convThread.getBoundingClientRect().bottom + 8;
  }
  // No exchanges yet (empty thread): fall back to scroll geometry, where there
  // is no spacer to distort it.
  const maxST = convThread.scrollHeight - convThread.clientHeight;
  return convThread.scrollTop >= maxST - 30;
}

/**
 * The lowest scrollTop that still shows only real content.
 *
 * Anything past this is spacer. Jumping "to the bottom" has to mean the bottom
 * of the conversation, never the bottom of the scroll range.
 */
function _contentMaxScrollTop() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  const scrollMax = Math.max(0, convThread.scrollHeight - convThread.clientHeight);
  if (!last) return scrollMax;
  const threadRect = convThread.getBoundingClientRect();
  const pbPx = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const contentEnd = convThread.scrollTop + (last.getBoundingClientRect().bottom - threadRect.top) + pbPx;
  return Math.max(0, Math.min(scrollMax, contentEnd - convThread.clientHeight));
}

convThread.addEventListener('wheel', () => {
  // Pause auto-follow while actively scrolling so the follow timer never fights
  // the user's wheel/trackpad. When motion settles, resume only if they left the
  // view at the bottom — otherwise stay paused so they can read.
  _userInteracting = true;
  _flashScrollbar();
  clearTimeout(_interactTimer);
  _interactTimer = setTimeout(() => {
    _userInteracting = false;
    _userScrolledUp = !_atBottom();
    _following = _wantsToFollow();
    _updateScrollBtn(); // reflect the new detach state ("…" appears mid-stream)
  }, 300);
}, { passive: true });

convThread.addEventListener('touchstart', () => {
  _userInteracting = true;
}, { passive: true });

convThread.addEventListener('touchend', () => {
  _userInteracting = false;
  _userScrolledUp = !_atBottom();
  _following = _wantsToFollow();
  _updateScrollBtn();
}, { passive: true });

// Mid-stream, the user follows the answer down only by going there: scrolled
// below the pinned question, all the way to the end of what has arrived.
// Sitting at the pin with a short answer is not asking to follow — that is
// where every answer starts.
function _wantsToFollow() {
  return _pinnedTop >= 0 && convThread.scrollTop > _pinnedTop + 4 && _atBottom();
}

convThread.addEventListener('scroll', () => {
  _updateRunDock();
  const st = convThread.scrollTop;
  _lastScrollTop = st;
  if (_isProgScroll()) return; // ignore our own programmatic follow-scrolls
  // A morphing window clamps scrollTop every frame, which fires this listener
  // every frame — flashing the scrollbar in during every collapse and forcing
  // a sync layout each time. None of it is a real user scroll.
  if (document.body.classList.contains('qm-morphing')) return;
  _flashScrollbar();
  if (_pinnedTop >= 0) {
    // Follow strictly by position: scrolled down to the end → follow; away →
    // pause. This stops the follow loop from yanking the view during a manual
    // scroll (no jitter), and follows again once the user goes back down.
    _userScrolledUp = st < (convThread.scrollHeight - convThread.clientHeight) - 30;
    _following = !_userScrolledUp && st > _pinnedTop + 4;
  }
  // Refresh AFTER the detach state changed so the button reflects this event.
  // Throttled variant: the raw one is a querySelectorAll + 2 getBoundingClientRect
  // forced sync layout, and the throttled wrapper exists precisely because
  // "calling it raw every tick reflows constantly" — this listener was the one
  // caller still bypassing it.
  _updateScrollBtnThrottled();
}, { passive: true });

// Programmatic scroll: syncs both scrollTop and elements.js targetScroll, and
// prevents the scroll listener from treating it as a user action. The scroll
// event from a scrollTop write fires ASYNCHRONOUSLY (next render pass), so a
// boolean cleared in a microtask is gone before the event arrives — a short
// timestamp window is what actually covers it. (The old microtask clear made
// the follow glide's own events read as user scrolling → instant re-detach.)
let _progTs = 0;
function _scrollTo(value) {
  _progScroll = true;
  _progTs = performance.now();
  setConvScrollTop(value);
  Promise.resolve().then(() => { _progScroll = false; });
}
function _isProgScroll() {
  return _progScroll || (performance.now() - _progTs < 80);
}

// Get-or-create the bottom spacer div; always moves it to the end of convThread.
function _upsertSpacer() {
  let s = convThread.querySelector('.conv-bottom-spacer');
  if (!s) {
    s = document.createElement('div');
    s.className = 'conv-bottom-spacer';
    s.style.flexShrink = '0';
    s.style.pointerEvents = 'none';
  }
  convThread.appendChild(s);
  return s;
}

// Pin a freshly-appended exchange to the top of the viewport.
// Called synchronously from beginStreamingBubble right after appendChild —
// no RAF or IPC tick can race between the append and this scroll.
function _pinToTop(exchange) {
  _userScrolledUp = false;
  _following = false;
  _pinnedTop = -1;

  const spacer = _upsertSpacer();
  // Temporarily set a large spacer so positions are measurable
  spacer.style.height = convThread.clientHeight + 'px';
  void convThread.scrollHeight; // force reflow so positions are current

  const threadRect = convThread.getBoundingClientRect();
  const exRect     = exchange.getBoundingClientRect();
  // Content-relative top (invariant to current scrollTop value)
  const exTop  = convThread.scrollTop + (exRect.top - threadRect.top);
  _pinnedTop   = Math.max(0, exTop - 14);
  // Whatever the message's height, the reply's first line must be on screen:
  // if pinning the message's top would leave the status line under it below
  // the fold, pin just low enough to show it (a long message used to push it
  // out of view, so sending looked like nothing happened). Scroll no further
  // than that, so as much of the message as fits stays in view.
  const _u = exchange.querySelector('.conv-msg-user');
  if (_u) {
    const uBottom = convThread.scrollTop + (_u.getBoundingClientRect().bottom - threadRect.top);
    _pinnedTop = Math.max(_pinnedTop, Math.round(uBottom + 72 - convThread.clientHeight));
  }

  // Shrink spacer to only what's needed to make _pinnedTop reachable.
  // contentEnd = bottom of real content (excluding spacer).
  const pbPx = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const exBottom = convThread.scrollTop + (exRect.bottom - threadRect.top);
  const contentEnd = exBottom + pbPx;
  const clientH = convThread.clientHeight;
  const needed = Math.max(0, _pinnedTop + clientH - contentEnd);
  spacer.style.height = needed + 'px';
  void convThread.scrollHeight;

  _scrollTo(_pinnedTop);
  // NOTE: the follow loop is deliberately NOT started here. During the
  // thinking phase the strip window is still animating its height, and a
  // per-frame bottom-chase against a moving viewport made the whole strip
  // jitter until text arrived. The loop starts on the FIRST CHUNK instead
  // (updateStreamingBubble) — before that there's nothing to follow.
}

// Follow AI content growth during streaming: scroll down if the response grows
// past the viewport bottom, but never scroll above _pinnedTop (which would
// reveal previous exchanges — that defeats the Gemini-style pin).
function _followStreaming() {
  _followTimer = null;
  if (_userScrolledUp || _userInteracting || _pinnedTop < 0) return;

  const spacer    = _upsertSpacer();
  const clientH   = convThread.clientHeight;
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last      = exchanges[exchanges.length - 1];
  if (!last) return;

  // getBoundingClientRect forces a synchronous layout — positions are accurate.
  const threadRect = convThread.getBoundingClientRect();
  const exRect     = last.getBoundingClientRect();
  const exBottom   = convThread.scrollTop + (exRect.bottom - threadRect.top);
  const pbPx       = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const contentEnd = exBottom + pbPx; // true last pixel of real content

  // Chase the bottom of the growing response, but floor at the pinned position.
  const target = Math.max(_pinnedTop, exBottom + 14 - clientH);

  // Size spacer so maxScrollTop = target exactly — this keeps the thread
  // scrollable down to the latest token (no empty void below it). The actual
  // view movement happens in the follow rAF loop below, which chases
  // maxScrollTop every frame while the user hasn't nudged away.
  spacer.style.height = Math.max(0, target + clientH - contentEnd) + 'px';
  void convThread.scrollHeight;
  _updateScrollBtn();
}

// ── Auto-follow while streaming ──────────────────────────────────────────────
// Eased per-frame chase of the bottom: the view keeps up with the growing
// response as long as the user hasn't nudged the thread (wheel/touch/scroll-up
// sets _userScrolledUp above, which pauses this instantly — the "…" button
// takes over). Scrolling back to the bottom, or tapping the jump button,
// re-attaches. Only ever scrolls DOWN; maxScrollTop is floored at _pinnedTop
// by the spacer sizing in _followStreaming, so it never reveals prior turns.
let _followRaf = null;
let _followTarget = -1;
let _followMeasureTs = 0;
// The follow target is measured from CONTENT (the last exchange's bottom,
// floored at the pinned position) — NOT from scrollHeight. scrollHeight
// includes the reachability spacer, which resizes on a slower 400ms cadence:
// chasing it let the view dip into stale spacer space between spacer ticks and
// get clamped back on the next one — the up/down jitter on the first words of
// a response. Measured every ~120ms (getBoundingClientRect is a forced layout;
// per-frame would jank the reveal).
function _measureFollowTarget() {
  // Not following: the view stays where the question was pinned, and the
  // answer grows below it (the ↓ button says there is more).
  if (!_following) return _pinnedTop;
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (!last) return -1;
  const threadRect = convThread.getBoundingClientRect();
  const exRect = last.getBoundingClientRect();
  const exBottom = convThread.scrollTop + (exRect.bottom - threadRect.top);
  return Math.max(_pinnedTop, exBottom + 14 - convThread.clientHeight);
}
function _startFollowLoop() {
  if (_followRaf) return;
  _followMeasureTs = 0; // force a fresh measure on the first frame
  const step = () => {
    _followRaf = null;
    if (_pinnedTop < 0) return; // streaming over — loop dies on its own
    // Don't chase a target while the WINDOW is morphing. The common open path
    // is expand-on-first-chunk, so this loop is usually running through the
    // whole animation — and clientHeight (plus the content height) changes
    // every frame for reasons that have nothing to do with streaming. Measuring
    // and scrolling against that is forced layout per frame plus visible
    // scroll jitter on top of the morph. Resume, with a fresh measure, on end.
    if (document.body.classList.contains('qm-morphing')) {
      _followMeasureTs = 0;
      _followRaf = requestAnimationFrame(step);
      return;
    }
    if (!_userScrolledUp && !_userInteracting) {
      const now = performance.now();
      if (now - _followMeasureTs > 120) {
        _followTarget = _measureFollowTarget();
        _followMeasureTs = now;
      }
      const d = _followTarget - convThread.scrollTop;
      if (_followTarget >= 0 && d > 0.5) {
        _scrollTo(convThread.scrollTop + Math.max(0.5, d * 0.12));
      }
    }
    _followRaf = requestAnimationFrame(step);
  };
  _followRaf = requestAnimationFrame(step);
}
function _stopFollowLoop() {
  if (_followRaf) { cancelAnimationFrame(_followRaf); _followRaf = null; }
}

// After streaming ends: trim the spacer so there's no empty void below the last
// message. The current scroll position (showing the finished response) is preserved.
function _trimSpacer() {
  _pinnedTop = -1;
  _stopFollowLoop();

  const spacer = _upsertSpacer();
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (!last) { spacer.style.height = '0px'; return; }

  // Save scroll position: setting spacer='0px' may briefly clamp scrollTop.
  const savedTop = convThread.scrollTop;

  spacer.style.height = '0px';
  void convThread.scrollHeight; // force reflow — may clamp scrollTop momentarily

  const clientH    = convThread.clientHeight;
  const threadRect = convThread.getBoundingClientRect();
  const exRect     = last.getBoundingClientRect();
  const exTop      = convThread.scrollTop + (exRect.top    - threadRect.top);
  const exBottom   = convThread.scrollTop + (exRect.bottom - threadRect.top);

  // Use the actual last pixel of content rather than scrollHeight.
  // scrollHeight is clamped to clientHeight when content < viewport, which would
  // make the spacer formula produce a value too small to enable scrolling.
  const pbPx       = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const contentEnd = exBottom + pbPx; // true content height with spacer removed

  // maxScrollTop should allow scrolling until last exchange top OR last exchange
  // bottom reaches the viewport edge, whichever needs more scroll range.
  const desired = Math.max(exTop - 14, exBottom + 14 - clientH, 0);
  spacer.style.height = Math.max(0, desired + clientH - contentEnd) + 'px';
  void convThread.scrollHeight; // apply new height before restoring scrollTop

  // Restore the scroll position if the browser clamped it during measurement.
  if (convThread.scrollTop < savedTop) _scrollTo(savedTop);
  _updateScrollBtn(); // stream ended → icon back to ↓, recompute visibility
}

/**
 * The end of the conversation: the last thing said, yours or the AI's, with
 * its last line on screen.
 *
 * Reopening the strip lands here (2026-11-04: "when I open the mini strip
 * again … it snaps me all the way up to the beginning of the conversation. I
 * should be all the way down to the last thing that was said"). A close keeps
 * the thread now (lib/stripChat.js), and an empty one is rebuilt from storage
 * when 'strip-animate-in' arrives; either way nothing scrolled it, and a
 * rebuilt thread starts at its top, the first question of the conversation.
 *
 * Applied again while the window settles (its height still moves after the
 * reveal), unless the person has scrolled in the meantime: their scroll wins.
 * Never while an answer is streaming — its pin and follow own the view.
 */
let _userScrollAt = 0;
let _endTimers = [];
export function showConversationEnd() {
  _endTimers.forEach(clearTimeout);
  _endTimers = [];
  const asked = performance.now();
  const apply = () => {
    if (_pinnedTop >= 0 || _isGenerating()) return;
    if (_userScrollAt > asked) return;
    if (!convThread.querySelector('.conv-exchange')) return;
    _trimSpacer();
    _userScrolledUp = false;
    _scrollTo(_contentMaxScrollTop());
    try { _updateScrollBtn(); } catch {}
  };
  apply();
  for (const ms of [120, 360, 720]) _endTimers.push(setTimeout(apply, ms));
}
// A person scrolling, by wheel, touch, keyboard or the scroll bar (a mousedown
// in the thread), cancels any pending return to the end.
for (const ev of ['wheel', 'touchstart', 'mousedown', 'keydown']) {
  convThread.addEventListener(ev, () => { _userScrollAt = performance.now(); }, { passive: true, capture: true });
}

// Scroll to the last exchange at viewport top — used after history is rendered.
export function _scrollToLast() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (!last) return;
  _trimSpacer();
  const threadRect = convThread.getBoundingClientRect();
  const exRect     = last.getBoundingClientRect();
  const exTop      = convThread.scrollTop + (exRect.top - threadRect.top);
  _scrollTo(Math.max(0, exTop - 14));
  // The programmatic scroll above is ignored by the scroll listener, so refresh
  // the jump-to-bottom button here (now scrollTop reflects the settled position).
  try { _updateScrollBtn(); } catch {}
}

export function _scrollThread(force) {
  if (_userScrolledUp && !force) return;
  if (force) {
    clearTimeout(_followTimer);
    _followTimer = null;
    _followStreaming();
    return;
  }
  if (_followTimer) return;
  _followTimer = setTimeout(_followStreaming, 400);
}

export function resetScrollLock() { _userScrolledUp = false; }

// Re-pin to the last exchange after prior exchanges are inserted above it.
export function repinCurrentExchange() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (last) _pinToTop(last);
}

// Expose for lazy window calls from other modules
window._qm_renderConvThread = renderConvThread;
