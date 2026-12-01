/* ══ IPC HANDLERS ══ */
import { ICONS } from './icons.js';
import { stripDraftMarkers } from '../shared/drafts.js';
import { State } from './state.js';
import { $, esc, showOk, showErr } from './utils.js';
import { actionCard, cardButton, setCardSub, setButton, busyCard, renderDiff, parseFileMeta } from '../shared/action-cards.js';
import { addDriveButton } from '../shared/drive-save.js';
import { glyphHTML, setGlyph } from '../shared/status-line.js';
import { acquireMic } from '../shared/mic.js';
import { parseUtcInstant } from '../shared/message-time.js';
import { stripControlBlocks, normalizeControlMarkers } from '../shared/control-blocks.js';
import { noteCardSummary, addedPreviewHtml, fillNoteTitle, withPreview } from '../shared/note-card.js';
import { isPlanLimitCode, buildPlanLimitCard } from '../shared/plan-limit.js';
import { isOwnKeyCode, buildOwnKeyCard } from '../shared/own-key-card.js';
import { buildCreditsOutCard } from '../shared/credits-out.js';
import { buildCutNotice, placeCutNotice, retireCutNotices } from '../shared/cut-notice.js';
import { isWriteStep, DEFAULT_TAIL } from '../shared/step-trail.js';
import { createRunCard, buildConfirmRow } from '../shared/run-card.js';
import { cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from '../shared/voice-text.js';
import { formatMessageTime, formatMessageTimeFull } from '../shared/message-time.js';

// Shared action-card icons (module scope so the nested file-card builders reach them).
const FILE_ICON_SVG  = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
const DL_ICON_SVG    = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
const CHECK_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
const REMINDER_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.2V7L8.7 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const MAIL_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>`;
const CAL_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`;
import { getStats, saveStats, recCmd, recFixes, recDictationSpeed, reclassifyCmd } from './stats.js';
import { updateHome, renderHomeFeed } from './home.js';
import { renderHistory } from './history.js';
import { loadSettings } from './settings.js';
import { switchView } from './views.js';
import { makeSpeakBtn, speak, isAiVoiceMode } from './tts.js';
import { renderImportedConvs } from './import.js';
import { renderReply } from '../shared/markdown.js';
import { renderCitations } from '../shared/citations.js';
import { taskBlockCards } from './tasks.js';
import { togglePicker, getAttachedFile, setAttachedFile, getContextPayload, getContextChipsForMessage, clearAllContext, renderChips, isScreenCtxEnabled } from './context-picker.js';
import { openImageLightbox } from '../shared/image-lightbox.js';
import { appendAssistantNote } from '../shared/assistant-note.js';
import { createAssistantSurface } from '../shared/assistant-surface.js';

/* ══ Note action blocks ([NOTE_CREATE]/[NOTE_UPDATE]/[NOTE_DELETE]) ══ */
const NOTE_BLOCK_RE = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/;
const NOTE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

function stripNoteBlocks(text) {
  return text.replace(/\[NOTE_(CREATE|UPDATE|DELETE)\][\s\S]*?\[\/NOTE_\1\]/g, '').trim();
}

/* ══ Rule action blocks ([RULE_SUGGEST]/[RULE_CREATE]/[RULE_UPDATE]/[RULE_DELETE]) ══ */
// Opener only — models often forget the [/RULE_*] closer, which made the paired
// regex miss the block so its raw JSON leaked into the chat. Detect with this and
// parse/strip tolerantly via _extractRuleBlocks (balanced braces, optional closer).
const RULE_OPEN_RE = /\[RULE_(SUGGEST|CREATE|UPDATE|DELETE)\]/;
const RULE_BLOCK_RE = RULE_OPEN_RE;
const RULE_LABELS = { SUGGEST: 'Suggested rule', CREATE: 'Rule created', UPDATE: 'Rule updated', DELETE: 'Rule deleted' };
const RULE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`;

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

function stripRuleBlocks(text) {
  return _extractRuleBlocks(text).text;
}

// Action-block markers ([FILE]/[NOTE_…]/[REMINDER]/[RULE_…]) must never leak into
// the streamed text — not even a partial "[FIL" before its closing "]". The word
// queue is append-only and can't retract once rendered, so we hide complete
// blocks, an opened-but-unclosed block, AND any trailing partial marker prefix.
const _MARKER_KEYWORDS = [
  'FILE', '/FILE', 'REMINDER', '/REMINDER',
  'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  '/NOTE_CREATE', '/NOTE_UPDATE', '/NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE',
  '/RULE_SUGGEST', '/RULE_CREATE', '/RULE_UPDATE', '/RULE_DELETE',
  'TASK', '/TASK', 'TASK_STOP', '/TASK_STOP', 'TASK_UPDATE', '/TASK_UPDATE',
];
// Incremental marker detection (strip parity — conv-renderer.js). Running the
// full _hideStreamingMarkers pass on every chunk is O(n) per chunk → O(n²)
// over a long stream: the longer the answer, the laggier each chunk got, with
// four full-string regex allocations per chunk churning RAM. Instead, scan
// only the NEW text (+16-char overlap for a marker split across chunks); the
// expensive pass runs only after a real marker opening appears (file/note/
// reminder/rule generations — rare).
// ACTION_JSON joins the list: it has no '[' so the bracket-based detection
// below could never see it, which is why it streamed and then persisted as
// visible raw JSON instead of being consumed by the confirm card.
// Also matches the markdown-escaped forms (\[REMINDER, NOTE\_CREATE, ACTION\_JSON),
// which shared/control-blocks.js normalizeControlMarkers turns back into markers.
const _MARKER_OPEN_RE = /\\?\[\\?\/?(?:FILE|REMINDER|IMAGES|NOTE\\?_(?:CREATE|UPDATE|DELETE)|RULE\\?_(?:SUGGEST|CREATE|UPDATE|DELETE)|TASK(?:\\?_(?:STOP|UPDATE))?)|ACTION\\?_JSON/;

function _hideStreamingMarkers(text) {
  if (!text) return text;
  // shared/control-blocks.js owns the list — see the note there on the four
  // copies that drifted.
  let t = stripControlBlocks(text);
  const openIdx = t.search(/\[(?:\/?FILE|\/?REMINDER|\/?NOTE_(?:CREATE|UPDATE|DELETE)|\/?RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|\/?TASK(?:_STOP|_UPDATE)?)\]/);
  if (openIdx !== -1) t = t.slice(0, openIdx);
  // Half-streamed ACTION_JSON — the closing brace has not arrived yet, so the
  // complete-form replace above cannot match it.
  const actIdx = t.search(/\bACTION_JSON\s*:?/);
  if (actIdx !== -1) t = t.slice(0, actIdx);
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

// Builds a chat card for an executed note action. Reuses the reminder-card
// styling with a notes modifier so the designer can restyle independently.
const NOTE_BADGE = { CREATE: 'done', UPDATE: 'edit', DELETE: null };
function buildNoteCard(action, data) {
  // The note's title, what changed, and the added lines (src/shared/note-card.js),
  // from the block itself, so a chat reopened from history shows the same card.
  const s = noteCardSummary(action, data);
  const card = actionCard({
    kind: action === 'DELETE' ? 'gone' : 'note',
    badge: NOTE_BADGE[action],
    icon: NOTE_ICON_SVG,
    title: s.title || 'Note',
    sub: [s.sub],
  });
  withPreview(card, addedPreviewHtml(s.added));
  // CREATE/UPDATE become clickable via the note-action event; DELETE gets Undo.
  card.dataset.noteAction = action;
  const id = data && data.id != null ? String(data.id) : '';
  if (id && action !== 'DELETE') {
    // A reopened chat never gets that event: open the note by the block's id.
    card.classList.add('qmac-clickable');
    card.title = 'Open in Notes';
    card.addEventListener('click', () => {
      if (card.dataset.noteId) return;   // wired by the live event: it opens the note
      if (typeof window._qm_switchView === 'function') window._qm_switchView('notesView');
      if (typeof window._qm_openNoteById === 'function') setTimeout(() => window._qm_openNoteById(id), 0);
    });
    if (!s.title && window.electronAPI?.getNotes) fillNoteTitle(card, id, () => window.electronAPI.getNotes()).catch(() => {});
  }
  return card;
}

// Replace a simple note-UPDATE card with an expanded card showing the +/- diff
// and an Undo (revert to prior body). Falls back to a plain clickable card if
// the server didn't send prev_body.
function _wireNoteUpdateDiff(card, note) {
  if (!card || !note || note.id == null) return;
  if (note.prev_body == null) { _wireNoteCard(card, note); return; }
  const diffHtml = renderDiff(note.prev_body || '', note.body || '');
  const ex = document.createElement('div');
  ex.className = 'qmac-card qmac-col qmac-clickable';
  ex.dataset.noteId = note.id;
  ex.title = 'Open in Notes';
  ex.innerHTML =
    `<div class="qmac-crow"><span class="qmac-tile qmac-note qmac-edit">${NOTE_ICON_SVG}</span>` +
      `<div class="qmac-cbody"><span class="qmac-ctitle">${esc(note.title || 'Note')}</span>` +
        `<span class="qmac-csub">${esc(noteCardSummary('UPDATE', note).sub)}</span></div></div>` +
    (diffHtml ? `<div class="qmac-cdet">${diffHtml}</div>` : '') +
    `<div class="qmac-foot"></div>`;
  ex.addEventListener('click', () => {
    if (typeof window._qm_switchView === 'function') window._qm_switchView('notesView');
    if (typeof window._qm_openNoteById === 'function') setTimeout(() => window._qm_openNoteById(note.id), 0);
  });
  const undoBtn = cardButton({ label: 'Undo', variant: 'gh' });
  ex.querySelector('.qmac-foot').appendChild(undoBtn);
  undoBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    undoBtn.disabled = true; undoBtn.textContent = 'Restoring…';
    try {
      // No base version on purpose: undo overwrites whatever is there now.
      const r = await window.electronAPI.updateNote(note.id, note.title || 'Note', note.prev_body || '');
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
      const r = await window.electronAPI.createNote(note.title || 'Note', note.body || '');
      if (!r || r.ok === false) throw new Error((r && r.error) || 'not saved');
      card.replaceWith(actionCard({ kind: 'note', badge: 'done', icon: NOTE_ICON_SVG, title: note.title || 'Note', sub: ['Note restored'] }));
    } catch { btn.disabled = false; btn.textContent = 'Undo'; }
  });
}

// Amber reminder card with a status chip (Upcoming / Fired). One builder for
// both the live finalize path and history so they never drift.
function buildReminderCard(data, { live = false } = {}) {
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
  if (live) card.dataset.reminderPending = '1';
  return card;
}

// Which account runs a confirmed action. The server already routed it
// (server/integrations/actionProvider.js); a type only one provider has is
// that provider's either way (Microsoft 365, ADR 0043).
function _actionProvider(a) {
  if (a.type === 'save_to_drive') return 'google';
  if (a.type === 'save_to_onedrive' || a.type === 'reply_email') return 'microsoft';
  return a.provider || 'google';
}

// Confirm-first email card (send_email action). Shows To/Cc/Subject/Body and only
// sends on Send (executeAction → Gmail send-as-user). Blue mail tile, expanded.
function buildEmailCard(action) {
  const to = action.to || '', cc = action.cc || '', subject = action.subject || '', body = action.body || '';
  // reply_email (Microsoft 365, ADR 0043): a reply in the email's own thread.
  const isReply = action.type === 'reply_email';
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col';
  card.innerHTML =
    `<div class="qmac-crow"><span class="qmac-tile qmac-mail">${MAIL_ICON_SVG}</span>` +
      `<div class="qmac-cbody"><span class="qmac-ctitle">${isReply ? 'Send reply?' : 'Send email?'}</span>` +
        `<span class="qmac-csub">${esc(to)}</span></div></div>` +
    `<div class="qmac-cdet">` +
      `<div class="qmac-fld"><span class="qmac-flab">To</span><span class="qmac-fval">${esc(to)}</span></div>` +
      (cc ? `<div class="qmac-fld"><span class="qmac-flab">Cc</span><span class="qmac-fval">${esc(cc)}</span></div>` : '') +
      `<div class="qmac-fld"><span class="qmac-flab">Subject</span><span class="qmac-fval">${esc(subject)}</span></div>` +
      `<div class="qmac-fld"><span class="qmac-flab">Body</span><span class="qmac-fval qmac-quote">${esc(body).replace(/\n/g, '<br>')}</span></div>` +
      (action.attachment ? `<div class="qmac-fld"><span class="qmac-flab">Attachment</span><span class="qmac-fval qmac-att">${FILE_ICON_SVG}${esc(action.attachment)}</span></div>` : '') +
      (action.warning ? `<div class="qmac-warn">${esc(action.warning)}</div>` : '') +
    `</div>` +
    `<div class="qmac-foot"></div>`;
  const foot = card.querySelector('.qmac-foot');
  const cancelBtn = cardButton({ label: 'Cancel', variant: 'gh' });
  const sendBtn = cardButton({ label: 'Send', variant: 'pri' });
  foot.appendChild(cancelBtn);
  foot.appendChild(sendBtn);
  cancelBtn.addEventListener('click', () => {
    card.replaceWith(actionCard({ kind: 'gone', icon: MAIL_ICON_SVG, title: subject || 'Email', sub: ['Canceled'] }));
  });
  sendBtn.addEventListener('click', async () => {
    sendBtn.disabled = true; cancelBtn.disabled = true; sendBtn.textContent = 'Sending…';
    try {
      const { type, provider, ...payload } = action;
      const result = await window.electronAPI.executeAction(_actionProvider(action), action.type, payload);
      if (result && result.ok) {
        card.replaceWith(actionCard({ kind: 'mail', badge: 'done', icon: MAIL_ICON_SVG, title: subject || 'Email', sub: to ? [(isReply ? 'Replied to ' : 'Sent to ') + to] : [isReply ? 'Replied' : 'Sent'] }));
      } else {
        sendBtn.disabled = false; cancelBtn.disabled = false; sendBtn.textContent = 'Send';
        const s = card.querySelector('.qmac-csub'); if (s) s.textContent = 'Couldn’t send: ' + (result?.error || 'error');
      }
    } catch {
      sendBtn.disabled = false; cancelBtn.disabled = false; sendBtn.textContent = 'Send';
    }
  });
  return card;
}

// Confirm-first Save to Drive card (save_to_drive — "save that to my Drive"),
// and the same for OneDrive (save_to_onedrive, Microsoft 365, ADR 0043).
// The server attached the file's spec; nothing is uploaded until Save.
function buildDriveSaveCard(action) {
  const name = action.filename || (action.spec && action.spec.filename) || 'Your file';
  const ms = action.type === 'save_to_onedrive';
  const where = ms ? 'OneDrive' : 'Google Drive';
  const card = actionCard({ kind: 'file', icon: FILE_ICON_SVG, title: `Save to ${where}?`, sub: [name] });
  const slot = card.querySelector('.qmac-cact');
  const cancelBtn = cardButton({ label: 'Cancel', variant: 'gh' });
  const saveBtn = cardButton({ label: 'Save', variant: 'pri' });
  slot.appendChild(cancelBtn);
  slot.appendChild(saveBtn);
  cancelBtn.addEventListener('click', () => {
    card.replaceWith(actionCard({ kind: 'gone', icon: FILE_ICON_SVG, title: name, sub: ['Not saved'] }));
  });
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true; cancelBtn.disabled = true; saveBtn.textContent = 'Saving…';
    try {
      const { type, provider, ...payload } = action;
      const r = await window.electronAPI.executeAction(ms ? 'microsoft' : 'google', ms ? 'save_to_onedrive' : 'save_to_drive', payload);
      if (r && r.ok) {
        const done = actionCard({ kind: 'file', badge: 'done', icon: FILE_ICON_SVG, title: r.name || name, sub: [`Saved to your ${where}`] });
        if (r.link) {
          const open = cardButton({ label: ms ? 'Open in OneDrive' : 'Open in Drive' });
          open.addEventListener('click', () => { try { window.electronAPI.openExternalUrl(r.link); } catch {} });
          done.querySelector('.qmac-cact').appendChild(open);
        }
        card.replaceWith(done);
      } else {
        saveBtn.disabled = false; cancelBtn.disabled = false; saveBtn.textContent = 'Save';
        setCardSub(card, [r && r.reconnect ? `Reconnect ${ms ? 'Microsoft 365' : 'Google'} in Settings → Connect` : ('Couldn’t save: ' + ((r && r.error) || 'error'))]);
      }
    } catch {
      saveBtn.disabled = false; cancelBtn.disabled = false; saveBtn.textContent = 'Save';
    }
  });
  return card;
}

// Confirm-first calendar card (create / update / delete_calendar_event).
//
// THE OVERLAY USED TO RENDER NOTHING FOR THESE. onActionPending built a card
// for send_email and mcp_tool_call and `return`ed on anything else, so asking
// the main window to schedule something produced a proposal the user could
// never approve — the model said it had prepared an event and the UI showed no
// way to confirm it. Only the strip had a calendar card.
//
// start/end arrive as ISO with a UTC offset ("2026-09-23T13:30:00-04:00"), so
// new Date() is correct here — unlike remind_at, which is naive UTC.
function _calWhen(startIso, endIso) {
  if (!startIso) return '';
  const s = new Date(startIso);
  if (!Number.isFinite(s.getTime())) return String(startIso);
  const day = s.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const from = s.toLocaleString(undefined, { hour: 'numeric', minute: '2-digit' });
  const e = endIso ? new Date(endIso) : null;
  const to = e && Number.isFinite(e.getTime()) ? e.toLocaleString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  return `${day}, ${from}${to ? '–' + to : ''}`;
}

function buildCalendarCard(action) {
  const isDelete = action.type === 'delete_calendar_event';
  const isUpdate = action.type === 'update_calendar_event';
  const title = action.title || (action.eventId ? `Event ${action.eventId}` : 'Event');
  const when = _calWhen(action.start, action.end);
  const heading = isDelete ? 'Delete this event?' : isUpdate ? 'Update this event?' : 'Add to your calendar?';
  const doneLabel = isDelete ? 'Deleted from your calendar' : isUpdate ? 'Calendar event updated'
    : action.provider === 'microsoft' ? 'Added to your Outlook calendar' : 'Added to your Google Calendar';

  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col';
  card.innerHTML =
    `<div class="qmac-crow"><span class="qmac-tile qmac-rem">${CAL_ICON_SVG}</span>` +
      `<div class="qmac-cbody"><span class="qmac-ctitle">${esc(heading)}</span>` +
        `<span class="qmac-csub">${esc(title)}</span></div></div>` +
    `<div class="qmac-cdet">` +
      `<div class="qmac-fld"><span class="qmac-flab">Title</span><span class="qmac-fval">${esc(title)}</span></div>` +
      (when ? `<div class="qmac-fld"><span class="qmac-flab">When</span><span class="qmac-fval">${esc(when)}</span></div>` : '') +
      (action.description ? `<div class="qmac-fld"><span class="qmac-flab">Details</span><span class="qmac-fval qmac-quote">${esc(action.description)}</span></div>` : '') +
    `</div>` +
    `<div class="qmac-foot"></div>`;
  const foot = card.querySelector('.qmac-foot');
  const cancelBtn = cardButton({ label: 'Cancel', variant: 'gh' });
  const okBtn = cardButton({ label: isDelete ? 'Delete' : isUpdate ? 'Update' : 'Add', variant: 'pri' });
  foot.appendChild(cancelBtn);
  foot.appendChild(okBtn);
  cancelBtn.addEventListener('click', () => {
    card.replaceWith(actionCard({ kind: 'gone', icon: CAL_ICON_SVG, title, sub: ['Canceled'] }));
  });
  okBtn.addEventListener('click', async () => {
    okBtn.disabled = true; cancelBtn.disabled = true; okBtn.textContent = 'Working…';
    try {
      const { type: _t, provider: _p, ...payload } = action;
      const result = await window.electronAPI.executeAction(_actionProvider(action), action.type, payload);
      if (result && result.ok) {
        card.replaceWith(actionCard({ kind: 'rem', badge: 'done', icon: CAL_ICON_SVG, title, sub: [doneLabel] }));
      } else {
        okBtn.disabled = false; cancelBtn.disabled = false; okBtn.textContent = isDelete ? 'Delete' : isUpdate ? 'Update' : 'Add';
        const s = card.querySelector('.qmac-csub');
        if (s) s.textContent = 'Couldn’t do that: ' + ((result && result.error) || 'error');
      }
    } catch (e) {
      okBtn.disabled = false; cancelBtn.disabled = false; okBtn.textContent = isDelete ? 'Delete' : isUpdate ? 'Update' : 'Add';
      const s = card.querySelector('.qmac-csub');
      if (s) s.textContent = 'Couldn’t do that: ' + (e?.message || 'error');
    }
  });
  return card;
}

// Confirm-first MCP tool call card (ADR 0011) — generic, since arguments are
// arbitrary per tool/server (no fixed field layout like buildEmailCard's
// To/Cc/Subject/Body). Shows a flat key: value list; nested values are
// JSON-stringified rather than rendered recursively.
function buildMcpToolCard(action) {
  const toolName = action.toolName || '';
  const serverName = action.serverName || '';
  const args = (action.arguments && typeof action.arguments === 'object') ? action.arguments : {};
  const rows = Object.entries(args).map(([k, v]) =>
    `<div class="qmac-fld"><span class="qmac-flab">${esc(k)}</span><span class="qmac-fval">${esc(typeof v === 'string' ? v : JSON.stringify(v))}</span></div>`
  ).join('');
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-col';
  card.innerHTML =
    `<div class="qmac-crow"><span class="qmac-tile qmac-mail">🔌</span>` +
      `<div class="qmac-cbody"><span class="qmac-ctitle">Run "${esc(toolName)}"?</span>` +
        `<span class="qmac-csub">${esc(serverName)}</span></div></div>` +
    (rows ? `<div class="qmac-cdet">${rows}</div>` : '') +
    `<div class="qmac-foot"></div>`;
  const foot = card.querySelector('.qmac-foot');
  const cancelBtn = cardButton({ label: 'Cancel', variant: 'gh' });
  const sendBtn = cardButton({ label: 'Send', variant: 'pri' });
  foot.appendChild(cancelBtn);
  foot.appendChild(sendBtn);
  cancelBtn.addEventListener('click', () => {
    card.replaceWith(actionCard({ kind: 'gone', icon: '🔌', title: toolName || 'Tool call', sub: ['Canceled'] }));
  });
  sendBtn.addEventListener('click', async () => {
    sendBtn.disabled = true; cancelBtn.disabled = true; sendBtn.textContent = 'Running…';
    try {
      const result = await window.electronAPI.executeMcpToolCall(action.mcpServerId, toolName, args);
      if (result && result.ok) {
        card.replaceWith(actionCard({ kind: 'mail', badge: 'done', icon: '🔌', title: toolName || 'Tool call', sub: serverName ? ['Ran on ' + serverName] : ['Done'] }));
      } else {
        sendBtn.disabled = false; cancelBtn.disabled = false; sendBtn.textContent = 'Send';
        const s = card.querySelector('.qmac-csub'); if (s) s.textContent = 'Couldn’t run: ' + (result?.error || 'error');
      }
    } catch {
      sendBtn.disabled = false; cancelBtn.disabled = false; sendBtn.textContent = 'Send';
    }
  });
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
      await window.electronAPI.dismissReminder(reminder.id);
      const title = reminder.title || card.querySelector('.qmac-ctitle')?.textContent || 'Reminder';
      const gone = actionCard({ kind: 'gone', icon: REMINDER_ICON_SVG, title, sub: [inRun ? 'Reminder removed' : 'Dismissed'] });
      if (inRun) gone.classList.add('qmrun-row');
      card.replaceWith(gone);
    } catch { btn.disabled = false; btn.textContent = inRun ? 'Undo' : 'Dismiss'; }
  });
}

const _pendingReminderActions = [];
function reconcileReminderActions() {
  for (let i = 0; i < _pendingReminderActions.length; ) {
    const { reminder } = _pendingReminderActions[i];
    if (!reminder || reminder.id == null) { _pendingReminderActions.splice(i, 1); continue; }
    const cards = document.querySelectorAll('.qmac-card[data-reminder-pending]:not([data-reminder-id])');
    if (cards.length) { _wireReminderCard(cards[cards.length - 1], reminder); _pendingReminderActions.splice(i, 1); }
    else { i++; }
  }
}

// Post-stream note-action events carry the real note id; they can arrive EITHER
// before or after the card is in the DOM (the card is built when the word queue
// finishes draining), so we queue them and reconcile against unbound cards from
// both sides. This fixes update cards that previously missed their event.
const _pendingNoteActions = [];

function _noteActionTag(action) {
  return action === 'note_updated' ? 'UPDATE' : action === 'note_deleted' ? 'DELETE' : 'CREATE';
}

function _wireNoteCard(card, note) {
  if (!card || !note || note.id == null) return;
  card.dataset.noteId = note.id;
  card.classList.add('qmac-clickable');
  card.title = 'Open in Notes';
  card.addEventListener('click', () => {
    if (typeof window._qm_switchView === 'function') window._qm_switchView('notesView');
    if (typeof window._qm_openNoteById === 'function') {
      // note ids are UUIDs — pass the raw string (parseInt would mangle it)
      setTimeout(() => window._qm_openNoteById(card.dataset.noteId), 0);
    }
  });
}

function reconcileNoteActions() {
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

// Appends one card per note block found in the AI's full response text.
function renderNoteCards(fullText, container, beforeEl = null) {
  const re = new RegExp(NOTE_BLOCK_RE.source, 'g');
  let m;
  while ((m = re.exec(fullText)) !== null) {
    let data = null;
    try { data = JSON.parse(m[2]); } catch {}
    const card = buildNoteCard(m[1], data);
    if (beforeEl) container.insertBefore(card, beforeEl);
    else container.appendChild(card);
  }
}

function _ruleUid() { return 'rule_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// Persist a suggested rule into settings.writingRules — the same data the
// Styles & Rules tab itself reads/writes (saveSettings syncs to the server,
// which busts the AI's rules cache). Returns the saved rule object.
async function _saveSuggestedRule(name, instructions, appScope) {
  const settings = await window.electronAPI.getSettings().catch(() => ({}));
  const existing = Array.isArray(settings && settings.writingRules) ? settings.writingRules : [];
  const rule = { id: _ruleUid(), name, instructions, appScope: appScope || null, addedAt: Date.now() };
  await window.electronAPI.saveSettings({ writingRules: [rule, ...existing] });
  return rule;
}

// "Only on Slack" style badge text for a scoped rule, blank for a global one.
function _ruleScopeLabel(appScope) {
  if (!appScope) return '';
  const label = String(appScope).charAt(0).toUpperCase() + String(appScope).slice(1);
  return ` · only on ${esc(label)}`;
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
    const settings = await window.electronAPI.getSettings().catch(() => ({}));
    const rules = Array.isArray(settings && settings.writingRules) ? settings.writingRules.slice() : [];
    const idx = rules.findIndex(r => r && r.id === rule.id);
    if (action === 'rule_deleted') {
      if (idx !== -1) { rules.splice(idx, 1); await window.electronAPI.saveSettings({ writingRules: rules }); }
    } else {
      if (idx !== -1) rules[idx] = rule; else rules.unshift(rule);
      await window.electronAPI.saveSettings({ writingRules: rules });
    }
  } catch {}
}

// Builds a chat card for a rule action. SUGGEST never persists on its own — it
// renders Save/Dismiss buttons, and only the Save click writes the rule
// (mirrors how the Styles & Rules tab itself saves one). CREATE/UPDATE/DELETE
// reuse the reminder-card layout with a rule modifier, same as notes.
// Plain "only on <App>" scope part for a card's meta (no leading dot — the
// action card renders the dot separator between meta parts itself).
function _ruleScopeName(appScope) {
  if (!appScope) return '';
  return `only on ${String(appScope).charAt(0).toUpperCase()}${String(appScope).slice(1)}`;
}

function buildRuleCard(action, data) {
  const name = (data && data.name) || 'Rule';

  if (action === 'SUGGEST') {
    const instructions = (data && data.instructions) || '';
    const appScope = (data && data.appScope) || null;
    // Expanded (.col) card: header row + rule preview + Dismiss/Save footer.
    const card = document.createElement('div');
    card.className = 'qmac-card qmac-col';
    card.innerHTML =
      `<div class="qmac-crow"><span class="qmac-tile qmac-rule">${RULE_ICON_SVG}</span>` +
        `<div class="qmac-cbody"><span class="qmac-ctitle">${esc(name)}</span>` +
          `<span class="qmac-csub">Suggested rule${_ruleScopeLabel(appScope)}</span></div></div>` +
      (instructions ? `<div class="qmac-cdet"><div class="qmac-fld"><span class="qmac-flab">Rule</span><span class="qmac-fval">${esc(instructions)}</span></div></div>` : '') +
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
  // historical cards (reopening a past conversation, long after any live
  // rule-action event could ever arrive) clickable too, not just fresh ones.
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

function _wireRuleCard(card) {
  if (!card) return;
  card.classList.add('qmac-clickable');
  card.title = 'Open in Styles & Rules';
  card.addEventListener('click', () => _goToRulesTab());
}

// Switch to Styles & Rules AND force the Rules sub-tab (switchView's own
// runViewInit → _qm_loadStyleView() runs with no tab arg and would otherwise
// leave whatever tab was last active — usually Styles, which is what a rule
// card click should never land on).
function _goToRulesTab() {
  switchView('styleView');
  if (typeof window._qm_openRulesTab === 'function') setTimeout(() => window._qm_openRulesTab(), 0);
}

// Appends one card per rule block found in the AI's full response text.
function renderRuleCards(fullText, container, beforeEl = null) {
  for (const { action, data } of _extractRuleBlocks(fullText).rules) {
    const card = buildRuleCard(action, data);
    if (beforeEl) container.insertBefore(card, beforeEl);
    else container.appendChild(card);
  }
}

/* ══ IPC ══ */
window.electronAPI.onActivated(() => {
  updateHome();
});
window.electronAPI.onOpenSettings(() => switchView('settingsView'));
try { window.electronAPI.onOpenRulesTab(() => _goToRulesTab()); } catch {}
window.electronAPI.onChatHistoryUpdated(() => updateHome());
try {
  window.electronAPI.onClearUserData(() => {
    ['qm_stats', 'qm_favs', 'qm_theme', 'qm_imported_convs', 'qm_active_conv_id'].forEach(k => localStorage.removeItem(k));
    updateHome();
    renderImportedConvs();
  });
} catch(e) { console.warn('[ipc] onClearUserData register failed:', e); }
try { window.electronAPI.onSettingsUpdated(() => { loadSettings(); }); } catch(e) { console.warn('[ipc] onSettingsUpdated register failed:', e); }
try {
  window.electronAPI.onUserDataLoaded(data => {
    if (data._stats) localStorage.setItem('qm_stats', JSON.stringify(data._stats));
    if (data._favs)  localStorage.setItem('qm_favs',  JSON.stringify(data._favs));
    if (data._activeConvId) localStorage.setItem('qm_active_conv_id', data._activeConvId);
    updateHome();
  });
} catch(e) { console.warn('[ipc] onUserDataLoaded register failed:', e); }

window.electronAPI.onDictationTranscript(p => {
  const { text, rawText, mode, app, micDurationMs } = p || {};
  if (!text?.trim()) return;
  const clean = text.trim();
  const wordCount = clean.split(/\s+/).length;
  const intent = (mode === 'command' || mode === 'follow-up') ? 'ai' : 'dictation';
  recCmd(intent, clean, wordCount, undefined, app, { spoken: true });
  // Track word corrections and dictionary fixes
  if (mode === 'dictation' && rawText && rawText !== clean) {
    try {
      const dictWords = JSON.parse(localStorage.getItem('qm_dict_words') || '[]');
      recFixes(rawText, clean, dictWords);
    } catch {}
  }
  // Track speaking speed (WPM)
  if (mode === 'dictation' && micDurationMs) {
    recDictationSpeed(wordCount, micDurationMs);
  }
});

// Typed commands/chats (strip + overlay) — voice records via onDictationTranscript
// above; this covers TYPED input so Insights counts all usage, not just voice.
window.electronAPI.onCommandRecorded(p => {
  const { intent, command, wordCount, app } = p || {};
  if (!command?.trim()) return;
  const wc = wordCount || command.trim().split(/\s+/).filter(Boolean).length;
  recCmd(intent || 'general', command.trim(), wc, undefined, app);
});

window.electronAPI.onDictationResult(({ transcript, result, intent: realIntent }) => {
  if (!transcript || !result) return;
  try {
    const s = getStats();
    if (!s.history) return;
    const entry = s.history.find(h => h.command === transcript && !h.result);
    if (entry) {
      // The Home feed shows it as text: a draft's words, never its markers (ADR 0039).
      entry.result = stripDraftMarkers(result);
      // Update intent from generic 'ai' to the real AI-detected intent (rewrite, reply, etc.)
      if (realIntent && entry.intent === 'ai') {
        if (!s.intentCounts) s.intentCounts = {};
        s.intentCounts['ai'] = Math.max((s.intentCounts['ai'] || 0) - 1, 0);
        s.intentCounts[realIntent] = (s.intentCounts[realIntent] || 0) + 1;
        reclassifyCmd(s, entry, realIntent);   // Insights' per-day kinds and phrases
        entry.intent = realIntent;
      }
      saveStats(s);
      updateHome();
    }
  } catch {}
});

/* ══ THE ACCOUNT: the photo at the top bar's far right ══ */
async function populateProfile() {
  try {
    const user = await window.electronAPI.getAuthUser();
    if (!user) return;
    const name = user.name || user.email?.split('@')[0] || '';
    const email = user.email || '';
    const initials = name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2) || '?';

    // Just the photo, beside the bell (2026-10-23): hovering it names the
    // account, name and email whole.
    const profileEl = $('topbarProfile');
    if (profileEl) profileEl.title = [name, email].filter(Boolean).join('\n');

    // Show photo or initials
    const avatarUrl = user.avatar_url || null;
    const el = $('profileAvatarSmall');
    if (el) {
      if (avatarUrl) {
        el.textContent = '';
        el.style.backgroundImage = `url(${avatarUrl})`;
        el.style.backgroundSize = 'cover';
        el.style.backgroundPosition = 'center';
      } else {
        el.style.backgroundImage = '';
        el.textContent = initials;
      }
    }

    // Also set profileName/Email for dropdown compat
    const pName = $('profileName');
    const pEmail = $('profileEmail');
    const pAvLg = $('profileAvatarLg');
    if (pName) pName.textContent = name;
    if (pEmail) pEmail.textContent = email;
    if (pAvLg) {
      if (avatarUrl) {
        pAvLg.textContent = '';
        pAvLg.style.backgroundImage = `url(${avatarUrl})`;
        pAvLg.style.backgroundSize = 'cover';
        pAvLg.style.backgroundPosition = 'center';
      } else {
        pAvLg.style.backgroundImage = '';
        pAvLg.textContent = initials;
      }
    }

    // Store for greeting
    State.userName = name;
  } catch (e) { console.warn('[profile] failed:', e); }
}
populateProfile();

// The profile photo is pulled from the cloud asynchronously after sign-in (and
// can change when updated on another device). When main reports the updated user
// via 'auth-user-changed', re-render the top bar's photo + profile so a photo
// saved on a different computer appears without needing a restart.
try {
  window.electronAPI.onAuthUserChanged?.(() => {
    populateProfile();
    if (typeof window._qm_loadProfile === 'function') { try { window._qm_loadProfile(); } catch {} }
  });
} catch {}

/* ══ BANNER + SEARCH (hidden compat) ══ */
try {
  const feedSearch = $('feedSearch');
  if (feedSearch) feedSearch.addEventListener('input', e => renderHomeFeed(e.target.value.trim()));
} catch {}

/* ══ NEW CHAT BUTTON (Home page) ══ */
try {
  $('homeNewChatBtn')?.addEventListener('click', () => {
    // Switch to Chats view, Chat tab, focus input
    switchView('historyView');
    // Activate Chat tab
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.chats-tab[data-chats-tab="chat"]')?.classList.add('active');
    if ($('chatsHistoryPanel')) $('chatsHistoryPanel').style.display = 'none';
    if ($('chatsChatPanel')) $('chatsChatPanel').style.display = '';
    // Focus input field
    setTimeout(() => $('chatsInputField')?.focus(), 50);
  });
} catch {}

/* ══ CONTINUE BUTTON ══ */
try {
  $('homeActiveContinue')?.addEventListener('click', () => {
    // Opens the strip with the active conversation
    window.electronAPI.openStrip?.();
  });
} catch {}

/* ══ SIDEBAR PROFILE MENU ══ */
try {
  $('sidebarProfileMenu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('profileDropdown')?.classList.toggle('open');
  });
  // The photo beside the bell opens the account menu (account-menu.js), whose
  // Manage account goes to the Profile view.
  // "Profile" item in the profile dropdown
  $('profileDropdownBtn')?.addEventListener('click', () => {
    $('profileDropdown')?.classList.remove('open');
    switchView('profileView');
  });
} catch {}

/* ══ SIDEBAR COLLAPSE ══ */
try {
  $('sidebarCollapseBtn')?.addEventListener('click', () => {
    document.querySelector('.sidebar')?.classList.toggle('collapsed');
  });
} catch {}

/* ══ WINDOWS CUSTOM WINDOW CONTROLS ══ */
try {
  $('winMinBtn')?.addEventListener('click', () => window.electronAPI.minimizeWindow());
  $('winMaxBtn')?.addEventListener('click', () => window.electronAPI.maximizeWindow());
  $('winCloseBtn')?.addEventListener('click', () => window.electronAPI.closeWindow());
} catch {}


/* ══ OVERLAY CHAT ══ */
(function initOverlayChat() {
  const inputField = $('chatsInputField');
  const micBtn     = $('chatsMicBtn');
  const sendBtn    = $('chatsSendBtn');
  const emptyState = $('chatsChatEmpty');
  const msgList    = $('chatsMessages');
  if (!inputField || !sendBtn) return;

  let _streaming = false;
  let _currentAiBubble = null;
  /** Web citations for the answer in flight. Declared beside the bubble it
   *  belongs to, because both the stream-done re-render and the sources handler
   *  read it and they can fire in either order. */
  let _chatSources = null;
  let _currentAiFullText = ''; // full accumulated text including [FILE]/[REMINDER] blocks
  let _streamHasMarker = false;    // a real [FILE]/[NOTE_*]/... opening has been seen this response
  let _streamMarkerScanFrom = 0;   // how far the incremental marker scan has covered
  let _hasConversation = false;
  let _silentMeetingCtx = null;
  const newBtn = $('chatsNewBtn');
  const attachBtn = $('chatsAttachBtn');
  const stopBtn = $('chatsStopBtn');

  // ── Jump-to-bottom button + auto-hiding scrollbar ──
  const _scrollBtn = $('chatsScrollBtn');
  // Programmatic-scroll guard. A scrollTop write fires its scroll event
  // ASYNCHRONOUSLY (next render pass), so a boolean cleared in a microtask is
  // gone before the event arrives — our own follow/tween scrolls then read as
  // user scrolling and instantly detached the follow ("moves one sentence and
  // stops"). A short timestamp window survives until the event dispatches.
  let _progScrollTs = 0;
  const _markProgScroll = () => { _progScrollTs = performance.now(); };
  const _isProgScroll = () => performance.now() - _progScrollTs < 80;
  let _scrollbarHideTimer = null;
  function _atBottomList() {
    return (msgList.scrollHeight - msgList.clientHeight - msgList.scrollTop) <= 30;
  }
  function _updateScrollBtn() {
    if (!_scrollBtn) return;
    const scrollable = msgList.scrollHeight > msgList.clientHeight + 4;
    _scrollBtn.classList.toggle('show', scrollable && !_atBottomList());
    _scrollBtn.classList.toggle('generating', _streaming); // dots while generating, ↓ when done
  }
  function _flashScrollbar() {
    msgList.classList.add('scrolling');
    clearTimeout(_scrollbarHideTimer);
    _scrollbarHideTimer = setTimeout(() => msgList.classList.remove('scrolling'), 1000);
  }
  function _jumpListToBottom() {
    _userScrolledUp = false;
    // Mid-stream ("…" state): don't run a one-shot tween — just re-attach and
    // let the follow loop glide down and KEEP following. (The tween's scroll
    // events also raced the follow loop's prog-flag clearing and got misread
    // as user scrolling, which instantly re-detached.)
    if (_streaming) { _startFollowLoop(); _updateScrollBtn(); return; }
    // Idle (↓ state): smooth eased glide to the bottom (300ms easeOutCubic).
    // The prog flag is set per frame so each scroll event is correctly ours.
    const start = msgList.scrollTop;
    const t0 = performance.now();
    const DUR = 300;
    const ease = t => 1 - Math.pow(1 - t, 3);
    const step = (now) => {
      const t = Math.min(1, (now - t0) / DUR);
      const target = msgList.scrollHeight - msgList.clientHeight;
      _markProgScroll();
      msgList.scrollTop = start + (target - start) * ease(t);
      if (t < 1) requestAnimationFrame(step);
      else _updateScrollBtn();
    };
    requestAnimationFrame(step);
  }
  if (_scrollBtn) _scrollBtn.addEventListener('click', _jumpListToBottom);

  // + button — open context picker popup (apps, browser tabs, files, meetings)
  attachBtn?.addEventListener('click', () => togglePicker());

  // Mic button — notify main so strip mic gets disabled while overlay mic is active
  let _overlayMicRecording = false;
  let _meetingRecording = false;
  try {
    window.electronAPI.onMeetingRecordingChanged((data) => {
      _meetingRecording = data.recording;
      if (micBtn) {
        micBtn.disabled = data.recording;
        micBtn.style.opacity = data.recording ? '0.35' : '';
        micBtn.style.pointerEvents = data.recording ? 'none' : '';
        micBtn.title = data.recording ? 'Mic disabled during meeting recording' : '';
      }
    });
  } catch {}

  // ── VOICE INPUT ───────────────────────────────────────────────────────────
  // Click to speak, click again to send. Same shape as the strip's command mic
  // (src/strip/mic.js): MediaRecorder → one transcribe round trip → the same
  // spoken-correction and disfluency cleanup, so "scratch that" behaves
  // identically on both surfaces. The transcript is auto-sent rather than left
  // in the box — the point of talking to it is not having to reach for the
  // keyboard to finish.
  let _micRec = null;
  let _micStream = null;
  let _micCancelled = false;
  // A MASHED MIC, as in the strip's (src/strip/mic.js). Nothing shows while the
  // mic opens, so a second click then started a SECOND recording: two at once,
  // and the first was never stopped (the mic stayed on). Now a click while the
  // mic opens is a stop, and the take is dropped the moment it opens.
  let _micStarting = false, _micStopPending = false;

  // ── The listening UI ──
  // Clicking the mic used to change nothing on screen. Three signals now, each
  // answering a different question the user actually has: the red dot + label
  // ("is it on?"), bars driven by the real analyser ("can it hear me?"), and
  // an elapsed timer ("how long have I been talking?").
  const inputBar   = $('chatsInputBar');
  const listenBars = $('chatsListenBars');
  const listenLbl  = $('chatsListenLabel');
  const listenTime = $('chatsListenTime');
  let _levelCtx = null, _levelRaf = null, _timerInt = null, _startedAt = 0;

  function _fmtElapsed(ms) {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  /** Bars that move with the voice. A canned animation would say "recording"
   *  just as loudly when the mic is muted or pointed at nothing — the whole
   *  value of a level meter is that it can show you it hears NOTHING. */
  function _startLevelMeter(stream) {
    const spans = listenBars ? [...listenBars.querySelectorAll('span')] : [];
    if (!spans.length) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      _levelCtx = new Ctx();
      const src = _levelCtx.createMediaStreamSource(stream);
      const analyser = _levelCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.7;
      src.connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      // One band per bar, low→high, so the meter looks like speech rather than
      // four copies of the same number.
      const band = Math.max(1, Math.floor(bins.length / (spans.length * 2)));
      const tick = () => {
        analyser.getByteFrequencyData(bins);
        spans.forEach((el, i) => {
          let sum = 0;
          for (let k = i * band; k < (i + 1) * band; k++) sum += bins[k] || 0;
          const level = Math.min(1, (sum / band) / 140);
          el.style.transform = `scaleY(${(0.3 + level * 2.4).toFixed(2)})`;
        });
        _levelRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch { /* no meter is survivable; the dot and timer still say it's live */ }
  }

  function _stopLevelMeter() {
    if (_levelRaf) { cancelAnimationFrame(_levelRaf); _levelRaf = null; }
    // CLOSE the context: a live AudioContext holding a MediaStreamSource keeps
    // the OS mic device — and the macOS mic indicator — open for the life of
    // the process even after the tracks are stopped (same trap the strip's VAD
    // context documents).
    try { _levelCtx?.close(); } catch {}
    _levelCtx = null;
    try { listenBars?.querySelectorAll('span').forEach(el => { el.style.transform = ''; }); } catch {}
  }

  function _setMicState(on) {
    _overlayMicRecording = on;
    micBtn?.classList.toggle('active', on);
    inputBar?.classList.toggle('recording', on);
    if (!on) inputBar?.classList.remove('transcribing');
    if (micBtn) micBtn.title = on ? 'Stop and send' : 'Voice input';
    clearInterval(_timerInt); _timerInt = null;
    if (on) {
      if (listenLbl) listenLbl.textContent = 'Listening…';
      _startedAt = Date.now();
      if (listenTime) listenTime.textContent = '0:00';
      _timerInt = setInterval(() => {
        if (listenTime) listenTime.textContent = _fmtElapsed(Date.now() - _startedAt);
      }, 1000);
    }
  }

  /** Stopped talking → the answer is on its way. The gap used to be silent,
   *  and silence right after an action reads as failure. */
  function _setTranscribing() {
    inputBar?.classList.add('transcribing');
    if (listenLbl) listenLbl.textContent = 'Transcribing…';
  }

  function _releaseMic() {
    _stopLevelMeter();
    try { _micStream?.getTracks().forEach(t => t.stop()); } catch {}
    _micStream = null;
    _micRec = null;
  }

  async function _startVoiceInput() {
    if (_micRec || _micStarting) return;
    _micStarting = true;
    _micStopPending = false;
    let mimeType = '';
    try {
      const stream = await acquireMic({
        echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        channelCount: 1, sampleRate: { ideal: 16000 },
      });
      _micStarting = false;
      if (_micStopPending) {
        // Clicked again while the mic was opening: taken back before a word
        // could be said. No recorder, nothing on screen, nothing sent.
        _micStopPending = false;
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      _micStream = stream;
      mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      // THIS take's recorder and chunks: the stop timer and onstop read these.
      const rec = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 128000 });
      const chunks = [];
      _micRec = rec;
      _micCancelled = false;
      rec.ondataavailable = e => { if (e.data?.size > 0) chunks.push(e.data); };
      rec.onstop = async () => {
        const cancelled = _micCancelled;
        // The DEVICE goes now — the mic indicator must not outlive the
        // recording — but the listening UI stays up through transcription, so
        // the bar does not blink back to an empty composer and then fill in.
        _releaseMic();
        try { window.electronAPI.overlayMicStopped(); } catch {}
        if (cancelled || !chunks.length) { _setMicState(false); return; }
        _setTranscribing();
        try {
          const blob = new Blob(chunks, { type: mimeType });
          const data = await window.electronAPI.transcribeAudio(await blob.arrayBuffer(), mimeType);
          const text = capitalizeFirst(cleanDisfluencies(applyVoiceEdits((data?.transcript || '').trim())));
          _setMicState(false);
          if (text) { _switchToChatTab(); sendMessage(text); }
          // Heard nothing at all — say so. Dropping silently back to an empty
          // composer is indistinguishable from a bug.
          else showOk('Didn’t catch that — try again');
        } catch (e) {
          console.warn('[overlay-mic] transcribe failed:', e?.message);
          _setMicState(false);
          showOk('Couldn’t transcribe that');
        }
      };
      rec.start(250);
      _setMicState(true);
      _startLevelMeter(stream);
      try { window.electronAPI.overlayMicStarted(); } catch {}
    } catch (err) {
      _micStarting = false;
      _micStopPending = false;
      _releaseMic();
      _setMicState(false);
      // A DENIED mic gets the explainer from main; a MISSING one (no input
      // device at all) is not a permission problem and must stay quiet.
      const missing = err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError' || err?.name === 'OverconstrainedError';
      if (!missing) { try { window.electronAPI.micPermissionDenied?.(); } catch {} }
    }
  }

  function _stopVoiceInput({ cancel = false } = {}) {
    if (_micStarting) { _micStopPending = true; return; }
    const rec = _micRec;
    if (!rec) return;
    // A cancel after a stop still throws the take away; a stop after a cancel
    // never sends it.
    if (cancel) _micCancelled = true;
    if (rec._stopAsked) return;   // one stop per take
    rec._stopAsked = Date.now();
    // The 300ms delay is the strip's, for the same reason: the OS audio
    // pipeline needs a beat to flush the last syllables into the recorder, and
    // stopping on the click loses the end of the sentence. THIS recorder: the
    // timer used to stop whichever one `_micRec` named when it fired. Cancel,
    // cancel, and a new take straight away, and the second timer stopped the
    // new take, which was then sent as a message.
    setTimeout(() => { try { if (rec.state !== 'inactive') rec.stop(); } catch {} }, 300);
  }

  micBtn?.addEventListener('click', () => {
    if (_meetingRecording) return;
    if (_overlayMicRecording || _micStarting) _stopVoiceInput();
    else _startVoiceInput();
  });
  // ✓ sits in the mic's slot — the cursor is already there, having just
  // clicked it — and × in the send slot. Same arrangement as the mini strip's
  // listening pill, so the gesture transfers between the two surfaces.
  $('chatsListenConfirm')?.addEventListener('click', () => _stopVoiceInput());
  $('chatsListenCancel')?.addEventListener('click', () => _stopVoiceInput({ cancel: true }));
  // Escape while recording throws the take away instead of sending it.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && _overlayMicRecording) { e.stopPropagation(); _stopVoiceInput({ cancel: true }); }
  }, true);

  // Strip mic exclusion — disable overlay mic while strip is recording
  try {
    window.electronAPI.onStripMicActive(() => {
      if (micBtn) { micBtn.disabled = true; micBtn.style.opacity = '0.35'; micBtn.style.pointerEvents = 'none'; }
    });
    window.electronAPI.onStripMicIdle(() => {
      if (micBtn) { micBtn.disabled = false; micBtn.style.opacity = ''; micBtn.style.pointerEvents = ''; }
    });
  } catch {}

  // Stop button — cancel streaming
  stopBtn?.addEventListener('click', () => {
    if (!_streaming) return;
    window.electronAPI.overlayChatCancel();
    _streaming = false;
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) thinking.remove();
    // Finalize the partial answer cleanly (final markdown, no stream cursor).
    // _finishOverlayDone nulls _currentAiBubble, and the chunk handler ignores
    // anything that arrives after _streaming flips false.
    if (_overlayWordTimer) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; }
    if (_currentAiBubble) { _currentAiBubble._qmFull = _currentAiFullText; _currentAiBubble._qmResumed = false; }
    _finishOverlayDone();
    _showStopBtn(false);
    _updateScrollBtn();
  });

  function _showStopBtn(show) {
    // Mic stays on the left; the right side toggles between send and stop.
    if (stopBtn) stopBtn.style.display = show ? 'flex' : 'none';
    if (sendBtn) sendBtn.style.display = show ? 'none' : 'flex';
  }

  // Track whether the user has scrolled up during streaming so auto-scroll doesn't fight them
  let _userScrolledUp = false;
  msgList.addEventListener('scroll', () => {
    if (_isProgScroll()) return;        // ignore our own follow/tween scrolls
    const distFromBottom = msgList.scrollHeight - msgList.clientHeight - msgList.scrollTop;
    _userScrolledUp = distFromBottom > 30;
    // Update AFTER the detach state changes so the button reflects this event.
    _flashScrollbar();
    _updateScrollBtn();
  });
  // While the follow loop writes every frame, its prog window would swallow a
  // real nudge's scroll events too — so an upward wheel detaches DIRECTLY.
  msgList.addEventListener('wheel', (e) => {
    if (e.deltaY < 0) { _userScrolledUp = true; _updateScrollBtn(); }
  }, { passive: true });
  function _scrollToBottom() {
    if (_userScrolledUp) return;
    _markProgScroll();
    msgList.scrollTop = msgList.scrollHeight;
  }

  // ── Auto-follow while streaming ──
  // Eased per-frame chase of the bottom while the answer grows. Any upward
  // nudge sets _userScrolledUp (scroll listener below) and pauses this — the
  // "…" button takes over; scrolling back to the bottom or clicking the button
  // re-attaches. The loop dies on its own when streaming ends.
  let _followRaf = null;
  function _startFollowLoop() {
    if (_followRaf) return;
    const step = () => {
      _followRaf = null;
      if (!_streaming) { _updateScrollBtn(); return; }
      if (!_userScrolledUp) {
        const target = msgList.scrollHeight - msgList.clientHeight;
        const d = target - msgList.scrollTop;
        if (d > 0.5) {
          _markProgScroll();
          msgList.scrollTop = msgList.scrollTop + Math.max(0.5, d * 0.12);
        }
      }
      _followRaf = requestAnimationFrame(step);
    };
    _followRaf = requestAnimationFrame(step);
  }

  // Paste images into chat — attaches as file context (supports multiple)
  let _pastedImages = [];
  inputField.addEventListener('paste', e => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageItems = [...items].filter(i => i.type.startsWith('image/'));
    if (imageItems.length === 0) return;
    e.preventDefault();
    let pending = imageItems.length;
    imageItems.forEach(item => {
      const blob = item.getAsFile();
      if (!blob) { pending--; return; }
      const reader = new FileReader();
      reader.onload = () => {
        const base64 = reader.result.split(',')[1];
        const ext = blob.type.split('/')[1] || 'png';
        const imgNum = _pastedImages.length + 1;
        const name = `pasted-image-${imgNum}.${ext}`;
        _pastedImages.push({ type: 'image', name, mimeType: blob.type, base64, content: null, preview: null });
        pending--;
        if (pending <= 0) {
          const combined = _pastedImages.length === 1
            ? _pastedImages[0]
            : { ..._pastedImages[0], name: `${_pastedImages.length} images`, _allImages: _pastedImages };
          setAttachedFile(combined);
        }
      };
      reader.readAsDataURL(blob);
    });
  });

  // Mic (left) and send (right) are both always visible (like the mini strip).
  // Send is gray/disabled when the field is empty, blue when there's text to send.
  const _refreshSendState = () => { if (sendBtn) sendBtn.disabled = inputField.value.trim().length === 0; };
  inputField.addEventListener('input', _refreshSendState);
  _refreshSendState(); // start disabled (empty)

  // The input is a <textarea> so Shift+Enter makes a new line (Enter still sends).
  // Textareas don't grow on their own — auto-size to the content up to the CSS
  // max-height (160px), then it scrolls. Exposed so the send path can reset it.
  const _autoSize = () => {
    inputField.style.height = 'auto';
    inputField.style.height = Math.min(inputField.scrollHeight, 160) + 'px';
  };
  inputField.addEventListener('input', _autoSize);
  window._qmResetChatInputHeight = () => { inputField.style.height = 'auto'; };

  // New chat button — reset everything. The thread swipes up and fades out
  // first (same 180ms feel as the mini strip's new-chat), then clears.
  newBtn?.addEventListener('click', () => {
    if (!_hasConversation) return; // already a new chat
    if (_streaming) { window.electronAPI.overlayChatCancel(); _streaming = false; }
    const _reset = () => {
      _currentAiBubble = null;
      _currentAiFullText = '';
      _hasConversation = false;
      if (msgList) { msgList.classList.remove('chat-swipe-up'); msgList.innerHTML = ''; msgList.style.display = 'none'; delete msgList.dataset.taskId; }
      if (emptyState) emptyState.style.display = '';
      if (newBtn) newBtn.style.display = 'none';
      clearAllContext();
      window.electronAPI.overlayChatNew();
      inputField.focus();
    };
    if (msgList && msgList.innerHTML && msgList.style.display !== 'none') {
      msgList.classList.add('chat-swipe-up');
      setTimeout(_reset, 180);
    } else {
      _reset();
    }
  });

  // ── User-bubble context chips — shared by live send and history replay ──
  // At most 2 chips are shown; the rest collapse into a "+N" chip whose hover
  // tooltip lists them with their icons (the mini strip's overflow design).
  const _CHIP_MONITOR_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  const _MSG_CHIPS_VISIBLE = 2;
  function _buildMsgChipRow(chips) {
    const list = (chips || []).filter(c => c && (c.label || c.title));
    if (!list.length) return null;
    const row = document.createElement('div');
    row.className = 'chat-msg-chips';
    const _mkIcon = (c) => {
      if (c.icon && /^data:image\//.test(c.icon)) {
        const img = document.createElement('img');
        img.className = 'chat-msg-chip-icon';
        img.src = c.icon;
        img.onerror = () => img.remove();
        return img;
      }
      const mon = document.createElement('span');
      mon.className = 'chat-msg-chip-icon';
      mon.style.display = 'inline-flex';
      mon.innerHTML = _CHIP_MONITOR_SVG;
      return mon;
    };
    list.slice(0, _MSG_CHIPS_VISIBLE).forEach(c => {
      const chip = document.createElement('span');
      chip.className = 'chat-msg-chip';
      chip.title = c.title || c.label || '';
      chip.appendChild(_mkIcon(c));
      const lbl = document.createElement('span');
      lbl.className = 'chat-msg-chip-label';
      lbl.textContent = c.label || c.title || '';
      chip.appendChild(lbl);
      row.appendChild(chip);
    });
    const hidden = list.slice(_MSG_CHIPS_VISIBLE);
    if (hidden.length > 0) {
      const ov = document.createElement('span');
      ov.className = 'chat-msg-chip chat-msg-chip-overflow';
      ov.textContent = `+${hidden.length}`;
      let tip = null;
      ov.addEventListener('mouseenter', () => {
        tip = document.createElement('div');
        tip.className = 'chat-msg-overflow-tip';
        hidden.forEach(c => {
          const item = document.createElement('div');
          item.className = 'chat-msg-overflow-item';
          item.appendChild(_mkIcon(c));
          const lbl = document.createElement('span');
          lbl.textContent = c.title || c.label || '';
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
    return row;
  }

  function sendMessage(text) {
    if (!text?.trim() || _streaming) return;
    _streaming = true;
    const msg = text.trim();
    // A new question: the answer above it is no longer the one to continue.
    retireCutNotices(msgList);
    inputField.value = '';
    inputField.style.height = 'auto';   // collapse the grown textarea back to one row
    _refreshSendState(); // back to gray/disabled after clearing
    _showStopBtn(true);

    // Show messages, hide empty state, show new chat button
    if (emptyState) emptyState.style.display = 'none';
    if (msgList) msgList.style.display = 'flex';
    if (!_hasConversation) {
      _hasConversation = true;
      if (newBtn) { newBtn.style.display = ''; newBtn.style.animation = 'none'; void newBtn.offsetWidth; newBtn.style.animation = ''; }
    }

    // Capture context chips before clearing
    const msgChips = getContextChipsForMessage();
    const ctxPayload = getContextPayload();
    const fileContext = ctxPayload?.file || undefined;

    // Add user bubble with nested context chips
    const userDiv = document.createElement('div');
    userDiv.className = 'chat-msg chat-msg-user';
    const bubble = document.createElement('div');
    bubble.className = 'chat-msg-bubble';

    // Uploaded images render as inline previews on their own row above the chips.
    if (msgChips.length > 0) {
      const images = msgChips.filter(c => c.imageData);
      const rest   = msgChips.filter(c => !c.imageData);

      if (images.length > 0) {
        const imgRow = document.createElement('div');
        imgRow.className = 'chat-msg-images';
        images.forEach(c => {
          const img = document.createElement('img');
          img.className = 'chat-msg-image';
          img.src = c.imageData;
          img.title = 'Click to expand';
          img.onerror = () => img.remove();
          img.addEventListener('click', () => openImageLightbox(c.imageData));
          imgRow.appendChild(img);
        });
        bubble.appendChild(imgRow);
      }

      const chipsRow = _buildMsgChipRow(rest);
      if (chipsRow) bubble.appendChild(chipsRow);
    }

    const textNode = document.createElement('span');
    textNode.textContent = msg;
    bubble.appendChild(textNode);
    userDiv.appendChild(bubble);
    // Stamped live too, so a message looks the same the moment it is sent as
    // it will when the thread is reopened tomorrow.
    const _liveUserTime = _buildMsgTime({ ts: Date.now() });
    if (_liveUserTime) userDiv.appendChild(_liveUserTime);
    msgList.appendChild(userDiv);

    // Add thinking indicator
    const thinkDiv = document.createElement('div');
    thinkDiv.className = 'chat-msg-thinking';
    // Phase glyph + shimmering label \u2014 the glyph starts on the breathing "thinking"
    // dot and is refined live as the server narrates each phase (onOverlayChatStatus).
    thinkDiv.innerHTML = glyphHTML('thinking');
    const thinkLabel = document.createElement('span');
    thinkLabel.className = 'chat-msg-thinking-label qms-sh';
    thinkLabel.textContent = 'Thinking\u2026';
    thinkDiv.appendChild(thinkLabel);
    msgList.appendChild(thinkDiv);
    _userScrolledUp = false;
    msgList.scrollTop = msgList.scrollHeight;

    // Prepare AI bubble (hidden until first chunk)
    _currentAiBubble = null;
    _currentAiFullText = '';
    _lastUserText = msg; // for the Regenerate button on the finished answer

    const meetingCtx = ctxPayload?.meetingContext || _silentMeetingCtx || undefined;
    _silentMeetingCtx = null;
    window.electronAPI.overlayChatSend(msg, fileContext, ctxPayload?.selectedApps || undefined, meetingCtx, isScreenCtxEnabled());
    // Clear context after send
    clearAllContext();
  }

  function _switchToChatTab() {
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.chats-tab[data-chats-tab="chat"]')?.classList.add('active');
    if ($('chatsHistoryPanel')) $('chatsHistoryPanel').style.display = 'none';
    if ($('chatsChatPanel')) $('chatsChatPanel').style.display = '';
  }

  // Send on click or Enter — always switch to Chat tab first
  sendBtn.addEventListener('click', () => { _switchToChatTab(); sendMessage(inputField.value); });
  inputField.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); _switchToChatTab(); sendMessage(inputField.value); }
  });
  // Typing in the input while on History tab → switch to Chat tab
  inputField.addEventListener('input', () => {
    if (inputField.value.trim()) _switchToChatTab();
  });

  // Starter cards
  document.querySelectorAll('.chats-starter').forEach(btn => {
    btn.addEventListener('click', () => {
      _switchToChatTab();
      sendMessage(btn.textContent);
    });
  });

  // Smooth, constant word-stream. Buffer the streamed text and release it at a STEADY
  // pace, ~one word at a time, as PLAIN TEXT (no per-word spans, no fade, no markdown
  // re-render per chunk — those were the cost, not the pacing). Full markdown is
  // rendered once on completion (_finishOverlayDone).
  let _overlayWordTimer = null;
  let _lastUserText = ''; // most recent user message — Regenerate resends it
  // Extend the LAST text node instead of creating one per word: a long answer
  // used to become thousands of text nodes (RAM) whose layout got costlier as
  // the response grew (lag). appendData grows one node in place.
  function _appendStreamText(node, s) {
    const lc = node.lastChild;
    if (lc && lc.nodeType === 3) lc.appendData(s);
    else node.appendChild(document.createTextNode(s));
  }
  let _drainBtnTs = 0; // _updateScrollBtn reads layout - throttle it off the 16ms drain
  function _streamOverlayWords() {
    if (_overlayWordTimer) return;
    _overlayWordTimer = setInterval(() => {
      const node = _currentAiBubble;
      const q = node && node._wq;
      if (!node || !q || q.length === 0) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; return; }
      let n = q.length > 30 ? 3 : 1;
      while (n-- > 0 && q.length) {
        const part = q.shift();
        if (part.indexOf('\n') !== -1) {
          const lines = part.split('\n');
          for (let j = 0; j < lines.length; j++) {
            if (j > 0) node.appendChild(document.createElement('br'));
            if (lines[j]) _appendStreamText(node, lines[j]);
          }
        } else {
          _appendStreamText(node, part);
        }
      }
      const now = performance.now();
      if (now - _drainBtnTs > 120) { _drainBtnTs = now; _updateScrollBtn(); }
    }, 16);
  }

  // Live status phases — update the thinking label in place ("Looking at your
  // screen…", "Recalling what I know…", "Searching the web…", "Using GPT-5…"),
  // exactly the narration the strip shows. The label lives until the first
  // chunk removes the thinking row.
  try {
    // `clamped` alone is no longer a nudge: Auto routing to a premium model and
    // being clamped is Auto doing its job. Running out on a model the user
    // PICKED arrives as its own event (onOverlayChatPremiumExhausted below).
    window.electronAPI.onOverlayChatStatus(({ phase, label, model }) => {
      if (!label) return;
      const row = msgList.querySelector('.chat-msg-thinking');
      if (!row) return;
      const el = row.querySelector('.chat-msg-thinking-label');
      if (el) el.textContent = label;
      if (phase) { try { setGlyph(row.querySelector('.qms-glyph'), { phase, model }); } catch {} }
      _ovStatusToTail(label);
    });
  } catch {}

  // The run card (ADR 0018, shared/run-card.js) — the same one the strip
  // draws. One card per request that does real work: its head line is the only
  // "working" indicator (it takes over from the thinking line when the first
  // step arrives), lookups fold away when it's done, and each thing the answer
  // makes — reminder, note, file, email — is ONE row that starts as a
  // placeholder and becomes the real card in the same slot.
  let _ovRun = null;       // this turn's run card
  let _ovRunRow = null;    // the thinking row it took over from
  let _ovRunMarks = {};
  let _ovFileKey = '';
  const _OV_WRITE_KIND = { w1: 'rem', w2: 'note', w3: 'file', w4: 'mail' };
  const _ovRunResized = () => { if (!_userScrolledUp) { try { msgList.scrollTop = msgList.scrollHeight; } catch {} } };
  function _ovPlaceRun(run) {
    const wrap = document.createElement('div');
    wrap.className = 'chat-msg chat-msg-run';
    wrap.appendChild(run.el);
    return wrap;
  }
  /** This turn's run card, created on first use: in the thinking line's place
   *  before the answer starts, BELOW the answer once it is streaming (so nothing
   *  being read gets pushed down). */
  function _ovEnsureRun() {
    const row = msgList.querySelector('.chat-msg-thinking');
    if (_ovRun && _ovRun.el.isConnected && !_ovRun.finished && (!row || row === _ovRunRow)) return _ovRun;
    const label = row ? (row.querySelector('.chat-msg-thinking-label')?.textContent || '') : '';
    const run = createRunCard({ label: /^Using\s/i.test(label) || !label ? 'Getting ready…' : label, onResize: _ovRunResized });
    const wrap = _ovPlaceRun(run);
    const aiDiv = _currentAiBubble && _currentAiBubble.parentElement;
    if (row && row.parentNode) { row.parentNode.insertBefore(wrap, row); row.style.display = 'none'; }
    else if (aiDiv && aiDiv.parentNode) aiDiv.parentNode.insertBefore(wrap, aiDiv.nextSibling);
    else if (msgList) msgList.appendChild(wrap);
    else return null;
    _ovRun = run; _ovRunRow = row; _ovRunMarks = {}; _ovFileKey = '';
    return run;
  }
  /** A status line arrived: once the run card is up it is the card's head line. */
  function _ovStatusToTail(label) {
    if (label && _streaming && _ovRun && !_ovRun.finished) _ovRun.head(label);
  }
  // What the answer makes becomes a row the moment its marker streams in.
  function _ovAnnounce(text) {
    if (!_ovRunMarks.rem && /\[REMINDER/.test(text)) { const r = _ovEnsureRun(); _ovRunMarks.rem = 1; if (r && !r.has('w1')) r.action('w1', { state: 'run', kind: 'rem', title: 'Setting a reminder' }); }
    if (!_ovRunMarks.note && /\[NOTE_/.test(text)) { const r = _ovEnsureRun(); _ovRunMarks.note = 1; if (r && !r.has('w2')) r.action('w2', { state: 'run', kind: 'note', title: /\[NOTE_CREATE/.test(text) ? 'Saving a note' : 'Updating your notes' }); }
    if (/\[FILE/.test(text)) {
      const meta = parseFileMeta(text);
      const key = meta ? `${meta.format || ''}|${meta.name || ''}` : '-';
      if (!_ovRunMarks.file || key !== _ovFileKey) {
        const r = _ovEnsureRun(); _ovRunMarks.file = 1; _ovFileKey = key;
        if (r && !r.hasReal('w3')) r.action('w3', { state: 'run', kind: 'file', title: meta && meta.format ? `Making the ${meta.format}` : 'Making the file', sub: meta && meta.name ? meta.name : '' });
      }
    }
    // The kind of action is only known once its type streams in; until then
    // the row says it is preparing something, then names it.
    if (/ACTION\\?_JSON/.test(text) && _ovRunMarks.act !== (/send_email/.test(text) ? 'mail' : 'any')) {
      _ovRunMarks.act = /send_email/.test(text) ? 'mail' : 'any';
      const run = _ovEnsureRun();
      if (run && !run.hasReal('w4')) run.action('w4', { state: 'run', kind: 'mail', title: _ovRunMarks.act === 'mail' ? 'Writing the email' : 'Preparing it for you' });
    }
  }
  try {
    window.electronAPI.onOverlayChatStep?.((step) => {
      if (!step || !step.id) return;
      // Write steps can land after 'done' (the email waiting for Send): they
      // belong to the card that is already there.
      const run = _streaming ? _ovEnsureRun() : (_ovRun && _ovRun.el.isConnected ? _ovRun : null);
      if (!run) return;
      if (isWriteStep(step)) {
        const id = String(step.id).slice(0, 2);
        run.action(id, { state: step.state, kind: _OV_WRITE_KIND[id], title: step.label, sub: step.state === 'wait' ? 'Waiting for you' : step.result });
        return;
      }
      run.read(step);
      if (step.state !== 'run') run.head(DEFAULT_TAIL);
      if (!_userScrolledUp) msgList.scrollTop = msgList.scrollHeight;
    });
  } catch {}

  // Stream chunk
  window.electronAPI.onOverlayChatChunk(({ text }) => {
    // Ignore chunks that arrive after the user hit stop — without this, a late
    // chunk would recreate the bubble (the "it keeps going after stop" bug).
    if (!_streaming) return;
    _startFollowLoop(); // idempotent — covers send, regenerate, any entry point
    // Remove thinking indicator on first chunk (and fold the step trail, if any)
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) { thinking.remove(); if (_ovRun && !_ovRun.finished && thinking === _ovRunRow) _ovRun.head('Writing the answer\u2026'); }

    if (!_currentAiBubble) {
      const aiDiv = document.createElement('div');
      aiDiv.className = 'chat-msg chat-msg-ai';
      aiDiv.innerHTML = `<img src="assets/icons/1-icon.png" class="chat-msg-ai-logo" alt=""><div class="chat-msg-bubble"></div>`;
      // Stamped when the answer BEGINS, which is what the stored ts records
      // too — a long answer would otherwise appear minutes after the question
      // it is visibly replying to.
      const _liveAiTime = _buildMsgTime({ ts: Date.now() });
      if (_liveAiTime) aiDiv.appendChild(_liveAiTime);
      msgList.appendChild(aiDiv);
      _currentAiBubble = aiDiv.querySelector('.chat-msg-bubble');
      _currentAiFullText = '';
      _streamHasMarker = false;
      _streamMarkerScanFrom = 0;
    }
    _currentAiFullText += text;

    // Hide action-block markers (complete + partial) before queueing — the
    // append-only word queue can't retract a leaked "[FILE"/"[NOTE_". The
    // expensive full-text pass (and the four indicator scans below) only run
    // once a marker opening has actually been seen — the incremental scan
    // checks just the new text each chunk (see _MARKER_OPEN_RE above).
    if (!_streamHasMarker) {
      const from = Math.max(0, _streamMarkerScanFrom - 16);
      if (_MARKER_OPEN_RE.test(_currentAiFullText.slice(from))) _streamHasMarker = true;
      _streamMarkerScanFrom = _currentAiFullText.length;
    }
    const displayText = _streamHasMarker ? _hideStreamingMarkers(_currentAiFullText) : _currentAiFullText;
    const parent = _currentAiBubble.parentElement;

    // What the answer makes becomes a row of the run card (ADR 0018).
    if (_streamHasMarker) _ovAnnounce(_currentAiFullText);

    if (_streamHasMarker && /\[RULE_/.test(_currentAiFullText) && parent && !parent.querySelector('.qmac-proc-rule')) {
      const c = busyCard({ kind: 'rule', icon: RULE_ICON_SVG, title: 'Updating rules' });
      c.classList.add('qmac-processing', 'qmac-proc-rule');
      parent.insertBefore(c, _currentAiBubble);
    }

    // Queue the new tokens and release them at a steady pace (smooth word stream).
    const fed = _currentAiBubble._fed || 0;
    if (displayText.length > fed) {
      const delta = displayText.slice(fed);
      if (!_currentAiBubble._wq) _currentAiBubble._wq = [];
      _currentAiBubble._wq.push(...delta.split(/(\s+)/).filter(Boolean));
      _currentAiBubble._fed = displayText.length;
      _streamOverlayWords();
    } else if (displayText.length < fed) {
      _currentAiBubble.textContent = displayText;
      _currentAiBubble._wq = [];
      _currentAiBubble._fed = displayText.length;
    }
    // (auto-scroll during generation removed — the user scrolls manually)
  });

  // Stream done
  // Out of premium credits on the model the user picked (shared/credits-out.js):
  // the answer still streams on Auto; the card goes under it once it is done.
  let _creditsOut = null;
  window.electronAPI.onOverlayChatPremiumExhausted?.((data) => { _creditsOut = data || {}; });

  // CONTINUE: the rest of the latest answer, which reached its length limit
  // (server/answerContinue.js), into the same bubble. Its text so far is put
  // back as the stream's start, so the next chunks add to it and the final
  // render draws it whole; cards come only from the rest (_qmCardsFrom), the
  // first half's stay where they are. False when it cannot start.
  function _ovContinue(bubble) {
    if (_streaming || !bubble || !bubble.isConnected || !msgList) return false;
    const bubbles = msgList.querySelectorAll('.chat-msg-ai .chat-msg-bubble');
    if (bubbles[bubbles.length - 1] !== bubble) return false;
    const prior = typeof bubble._qmFull === 'string' ? bubble._qmFull : '';
    if (!prior.trim()) return false;
    _streaming = true;
    _showStopBtn(true);
    _updateScrollBtn();
    bubble.querySelectorAll(':scope > .chat-msg-actions, :scope > .qm-cut-notice').forEach((el) => el.remove());
    const parent = bubble.parentElement;
    parent?.querySelectorAll(':scope > .qm-cut-notice').forEach((el) => el.remove());
    _currentAiBubble = bubble;
    _currentAiFullText = prior;
    _streamHasMarker = _MARKER_OPEN_RE.test(prior);
    _streamMarkerScanFrom = prior.length;
    const shown = _streamHasMarker ? _hideStreamingMarkers(prior) : prior;
    bubble._qmCardsFrom = normalizeControlMarkers(prior).length;
    bubble._qmResumed = true;
    bubble._fed = shown.length;
    bubble._wq = [];
    window.electronAPI.overlayChatContinue();
    return true;
  }
  // The card under an answer at its length limit (shared/cut-notice.js).
  function _ovPlaceCut(bubble, { continuable }) {
    const row = bubble && bubble.parentElement;
    if (!row) return null;
    return placeCutNotice(row, buildCutNotice({
      continuable,
      onContinue: () => { if (!_ovContinue(bubble)) row.querySelector('.qm-cut-notice')?.qmCutFailed?.('Only the latest answer can be continued.'); },
    }), msgList);
  }

  window.electronAPI.onOverlayChatDone(({ cut, continuable } = {}) => {
    _streaming = false;
    _updateScrollBtn(); // generating → done: icon back to ↓
    _showStopBtn(false);
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) thinking.remove();

    // Stop the word pacer and render the final markdown (uses the full text, so any
    // words still queued in the pacer are included).
    if (_overlayWordTimer) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; }
    // The answer's bubble and its whole text, kept for a Continue: finishing
    // lets go of both.
    const _answer = _currentAiBubble;
    if (_answer) { _answer._qmFull = _currentAiFullText; _answer._qmResumed = false; }
    _finishOverlayDone();
    // At its length limit: a card under it says so, with Continue.
    if (cut && _answer) _ovPlaceCut(_answer, { continuable: continuable !== false });

    if (_creditsOut) {
      const data = _creditsOut; _creditsOut = null;
      try {
        const row = document.createElement('div');
        row.className = 'chat-msg chat-msg-ai chat-msg-plan-limit';
        row.appendChild(buildCreditsOutCard({ ...data, onAddCredits: () => { try { switchView('subscription'); } catch {} } }));
        msgList.appendChild(row);
        try { row.scrollIntoView({ block: 'nearest' }); } catch {}
      } catch {}
    }
  });

  // Photo grid for visual queries — images ABOVE the answer text (parity with
  // the strip). 3 thumbnails + a "+N" badge; clicking opens a gallery lightbox.
  // ── WEB CITATIONS ────────────────────────────────────────────────────────
  // Sources flush at stream END and can land on either side of the final
  // re-render in onOverlayChatDone. Stash them, and apply directly when the
  // bubble is already finished — `renderCitations` is idempotent, so running
  // both paths cannot double-chip.
  window.electronAPI.onOverlayChatSources?.(({ sources }) => {
    if (!sources || !sources.length) return;
    _chatSources = sources;
    if (!msgList) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    const bubble = lastAi && lastAi.querySelector('.chat-msg-bubble');
    // Only once the answer has stopped rewriting itself — otherwise the next
    // chunk's innerHTML would wipe the chips straight back out.
    if (bubble && !_currentAiBubble) {
      try { renderCitations(bubble, sources); _chatSources = null; } catch { /* the stash covers it */ }
    }
  });

  window.electronAPI.onOverlayChatImages?.(({ images }) => {
    if (!msgList || !images || !images.length) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    if (!lastAi || lastAi.querySelector('.search-images-grid')) return;
    const host = lastAi.querySelector('.chat-msg-bubble') || lastAi;
    host.insertBefore(_buildImageGrid(images), host.firstChild);   // images first
    try { msgList.scrollTop = msgList.scrollHeight; } catch {}
  });

  // 3-up thumbnail grid with a count badge on the last visible tile.
  function _buildImageGrid(images) {
    const grid = document.createElement('div');
    // One image = a deliberate single "hero" shot (model chose |single) → one
    // wide tile instead of the 3-up grid. Mirrors shared/image-lightbox.js.
    const single = (images || []).length === 1;
    grid.className = 'search-images-grid' + (single ? ' search-images-grid--single' : '');
    const shown = images.slice(0, 3);
    shown.forEach(({ imageUrl, title }, i) => {
      if (!imageUrl) return;
      const link = document.createElement('a');
      link.href = '#';
      link.className = 'search-image-tile';
      link.title = title || '';
      link.addEventListener('click', (e) => { e.preventDefault(); _openImageGallery(images, i); });
      const img = document.createElement('img');
      img.src = imageUrl;
      img.alt = title || '';
      img.loading = 'lazy';
      img.onerror = () => { link.style.display = 'none'; };
      link.appendChild(img);
      if (i === shown.length - 1 && images.length > shown.length) {
        const badge = document.createElement('span');
        badge.className = 'search-image-badge';
        badge.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="14" height="14" rx="2"/><path d="M7 21h12a2 2 0 0 0 2-2V9"/></svg> ${images.length}`;
        link.appendChild(badge);
      }
      grid.appendChild(link);
    });
    return grid;
  }

  // In-app gallery lightbox: X (top-left) to close, ‹ ›/arrow keys to page,
  // "i / N" counter. Click the backdrop or press Esc to dismiss.
  function _openImageGallery(images, startIndex) {
    if (!images || !images.length) return;
    const prev = document.getElementById('qmImgLightbox');
    if (prev) prev.remove();
    let idx = Math.max(0, Math.min(startIndex || 0, images.length - 1));

    const box = document.createElement('div');
    box.id = 'qmImgLightbox';
    box.className = 'qm-img-lightbox';
    box.innerHTML = `
      <button class="qm-lb-close" aria-label="Close">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
      <div class="qm-lb-counter"></div>
      <button class="qm-lb-nav qm-lb-prev" aria-label="Previous">
        <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18 9 12l6-6"/></svg>
      </button>
      <img class="qm-lb-img" alt="">
      <button class="qm-lb-nav qm-lb-next" aria-label="Next">
        <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
      </button>`;
    const imgEl     = box.querySelector('.qm-lb-img');
    const counterEl = box.querySelector('.qm-lb-counter');
    const prevBtn   = box.querySelector('.qm-lb-prev');
    const nextBtn   = box.querySelector('.qm-lb-next');
    if (images.length <= 1) { prevBtn.style.display = 'none'; nextBtn.style.display = 'none'; }

    const render = () => {
      const it = images[idx] || {};
      imgEl.src = it.full || it.imageUrl || '';
      imgEl.alt = it.title || '';
      counterEl.textContent = `${idx + 1} / ${images.length}`;
    };
    const go = (d) => { idx = (idx + d + images.length) % images.length; render(); };
    const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    };

    box.querySelector('.qm-lb-close').addEventListener('click', (e) => { e.stopPropagation(); close(); });
    prevBtn.addEventListener('click', (e) => { e.stopPropagation(); go(-1); });
    nextBtn.addEventListener('click', (e) => { e.stopPropagation(); go(1); });
    imgEl.addEventListener('click', (e) => e.stopPropagation());
    box.addEventListener('click', close);   // backdrop
    document.addEventListener('keydown', onKey);
    render();
    document.body.appendChild(box);
  }

  // Regenerate + copy + speaker action row for an assistant bubble — shared by
  // the live-stream finish AND conversation replay (_qm_openConversation), so
  // the buttons survive switching between conversations.
  //
  // `timeEl` (optional) is the message's sent-at stamp. It rides at the END of
  // this row, right of the speaker, rather than on its own line beneath the
  // icons — one hover reveals one line, and the row already is the place the
  // eye goes for "about this message".
  function _buildChatActionRow(getText, getUserText, timeEl = null, { regen = true } = {}) {
    const actions = document.createElement('div');
    actions.className = 'chat-msg-actions';

    const regenBtn = document.createElement('button');
    regenBtn.className = 'chat-msg-speak';
    regenBtn.title = 'Regenerate response';
    regenBtn.innerHTML = '<img src="assets/icons/li_refresh-cw.svg" alt="Regenerate" style="width:13px;height:13px;">';
    regenBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const userText = getUserText ? getUserText() : '';
      if (!_streaming && userText) sendMessage(userText);
    });
    if (regen) actions.appendChild(regenBtn);

    const copyBtn = document.createElement('button');
    copyBtn.className = 'chat-msg-speak';
    copyBtn.title = 'Copy response';
    const _iconCopy  = '<img src="assets/icons/li_copy.svg" alt="Copy" style="width:13px;height:13px;">';
    const _iconCheck = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
    copyBtn.innerHTML = _iconCopy;
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      try { window.electronAPI.copyToClipboard(getText()); }
      catch { navigator.clipboard.writeText(getText()).catch(() => {}); }
      copyBtn.innerHTML = _iconCheck;
      setTimeout(() => { copyBtn.innerHTML = _iconCopy; }, 1500);
    });
    actions.appendChild(copyBtn);

    actions.appendChild(makeSpeakBtn(getText));
    if (timeEl) actions.appendChild(timeEl);
    return actions;
  }

  function _finishOverlayDone() {

    // Use full text to cleanly strip [REMINDER] and [FILE] blocks
    if (_currentAiBubble) {
      // Escaped markers (\[REMINDER\]) must parse into cards like plain ones.
      const full = normalizeControlMarkers(_currentAiFullText || '');
      const parent = _currentAiBubble.parentElement;
      // A continued answer (_ovContinue): its first half's cards are already
      // beside it, so cards come only from the rest. The text renders whole.
      const _cardsFrom = Number.isFinite(_currentAiBubble._qmCardsFrom) ? _currentAiBubble._qmCardsFrom : 0;
      const cards = _cardsFrom ? full.slice(_cardsFrom) : full;
      _currentAiBubble._qmCardsFrom = null;

      parent?.querySelectorAll('.qm-reminder-processing, .qmac-processing').forEach(el => el.remove());

      // Each thing the answer made goes into its run-card row (ADR 0018); a
      // turn without a run card keeps them beside the answer as before.
      const _run = _ovRun && _ovRun.el.isConnected && !_ovRun.finished ? _ovRun : null;
      const reminderMatch = cards.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
      if (reminderMatch) {
        try {
          const rData = JSON.parse(reminderMatch[1]);
          const rc = buildReminderCard(rData, { live: true });
          if (_run) _run.attach('w1', rc); else parent.insertBefore(rc, _currentAiBubble);
          reconcileReminderActions(); // wire any reminder-action event that already arrived
        } catch {}
      }

      // Render file card immediately from spec (fallback if server file_ready event doesn't arrive)
      const fileMatch = cards.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/);
      if (fileMatch) {
        try {
          const fSpec = JSON.parse(fileMatch[1]);
          const fname = fSpec.filename || `file.${fSpec.type || 'txt'}`;
          // Mark that we're expecting a file_ready event with real base64
          parent.dataset.pendingFile = '1';
          const card = _buildFileCard(fname, null, null, async () => {
            const result = await window.electronAPI.regenFile(fSpec);
            if (result && result.success) {
              return await window.electronAPI.downloadFile(result.filename, result.base64);
            }
          }, { spec: fSpec });
          card.dataset.fileCard = '1';
          if (_run) _run.attach('w3', card); else parent.appendChild(card);
        } catch {}
      }

      // Render note action cards ([NOTE_CREATE]/[NOTE_UPDATE]/[NOTE_DELETE]).
      // The Notes view refresh happens on the note-action event instead (the
      // server executes note blocks after 'done', so refreshing here is too early).
      if (NOTE_BLOCK_RE.test(cards)) {
        if (_run) {
          const nf = document.createElement('div');
          renderNoteCards(cards, nf, null);
          [...nf.children].forEach((c, i) => _run.attach(i ? `w2.${i}` : 'w2', c));
        } else renderNoteCards(cards, parent, _currentAiBubble);
        reconcileNoteActions(); // wire any note-action event that arrived before the card
      }

      // Render rule action cards ([RULE_SUGGEST]/[RULE_CREATE]/[RULE_UPDATE]/
      // [RULE_DELETE]). Each card wires its own click handler on build — none
      // of them need the server's confirmed rule id to navigate to Rules.
      if (RULE_BLOCK_RE.test(cards)) renderRuleCards(cards, parent, _currentAiBubble);

      // A scheduled task this reply made (ADR 0023): its card now, filled in
      // by tasks.js when the server's task_created brings the id. A card that
      // event already placed (it can arrive first) is not drawn twice.
      if (parent && cards.indexOf('[TASK]') !== -1) {
        for (const c of taskBlockCards(cards)) {
          if (parent.querySelector(`.qmac-taskcard[data-task-title="${CSS.escape(c.dataset.taskTitle || '')}"]`)) continue;
          parent.appendChild(c);
        }
      }

      // Final clean render: strip the action-block markers ([REMINDER]/[FILE]/
      // [NOTE_*]/[RULE_*], already turned into cards above) and render the prose
      // as markdown one last time — no fade spans, no leftover "**" markers.
      // One list, in shared/control-blocks.js. Needed here as well as in
      // _hideStreamingMarkers because conversations saved BEFORE the server
      // started stripping ACTION_JSON still carry the raw line.
      let cleanText = stripControlBlocks(full);
      // Rule blocks: strip tolerantly (handles a missing [/RULE_*] closer, which
      // otherwise leaked the raw JSON into the chat).
      cleanText = stripRuleBlocks(cleanText);
      // Models sometimes omit the [/FILE] closer (or add a stray brace before it),
      // so the paired regex above can miss the block — drop an unclosed [FILE]{…}
      // and any bare marker so raw JSON never leaks into the chat.
      cleanText = cleanText.replace(/\[FILE\]\s*\{[\s\S]*$/, '').replace(/\[\/?FILE\]/g, '').trim();
      _currentAiBubble.innerHTML = renderReply(cleanText);
      // WEB CITATIONS. Sources flush at stream end and can land either side of
      // this re-render, so they are stashed and applied here — the same
      // dual-channel pattern the strip uses. Without this the main app showed
      // the model's [1]/[2] as superscripts that linked nowhere.
      // With no sources too: a bare-domain link is a chip either way.
      try { renderCitations(_currentAiBubble, Array.isArray(_chatSources) ? _chatSources : []); } catch { /* keep the answer */ }
      if (Array.isArray(_chatSources) && _chatSources.length) _chatSources = null;
      // Action row: regenerate + copy + speaker — same trio as the strip.
      if (cleanText) {
        // The stamp was placed under the row when the answer began (it marks
        // the start); now that the row exists, it moves onto it.
        const _aiDiv = _currentAiBubble.parentElement;
        const _stamp = _aiDiv ? _aiDiv.querySelector(':scope > .chat-msg-time') : null;
        const actions = _buildChatActionRow(() => cleanText, () => _lastUserText, _stamp);
        _currentAiBubble.appendChild(actions);
        // AI Voice mode — auto-read the finished answer.
        isAiVoiceMode().then(on => { if (on) { try { speak(cleanText); } catch {} } });
      }
    }
    _currentAiFullText = '';
    _currentAiBubble = null;
    // Final markdown render changes the height — settle flush at the bottom,
    // but only if the user was still following (never yank them back down).
    _scrollToBottom();
    _updateScrollBtn();
    updateHome();
    // The request is over (done, or stopped): the run card folds its lookups
    // and says what happened.
    if (_ovRun && _ovRun.el.isConnected && !_ovRun.finished) _ovRun.finish();
  }

  // Reminder created server-side (arrives after 'done') — carries the row id so
  // the chat card's Dismiss can target the real reminder.
  try {
    window.electronAPI.onReminderAction((data) => {
      if (data && data.reminder) {
        _pendingReminderActions.push({ reminder: data.reminder });
        try { reconcileReminderActions(); } catch {}
      }
    });
  } catch {}

  // Confirm-first action (send_email) — render a Send/Cancel email card after the
  // last AI message. The send happens only on Send. (Dashboard chat had no email
  // card before — the strip did.)
  try {
    window.electronAPI.onActionPending((data) => {
      const action = data && data.action;
      if (!action) return;
      // A row of this turn's run card (ADR 0018): Review opens it in place,
      // Send runs it. A turn without one gets a card of its own under the answer.
      {
        const _ais0 = msgList ? msgList.querySelectorAll('.chat-msg-ai') : [];
        const lastAi0 = _ais0.length ? _ais0[_ais0.length - 1] : null;
        let run = _ovRun && _ovRun.el.isConnected ? _ovRun : null;
        if (!run && lastAi0 && lastAi0.parentNode) {
          run = createRunCard({ onResize: _ovRunResized });
          lastAi0.parentNode.insertBefore(_ovPlaceRun(run), lastAi0.nextSibling);
          _ovRun = run; _ovRunRow = null;
        }
        if (run) {
          const execute = (a) => (a.type === 'mcp_tool_call')
            ? window.electronAPI.executeMcpToolCall(a.mcpServerId, a.toolName, a.arguments || {})
            : window.electronAPI.executeAction(_actionProvider(a), a.type, (({ type: _t, provider: _p, ...rest }) => rest)(a));
          const row = buildConfirmRow(action, {
            execute,
            onChange: _ovRunResized,
            onSettle: (how) => run.settle('w4', how === 'done' ? 'done' : how === 'fail' ? 'wait' : 'cancel'),
          });
          run.attach('w4', row, 'wait');
          if (!_streaming && !run.finished) run.finish();
          return;
        }
      }
      let card;
      if (action.type === 'send_email' || action.type === 'reply_email') card = buildEmailCard(action);
      else if (action.type === 'mcp_tool_call') card = buildMcpToolCard(action);
      else if (action.type === 'create_calendar_event' || action.type === 'update_calendar_event' || action.type === 'delete_calendar_event') {
        card = buildCalendarCard(action);
      } else if (action.type === 'save_to_drive' || action.type === 'save_to_onedrive') {
        card = buildDriveSaveCard(action);
      } else return;
      // NOT '.chat-msg-ai:last-child'. :last-child matches by POSITION among
      // siblings, not by class, so that selector meant "has this class AND is
      // the last child of msgList" — it returned null the moment anything
      // trailed the message (an earlier action card, a spacer), and the card
      // silently fell through to being appended at the end instead of beside
      // the message it belongs to. Same mistake as the strip's :last-of-type.
      const _ais = msgList ? msgList.querySelectorAll('.chat-msg-ai') : [];
      const lastAi = _ais.length ? _ais[_ais.length - 1] : null;
      if (lastAi && lastAi.parentElement) lastAi.parentElement.insertBefore(card, lastAi.nextSibling);
      else if (msgList) msgList.appendChild(card);
    });
  } catch {}

  // QuickMind Assistant (ADR 0025): a run started from this chat shows as its
  // own card under the answer, with its steps, questions and confirmations
  // (src/shared/assistant-surface.js), while the hand works on screen.
  let _ovAssistant = null;
  try {
    const E = window.electronAPI;
    _ovAssistant = createAssistantSurface({
      api: {
        answer: (id, p) => E.assistantAnswer && E.assistantAnswer(id, p),
        confirm: (id, p) => E.assistantConfirm && E.assistantConfirm(id, p),
        activity: () => E.assistantActivity && E.assistantActivity(),
        stop: () => E.assistantStop && E.assistantStop(),
        speak: (t) => (E.assistantSpeak ? E.assistantSpeak(t) : null),
        transcribe: (a, m, h) => (E.assistantTranscribe ? E.assistantTranscribe(a, m, h) : null),
      },
      mount: (el) => {
        if (!msgList) return false;
        const wrap = document.createElement('div');
        wrap.className = 'chat-msg chat-msg-run';
        wrap.appendChild(el);
        const ais = msgList.querySelectorAll('.chat-msg-ai');
        let after = ais.length ? ais[ais.length - 1] : null;
        // After this turn's own run card, if it has one.
        while (after && after.nextElementSibling && after.nextElementSibling.classList.contains('chat-msg-run')) after = after.nextElementSibling;
        if (after && after.parentNode) after.parentNode.insertBefore(wrap, after.nextSibling);
        else msgList.appendChild(wrap);
        _ovRunResized();
        return true;
      },
      onResize: _ovRunResized,
    });
    if (E.onAssistantEvent) E.onAssistantEvent((ev) => _ovAssistant.event(ev));
    document.addEventListener('keydown', (e) => { _ovAssistant.keydown(e); }, true);
  } catch { /* an older preload: no Assistant here */ }
  // A run refused before it began (the Assistant off, busy) has no card: the
  // chat gets its one line.
  try {
    if (window.electronAPI.onAssistantResult) {
      window.electronAPI.onAssistantResult((result) => {
        const hadCard = !!(result && result.status !== 'refused' && _ovAssistant && _ovAssistant.takeShown());
        if (!hadCard) appendAssistantNote(msgList, '.chat-msg-ai', result);
      });
    }
  } catch {}

  // Note action executed server-side (arrives after 'done') — refresh the Notes view
  try {
    window.electronAPI.onNoteAction((data) => {
      if (typeof window._qm_loadNotes === 'function') { try { window._qm_loadNotes(); } catch {} }
      // Queue + reconcile so the card gets wired whether the event arrives before
      // or after the card is appended to the DOM.
      if (data && data.action) {
        _pendingNoteActions.push({ action: data.action, note: data.note });
        try { reconcileNoteActions(); } catch {}
      }
    });
  } catch {}

  // Rule action executed server-side (arrives after 'done'). rule_suggested never
  // wrote anything — the SUGGEST card is self-contained and needs no event. The
  // other three don't wire card click-ability anymore (that happens at build
  // time) — this just keeps the local settings cache fresh.
  try {
    window.electronAPI.onRuleAction((data) => {
      if (!data || !data.action || data.action === 'rule_suggested') return;
      _syncRuleActionToLocalSettings(data.action, data.rule);
    });
  } catch {}

  // File ready — upgrade the fallback card with real base64, or create a new one.
  // No silent auto-save: the user downloads via the card's button (their request).
  window.electronAPI.onFileReady((file) => {
    if (!file) return;
    if (!msgList) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    if (!lastAi) return;

    // If a fallback card was already rendered, replace its download handler with real base64
    const existing = lastAi.querySelector('[data-file-card]') || (_ovRun && _ovRun.el.isConnected ? _ovRun.el.querySelector('[data-file-card]') : null);
    if (existing) {
      existing._driveFile = file;   // Save to Drive now sends the real bytes
      const btn = existing.querySelector('.qmac-btn');
      if (btn) {
        const newBtn = btn.cloneNode(true);
        btn.replaceWith(newBtn);
        newBtn.addEventListener('click', async () => {
          if (newBtn.dataset.savedPath) {
            window.electronAPI.showInFolder(newBtn.dataset.savedPath);
            return;
          }
          newBtn.disabled = true;
          newBtn.textContent = 'Saving…';
          try {
            const r = await window.electronAPI.downloadFile(file.filename, file.base64);
            if (r?.path) newBtn.dataset.savedPath = r.path;
            newBtn.disabled = false;
            setButton(newBtn, { label: 'Saved to Downloads', icon: CHECK_ICON_SVG, variant: 'done' });
          } catch {
            newBtn.disabled = false; setButton(newBtn, { label: 'Download', icon: DL_ICON_SVG });
          }
        });
        // Update size label with actual size
        if (file.size) {
          const ext = (file.filename || '').split('.').pop().toUpperCase();
          const sizeStr = file.size < 1048576 ? `${Math.round(file.size/1024)} KB` : `${(file.size/1048576).toFixed(1)} MB`;
          setCardSub(existing, [ext, sizeStr]);
        }
      }
      return;
    }

    // No fallback card yet — create one
    const card = _buildFileCard(file.filename, file.size, file.mime, async () => {
      return await window.electronAPI.downloadFile(file.filename, file.base64);
    }, file);
    card.dataset.fileCard = '1';
    const _bub = lastAi.querySelector('.chat-msg-bubble');
    if (_ovRun && _ovRun.el.isConnected) _ovRun.attach('w3', card);
    else if (_bub && _bub.parentElement) _bub.parentElement.insertBefore(card, _bub.nextSibling);
    else lastAi.appendChild(card);
    msgList.scrollTop = msgList.scrollHeight;
  });

  function _buildFileCard(filename, size, mime, onDownload, driveFile) {
    const ext = (filename || '').split('.').pop().toUpperCase();
    const sizeStr = size ? (size < 1024 ? `${size} B` : size < 1048576 ? `${Math.round(size/1024)} KB` : `${(size/1048576).toFixed(1)} MB`) : '';
    const card = actionCard({ kind: 'file', badge: 'done', icon: FILE_ICON_SVG, title: filename || 'file', sub: sizeStr ? [ext, sizeStr] : [ext] });
    const btn = cardButton({ label: 'Download', icon: DL_ICON_SVG });
    card.querySelector('.qmac-cact').appendChild(btn);
    btn.addEventListener('click', async () => {
      if (btn.dataset.savedPath) { window.electronAPI.showInFolder(btn.dataset.savedPath); return; }
      btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const r = await onDownload();
        if (r?.path) btn.dataset.savedPath = r.path;
        btn.disabled = false;
        setButton(btn, { label: 'Saved to Downloads', icon: CHECK_ICON_SVG, variant: 'done' });
      } catch {
        btn.disabled = false; setButton(btn, { label: 'Download', icon: DL_ICON_SVG });
      }
    });
    // Save to Drive (src/shared/drive-save.js) — bytes when we have them, else the spec.
    card._driveFile = driveFile || null;
    addDriveButton(card, window.electronAPI, (msg) => { try { showErr(msg); } catch {} });
    return card;
  }

  // ── Meeting chat ─────────────────────────────────────────────────────────────
  function _buildMeetingCtxStr(m) {
    const segs  = m.transcript_json || [];
    const names = m.speaker_names   || {};
    const parts = [];
    if (m.summary)             parts.push(`Meeting Summary: ${m.summary}`);
    if (m.key_decisions?.length)  parts.push(`Key Decisions:\n${m.key_decisions.map(d => `- ${d}`).join('\n')}`);
    if (m.action_items?.length)   parts.push(`Action Items:\n${m.action_items.map(a => `- ${a.task||a}${a.owner?` (${a.owner})`:''}`).join('\n')}`);
    if (segs.length) {
      const tx = segs.map(s => `${names[s.speaker] || s.speaker || 'Speaker'}: ${s.text}`).join('\n');
      parts.push(`Full Transcript:\n${tx}`);
    }
    return parts.join('\n\n') || 'Meeting transcript unavailable.';
  }

  window._qm_startMeetingChat = function(meeting) {
    if (_streaming) { window.electronAPI.overlayChatCancel(); _streaming = false; }
    _currentAiBubble  = null;
    _hasConversation  = true;
    window.electronAPI.overlayChatNew();
    clearAllContext();
    _silentMeetingCtx = _buildMeetingCtxStr(meeting);

    if (msgList)    { msgList.innerHTML = ''; msgList.style.display = 'flex'; delete msgList.dataset.taskId; }
    if (emptyState)   emptyState.style.display  = 'none';
    if (newBtn)       newBtn.style.display       = '';
    _showStopBtn(false);

    // Helpers (mirror meetings.js equivalents)
    function _fmtDur(s)  { const m = Math.round((s||0)/60); return m>=1?`${m} min`:'< 1 min'; }
    function _cleanSum(raw) {
      if (!raw || typeof raw !== 'string') return '';
      let s = raw.trim();
      if (s.startsWith('{') && s.includes('"summary"')) {
        try { const p = JSON.parse(s.endsWith('}') ? s : s + '"}'); if (p.summary) return p.summary.trim(); } catch {}
        const m = s.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (m) return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
        return s.replace(/[{}"[\]]/g, '').replace(/summary\s*:/i, '').trim();
      }
      return s;
    }
    function _fmtTitle(m) {
      const sum = _cleanSum(m.summary);
      if (!sum) return m.app_context||'Meeting';
      const first = sum.split(/[.!?]/)[0].trim();
      const words = first.split(/\s+/).slice(0,8).join(' ');
      return words.length>65 ? words.slice(0,62)+'\u2026' : words;
    }

    const aiDiv   = document.createElement('div');
    aiDiv.className = 'chat-msg chat-msg-ai';
    const logoEl  = document.createElement('img');
    logoEl.src    = 'assets/icons/1-icon.png';
    logoEl.className = 'chat-msg-ai-logo';
    logoEl.alt    = '';
    aiDiv.appendChild(logoEl);

    const bubbleEl = document.createElement('div');
    bubbleEl.className = 'chat-msg-bubble';
    aiDiv.appendChild(bubbleEl);

    // Title
    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-weight:700;font-size:15px;color:#fff;margin-bottom:4px;line-height:1.3;';
    titleEl.textContent   = _fmtTitle(meeting);
    bubbleEl.appendChild(titleEl);

    // Meta
    const d       = new Date(meeting.started_at);
    const metaEl  = document.createElement('div');
    metaEl.style.cssText  = 'font-size:12px;color:rgba(255,255,255,0.4);margin-bottom:16px;';
    metaEl.textContent    = `${d.toLocaleDateString(undefined,{month:'long',day:'numeric'})} · ${d.toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'})} · ${_fmtDur(meeting.duration_seconds)}`;
    bubbleEl.appendChild(metaEl);

    function addSection(label, content, isText) {
      const wrap = document.createElement('div');
      wrap.style.marginBottom = '12px';
      const hdr  = document.createElement('div');
      hdr.style.cssText = 'font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.35);margin-bottom:6px;';
      hdr.textContent = label;
      wrap.appendChild(hdr);
      if (isText) {
        const p = document.createElement('p');
        p.style.cssText = 'font-size:13px;line-height:1.65;color:rgba(255,255,255,0.8);margin:0;';
        p.textContent   = content;
        wrap.appendChild(p);
      } else {
        content.forEach(item => {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:8px;font-size:13px;line-height:1.55;color:rgba(255,255,255,0.75);margin-bottom:3px;';
          const dot = document.createElement('span');
          dot.style.cssText  = 'color:rgba(255,255,255,0.3);flex-shrink:0;';
          dot.textContent    = '•';
          const txt = document.createElement('span');
          txt.textContent    = item;
          row.appendChild(dot); row.appendChild(txt);
          wrap.appendChild(row);
        });
      }
      bubbleEl.appendChild(wrap);
    }

    if (meeting.summary)             addSection('Summary', _cleanSum(meeting.summary), true);
    if (meeting.key_decisions?.length)  addSection('Key Points',    meeting.key_decisions.slice(0,5));
    if (meeting.action_items?.length) {
      addSection('Action Items', meeting.action_items.slice(0,5).map(a => {
        const t = a.task || String(a);
        return a.owner ? `${t} — ${a.owner}` : t;
      }));
    }

    const footer = document.createElement('div');
    footer.style.cssText = 'font-size:12px;color:rgba(255,255,255,0.35);margin-top:14px;';
    footer.textContent   = 'Ask me anything about this meeting — quotes, decisions, or who said what.';
    bubbleEl.appendChild(footer);

    msgList.appendChild(aiDiv);
    msgList.scrollTop = msgList.scrollHeight;
  };

  // Stream error
  window.electronAPI.onOverlayChatError(({ error, code, continued } = {}) => {
    // A CONTINUATION THAT FAILED (a plan cap, the network): the answer goes back
    // to what it was before Continue, never replaced by an error row, and its
    // card comes back saying why, with Continue.
    if (continued && _currentAiBubble && _currentAiBubble._qmResumed) {
      const bubble = _currentAiBubble;
      _streaming = false;
      _showStopBtn(false);
      if (_overlayWordTimer) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; }
      _currentAiFullText = typeof bubble._qmFull === 'string' ? bubble._qmFull : _currentAiFullText;
      bubble._qmCardsFrom = normalizeControlMarkers(_currentAiFullText).length;   // nothing new to draw
      bubble._qmResumed = false;
      _finishOverlayDone();
      _updateScrollBtn();
      const card = _ovPlaceCut(bubble, { continuable: true });
      try { card?.qmCutFailed?.(error || "That didn't finish. Try again."); } catch {}
      return;
    }
    _streaming = false;
    const _emptyBubble = _currentAiBubble && !_currentAiBubble.textContent.trim() ? _currentAiBubble : null;
    _currentAiBubble = null;
    _showStopBtn(false);
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) thinking.remove();
    // The user's own AI key could not be used (ADR 0022): fix-it card with
    // Retry, which drops the failed exchange and sends the same message again.
    if (isOwnKeyCode(code)) {
      try { _emptyBubble?.closest('.chat-msg')?.remove(); } catch {}
      const failed = _lastUserText;
      const userRow = [...msgList.querySelectorAll('.chat-msg-user')].pop() || null;
      const row = document.createElement('div');
      row.className = 'chat-msg chat-msg-ai chat-msg-plan-limit';
      row.appendChild(buildOwnKeyCard({
        code, message: error,
        onSettings: () => { try { switchView('aimodel'); } catch {} },
        onRetry: failed ? () => {
          if (_streaming) return;
          try { row.remove(); userRow?.remove(); } catch {}
          sendMessage(failed);
        } : undefined,
      }));
      msgList.appendChild(row);
      try { row.scrollIntoView({ block: 'nearest' }); } catch {}
      return;
    }
    // A plan cap gets the same designed card as the strip (src/shared/plan-limit.js),
    // in place of "Error: …" in red — it is an account state with a next step.
    if (isPlanLimitCode(code)) {
      try { _emptyBubble?.closest('.chat-msg')?.remove(); } catch {}
      const row = document.createElement('div');
      row.className = 'chat-msg chat-msg-ai chat-msg-plan-limit';
      row.appendChild(buildPlanLimitCard({
        code, message: error,
        onUpgrade: () => {
          try { switchView('subscription'); } catch {}
        },
      }));
      msgList.appendChild(row);
      try { row.scrollIntoView({ block: 'nearest' }); } catch {}
      return;
    }
    const errDiv = document.createElement('div');
    errDiv.className = 'chat-msg chat-msg-ai';
    const errBubble = document.createElement('div');
    errBubble.className = 'chat-msg-bubble';
    errBubble.style.cssText = 'color:var(--red);border-color:rgba(248,113,113,0.2);';
    errBubble.textContent = `Error: ${error || 'Something went wrong'}`;
    errDiv.appendChild(errBubble);
    msgList.appendChild(errDiv);
  });

  /**
   * The "sent at" line under a message.
   *
   * Returns null when the message has no timestamp, which is every message
   * saved before this shipped. Those threads show no times rather than an
   * invented one — back-filling them from the conversation's start would put
   * the same clock on an exchange that ran for an hour, and a confidently
   * wrong timestamp is worse than an absent one.
   */
  function _buildMsgTime(m) {
    const label = formatMessageTime(m && m.ts);
    if (!label) return null;
    const el = document.createElement('div');
    el.className = 'chat-msg-time';
    el.textContent = label;
    // The hover form is always absolute and names the zone, so "Yesterday
    // 3:18 AM" can be resolved without arithmetic.
    el.title = formatMessageTimeFull(m.ts);
    return el;
  }

  // Expose for home page + history tab: open a saved conversation in the Chat panel
  // opts (a task's chat, ADR 0023 — src/overlay/tasks.js):
  //   task            the task this chat belongs to; its updates are messages
  //                   tagged `taskRun`, and lines marked `hidden` are context
  //                   for the model that the user never typed
  //   conversationId  the thread follow-ups continue (the chat the task was
  //                   made in); none → a fresh thread, never the last one
  window._qm_openConversation = function(session, opts = {}) {
    if (!session) return;
    const msgs = (session.messages || []).filter(m => m.role === 'user' || m.role === 'assistant');
    if (!msgs.length) return;
    if (opts.task && !opts.conversationId) window.electronAPI.overlayChatNew();

    // Navigate to historyView, Chat tab
    if (typeof switchView === 'function') switchView('historyView');
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.chats-tab[data-chats-tab="chat"]')?.classList.add('active');
    if ($('chatsHistoryPanel')) $('chatsHistoryPanel').style.display = 'none';
    if ($('chatsChatPanel'))   $('chatsChatPanel').style.display   = '';

    // Reset streaming state, clear panel
    if (_streaming) { window.electronAPI.overlayChatCancel(); _streaming = false; }
    _currentAiBubble = null;
    if (msgList) {
      msgList.innerHTML = ''; msgList.style.display = 'flex';
      delete msgList.dataset.taskId;   // tasks.js sets it again for a task's chat
      msgList.dataset.sessionId = session.id || '';
    }
    if (emptyState) emptyState.style.display = 'none';
    _hasConversation = true;
    if (newBtn) newBtn.style.display = '';

    // Render each message
    let _replayLastUser = ''; // user text preceding each assistant msg — feeds Regenerate
    for (const m of msgs) {
      // Context the model reads and the user never typed (a task's
      // instruction, the line before each update): not drawn.
      if (m.hidden) continue;
      if (m.role === 'user') {
        const userDiv = document.createElement('div');
        userDiv.className = 'chat-msg chat-msg-user';
        const bubble = document.createElement('div');
        bubble.className = 'chat-msg-bubble';
        let _text = m.content || '';
        let _chips = Array.isArray(m.ctxChips) ? m.ctxChips.slice() : [];
        if (!_chips.length && m.ctxLabel) {
          _chips = [{ label: m.ctxLabel, icon: m.ctxIcon || null, title: m.ctxLabel }];
        }
        // Legacy messages (before context chips existed) embedded the captured
        // screen text into the message itself. Never show that blob: strip it
        // and represent it as a chip whose tooltip carries a context snippet.
        const _legacy = _text.match(/^Screen Context:\n"""\n([\s\S]*?)\n"""\n\n([\s\S]*)$/);
        if (_legacy) {
          _text = _legacy[2];
          if (!_chips.length) {
            const _snippet = _legacy[1].replace(/\s+/g, ' ').trim().slice(0, 140);
            _chips = [{ label: 'Screen Context', title: _snippet || 'Screen context' }];
          }
        }
        // Persisted UPLOADED FILE (PDF/DOCX/…) — show a file chip so the user sees
        // what they attached on reopen, instead of a raw "[File: name]" prefix.
        if (m.attachedFile && m.attachedFile.name) {
          const fchip = document.createElement('div');
          fchip.className = 'conv-uploaded-file';
          fchip.title = m.attachedFile.name;
          fchip.innerHTML =
            `<span class="conv-uploaded-file__icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>` +
            `<span class="conv-uploaded-file__name"></span>`;
          fchip.querySelector('.conv-uploaded-file__name').textContent = m.attachedFile.name;
          bubble.appendChild(fchip);
          _text = _text.replace(/^\[File:[^\]]+\]\s*/i, '');
        }
        // Persisted image attachment — show the thumbnail (click to expand) and
        // drop the "[File: name]" text prefix, matching the strip.
        if (m.image) {
          const imgRow = document.createElement('div');
          imgRow.className = 'chat-msg-images';
          const img = document.createElement('img');
          img.className = 'chat-msg-image';
          img.src = m.image;
          img.title = 'Click to expand';
          img.addEventListener('click', () => openImageLightbox(m.image));
          imgRow.appendChild(img);
          bubble.appendChild(imgRow);
          _text = _text.replace(/^\[File:[^\]]+\]\s*/i, '');
        }
        // Context chips — what rode along with this message (Screen Context /
        // selected apps). Same renderer as live bubbles: max 2 visible, "+N"
        // overflow with hover tip, icons with monitor-glyph fallback.
        const _chipsRow = _buildMsgChipRow(_chips);
        if (_chipsRow) bubble.appendChild(_chipsRow);
        bubble.appendChild(document.createTextNode(_text));
        userDiv.appendChild(bubble);
        const _uTime = _buildMsgTime(m);
        if (_uTime) userDiv.appendChild(_uTime);
        msgList.appendChild(userDiv);
        _replayLastUser = _text;
      } else {
        const aiDiv = document.createElement('div');
        aiDiv.className = 'chat-msg chat-msg-ai';
        aiDiv.innerHTML = `<img src="assets/icons/1-icon.png" class="chat-msg-ai-logo" alt="">`;
        // A task's update (ADR 0023): tasks.js puts its day line above it and
        // folds it away when a newer one follows.
        if (m.taskRun) {
          aiDiv.dataset.taskRun = m.taskRun.runId || '';
          aiDiv.dataset.ranAt = m.taskRun.ranAt || '';
          aiDiv.dataset.headline = String(m.content || '').slice(0, 400);
        }

        // Parse [REMINDER] and [FILE] blocks, render as cards. Normalised
        // first: stored content keeps the model's escaped markers and a closer
        // it forgot, and every block regex below wants the plain, closed form.
        let aiText = normalizeControlMarkers(m.content || '');
        // [TASK] blocks: the task this reply made, as a card under it (filled
        // in live by tasks.js). [TASK_STOP] / [TASK_UPDATE] are said in words.
        let _histTaskCards = [];
        if (/\[TASK(?:_STOP|_UPDATE)?\]/.test(aiText)) {
          _histTaskCards = taskBlockCards(aiText);
          aiText = aiText.replace(/\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g, '').trim();
        }
        const rMatch = aiText.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
        if (rMatch) {
          aiText = aiText.replace(/\[REMINDER\][\s\S]*?\[\/REMINDER\]/g, '').trim();
          try {
            const rData = JSON.parse(rMatch[1]);
            // Same UTC-without-a-Z problem as the live card: this re-parses the
            // model's original [REMINDER] block out of stored message content.
            const rTime = rData.remind_at ? parseUtcInstant(rData.remind_at) : null;
            const now = Date.now();
            const isPast = rTime && rTime.getTime() <= now;
            const timeStr = rTime ? rTime.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
            const statusLabel = isPast ? 'Fired' : 'Upcoming';
            const statusCls = isPast ? 'qm-reminder-card--past' : '';
            const card = document.createElement('div');
            card.className = `qm-reminder-card ${statusCls}`;
            card.innerHTML = `<div class="qm-reminder-card__icon"><svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.2V7L8.7 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></div><div class="qm-reminder-card__body"><div class="qm-reminder-card__title">${esc(rData.title || 'Reminder')}</div><div class="qm-reminder-card__time">${timeStr}<span class="qm-reminder-card__status qm-reminder-card__status--${isPast ? 'past' : 'upcoming'}">${statusLabel}</span></div></div>`;
            aiDiv.appendChild(card);
          } catch {}
        }

        let _histFileCard = null;
        const fMatch = aiText.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/);
        if (fMatch) {
          aiText = aiText.replace(/\[FILE\][\s\S]*?\[\/FILE\]/g, '').trim();
          try {
            const fSpec = JSON.parse(fMatch[1]);
            const fname = fSpec.filename || `file.${fSpec.type || 'txt'}`;
            // Appended AFTER the text below (like live) — the file card sits
            // under the reply that introduces it, never above it.
            _histFileCard = _buildFileCard(fname, null, null, async () => {
              const result = await window.electronAPI.regenFile(fSpec);
              if (result && result.success) {
                return await window.electronAPI.downloadFile(result.filename, result.base64);
              }
            }, { spec: fSpec });
          } catch {}
        }

        if (NOTE_BLOCK_RE.test(aiText)) {
          renderNoteCards(aiText, aiDiv);
          aiText = stripNoteBlocks(aiText);
        }

        if (RULE_BLOCK_RE.test(aiText)) {
          renderRuleCards(aiText, aiDiv);
          aiText = stripRuleBlocks(aiText);
        }

        const bubble = document.createElement('div');
        bubble.className = 'chat-msg-bubble';
        // Markdown, matching live rendering (was raw text — replayed answers
        // lost their formatting on top of losing their action buttons).
        bubble.innerHTML = renderReply(aiText);
        // Persisted citations — the chips come back with the answer, so a
        // reopened chat is attributed exactly as it was live.
        // With no sources too: a bare-domain link is a chip either way.
        try { renderCitations(bubble, Array.isArray(m.sources) ? m.sources : []); } catch { /* never break a replay */ }
        const _aTime = _buildMsgTime(m);
        if (aiText.trim()) {
          const _t = aiText, _u = _replayLastUser;
          // A task's update has no question to ask again: no Regenerate.
          bubble.appendChild(_buildChatActionRow(() => _t, () => _u, _aTime, { regen: !m.taskRun }));
        }
        // Persisted photo grid — re-render above the text, same as live.
        if (Array.isArray(m.images) && m.images.length) {
          bubble.insertBefore(_buildImageGrid(m.images), bubble.firstChild);
        }
        aiDiv.appendChild(bubble);
        if (_histFileCard) aiDiv.appendChild(_histFileCard);
        for (const c of _histTaskCards) aiDiv.appendChild(c);
        // No action row (an answer with no text) → the stamp keeps its own line.
        if (_aTime && !_aTime.parentElement) aiDiv.appendChild(_aTime);
        msgList.appendChild(aiDiv);
      }
    }
    // Regenerate on a NEW answer after resuming continues from this thread's
    // last user message.
    _lastUserText = _replayLastUser || _lastUserText;

    msgList.scrollTop = msgList.scrollHeight;

    // Tell the backend to resume this conversation's history so follow-ups have full context
    window.electronAPI.overlayChatResume(msgs, opts.conversationId || undefined);
    // Task cards in a chat reopened from History show the task as it is now.
    try { window._qm_hydrateTaskCards?.(msgList); } catch { /* the card still reads */ }
    setTimeout(() => inputField?.focus(), 50);
  };
})();

// Expose functions on window for views.js lazy calls
window._qm_updateHome = updateHome;
window._qm_renderHistory = renderHistory;
window._qm_loadSettings = loadSettings;
window._qm_renderImportedConvs = renderImportedConvs;
