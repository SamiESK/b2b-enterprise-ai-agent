import { ICONS } from './icons.js';
import { stripDraftMarkers } from '../shared/drafts.js';
import { State } from './state.js';
import { $, esc, showOk, showErr } from './utils.js';
import { actionCard, cardButton, setCardSub, setButton, busyCard, renderDiff, parseFileMeta } from '../shared/action-cards.js';
import { addDriveButton } from '../shared/drive-save.js';
import { cardFor, slotFor } from '../shared/file-cards.js';
import { glyphHTML, setGlyph } from '../shared/status-line.js';
import { acquireMic } from '../shared/mic.js';
import { parseUtcInstant } from '../shared/message-time.js';
import { stripControlBlocks, normalizeControlMarkers } from '../shared/control-blocks.js';
import { addCanvasButton } from '../shared/canvas-button.js';
import { noteCardSummary, addedPreviewHtml, fillNoteTitle, withPreview } from '../shared/note-card.js';
import { isPlanLimitCode, buildPlanLimitCard } from '../shared/plan-limit.js';
import { isOwnKeyCode, buildOwnKeyCard } from '../shared/own-key-card.js';
import { buildCreditsOutCard } from '../shared/credits-out.js';
import { buildCutNotice, placeCutNotice, retireCutNotices } from '../shared/cut-notice.js';
import { isWriteStep, DEFAULT_TAIL } from '../shared/step-trail.js';
import { createRunCard, buildConfirmRow } from '../shared/run-card.js';
import { cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from '../shared/voice-text.js';
import { formatMessageTime, formatMessageTimeFull } from '../shared/message-time.js';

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
import { togglePicker, addAttachment, getContextPayload, getContextChipsForMessage, clearAllContext, renderChips, isScreenCtxEnabled } from './context-picker.js';
import { openImageLightbox } from '../shared/image-lightbox.js';
import { placePictures, coversFile } from '../shared/inline-pictures.js';
import { appendAssistantNote } from '../shared/assistant-note.js';
import { createAssistantSurface } from '../shared/assistant-surface.js';

const NOTE_BLOCK_RE = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/;
const NOTE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

function stripNoteBlocks(text) {
  return text.replace(/\[NOTE_(CREATE|UPDATE|DELETE)\][\s\S]*?\[\/NOTE_\1\]/g, '').trim();
}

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

const _MARKER_KEYWORDS = [
  'FILE', '/FILE', 'REMINDER', '/REMINDER',
  'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  '/NOTE_CREATE', '/NOTE_UPDATE', '/NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE',
  '/RULE_SUGGEST', '/RULE_CREATE', '/RULE_UPDATE', '/RULE_DELETE',
  'TASK', '/TASK', 'TASK_STOP', '/TASK_STOP', 'TASK_UPDATE', '/TASK_UPDATE',
];
const _MARKER_OPEN_RE = /\\?\[\\?\/?(?:FILE|REMINDER|IMAGES|NOTE\\?_(?:CREATE|UPDATE|DELETE)|RULE\\?_(?:SUGGEST|CREATE|UPDATE|DELETE)|TASK(?:\\?_(?:STOP|UPDATE))?)|ACTION\\?_JSON/;

function _hideStreamingMarkers(text) {
  if (!text) return text;
  let t = stripControlBlocks(text);
  const openIdx = t.search(/\[(?:\/?FILE|\/?REMINDER|\/?NOTE_(?:CREATE|UPDATE|DELETE)|\/?RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|\/?TASK(?:_STOP|_UPDATE)?)\]/);
  if (openIdx !== -1) t = t.slice(0, openIdx);
  const actIdx = t.search(/\bACTION_JSON\s*:?/);
  if (actIdx !== -1) t = t.slice(0, actIdx);
  const lastOpen = t.lastIndexOf('[');
  if (lastOpen !== -1 && !t.slice(lastOpen).includes(']')) {
    const partial = t.slice(lastOpen + 1).replace(/\\/g, '');
    if (_MARKER_KEYWORDS.some(k => k.startsWith(partial) || partial.startsWith(k))) {
      t = t.slice(0, lastOpen);
    }
  }
  return t.replace(/\\+$/, '');
}

const NOTE_BADGE = { CREATE: 'done', UPDATE: 'edit', DELETE: null };
function buildNoteCard(action, data) {
  const s = noteCardSummary(action, data);
  const card = actionCard({
    kind: action === 'DELETE' ? 'gone' : 'note',
    badge: NOTE_BADGE[action],
    icon: NOTE_ICON_SVG,
    title: s.title || 'Note',
    sub: [s.sub],
  });
  withPreview(card, addedPreviewHtml(s.added));
  card.dataset.noteAction = action;
  const id = data && data.id != null ? String(data.id) : '';
  if (id && action !== 'DELETE') {
    card.classList.add('qmac-clickable');
    card.title = 'Open in Notes';
    card.addEventListener('click', () => {
      if (card.dataset.noteId) return;
      if (typeof window._qm_switchView === 'function') window._qm_switchView('notesView');
      if (typeof window._qm_openNoteById === 'function') setTimeout(() => window._qm_openNoteById(id), 0);
    });
    if (!s.title && window.electronAPI?.getNotes) fillNoteTitle(card, id, () => window.electronAPI.getNotes()).catch(() => {});
  }
  return card;
}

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
      const r = await window.electronAPI.updateNote(note.id, note.title || 'Note', note.prev_body || '');
      if (!r || r.ok === false) throw new Error((r && r.error) || 'not saved');
      undoBtn.textContent = 'Restored';
    } catch { undoBtn.disabled = false; undoBtn.textContent = 'Undo'; }
  });
  card.replaceWith(ex);
}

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

function buildReminderCard(data, { live = false } = {}) {
  const d = data || {};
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

function _actionProvider(a) {
  if (a.type === 'save_to_drive') return 'google';
  if (a.type === 'save_to_onedrive' || a.type === 'reply_email') return 'microsoft';
  return a.provider || 'google';
}

function buildEmailCard(action) {
  const to = action.to || '', cc = action.cc || '', subject = action.subject || '', body = action.body || '';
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

function _wireReminderCard(card, reminder) {
  if (!card || !reminder || reminder.id == null) return;
  card.dataset.reminderId = reminder.id;
  const cact = card.querySelector('.qmac-cact');
  if (!cact || cact.querySelector('[data-dismiss]')) return;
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

async function _saveSuggestedRule(name, instructions, appScope) {
  const settings = await window.electronAPI.getSettings().catch(() => ({}));
  const existing = Array.isArray(settings && settings.writingRules) ? settings.writingRules : [];
  const rule = { id: _ruleUid(), name, instructions, appScope: appScope || null, addedAt: Date.now() };
  await window.electronAPI.saveSettings({ writingRules: [rule, ...existing] });
  return rule;
}

function _ruleScopeLabel(appScope) {
  if (!appScope) return '';
  const label = String(appScope).charAt(0).toUpperCase() + String(appScope).slice(1);
  return ` · only on ${esc(label)}`;
}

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

function _ruleScopeName(appScope) {
  if (!appScope) return '';
  return `only on ${String(appScope).charAt(0).toUpperCase()}${String(appScope).slice(1)}`;
}

function buildRuleCard(action, data) {
  const name = (data && data.name) || 'Rule';

  if (action === 'SUGGEST') {
    const instructions = (data && data.instructions) || '';
    const appScope = (data && data.appScope) || null;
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

function _goToRulesTab() {
  switchView('styleView');
  if (typeof window._qm_openRulesTab === 'function') setTimeout(() => window._qm_openRulesTab(), 0);
}

function renderRuleCards(fullText, container, beforeEl = null) {
  for (const { action, data } of _extractRuleBlocks(fullText).rules) {
    const card = buildRuleCard(action, data);
    if (beforeEl) container.insertBefore(card, beforeEl);
    else container.appendChild(card);
  }
}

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
  if (mode === 'dictation' && rawText && rawText !== clean) {
    try {
      const dictWords = JSON.parse(localStorage.getItem('qm_dict_words') || '[]');
      recFixes(rawText, clean, dictWords);
    } catch {}
  }
  if (mode === 'dictation' && micDurationMs) {
    recDictationSpeed(wordCount, micDurationMs);
  }
});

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
      entry.result = stripDraftMarkers(result);
      if (realIntent && entry.intent === 'ai') {
        if (!s.intentCounts) s.intentCounts = {};
        s.intentCounts['ai'] = Math.max((s.intentCounts['ai'] || 0) - 1, 0);
        s.intentCounts[realIntent] = (s.intentCounts[realIntent] || 0) + 1;
        reclassifyCmd(s, entry, realIntent);
        entry.intent = realIntent;
      }
      saveStats(s);
      updateHome();
    }
  } catch {}
});

async function populateProfile() {
  try {
    const user = await window.electronAPI.getAuthUser();
    if (!user) return;
    const name = user.name || user.email?.split('@')[0] || '';
    const email = user.email || '';
    const initials = name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2) || '?';

    const profileEl = $('topbarProfile');
    if (profileEl) profileEl.title = [name, email].filter(Boolean).join('\n');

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

    State.userName = name;
  } catch (e) { console.warn('[profile] failed:', e); }
}
populateProfile();

try {
  window.electronAPI.onAuthUserChanged?.(() => {
    populateProfile();
    if (typeof window._qm_loadProfile === 'function') { try { window._qm_loadProfile(); } catch {} }
  });
} catch {}

try {
  const feedSearch = $('feedSearch');
  if (feedSearch) feedSearch.addEventListener('input', e => renderHomeFeed(e.target.value.trim()));
} catch {}

try {
  $('homeNewChatBtn')?.addEventListener('click', () => {
    switchView('historyView');
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.chats-tab[data-chats-tab="chat"]')?.classList.add('active');
    if ($('chatsHistoryPanel')) $('chatsHistoryPanel').style.display = 'none';
    if ($('chatsChatPanel')) $('chatsChatPanel').style.display = '';
    setTimeout(() => $('chatsInputField')?.focus(), 50);
  });
} catch {}

try {
  $('homeActiveContinue')?.addEventListener('click', () => {
    window.electronAPI.openStrip?.();
  });
} catch {}

try {
  $('sidebarProfileMenu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('profileDropdown')?.classList.toggle('open');
  });
  $('profileDropdownBtn')?.addEventListener('click', () => {
    $('profileDropdown')?.classList.remove('open');
    switchView('profileView');
  });
} catch {}

try {
  $('sidebarCollapseBtn')?.addEventListener('click', () => {
    document.querySelector('.sidebar')?.classList.toggle('collapsed');
  });
} catch {}

try {
  $('winMinBtn')?.addEventListener('click', () => window.electronAPI.minimizeWindow());
  $('winMaxBtn')?.addEventListener('click', () => window.electronAPI.maximizeWindow());
  $('winCloseBtn')?.addEventListener('click', () => window.electronAPI.closeWindow());
} catch {}


(function initOverlayChat() {
  const inputField = $('chatsInputField');
  const micBtn     = $('chatsMicBtn');
  const sendBtn    = $('chatsSendBtn');
  const emptyState = $('chatsChatEmpty');
  const msgList    = $('chatsMessages');
  if (!inputField || !sendBtn) return;

  let _streaming = false;
  let _currentAiBubble = null;
  let _chatSources = null;
  let _currentAiFullText = '';
  let _streamHasMarker = false;
  let _streamMarkerScanFrom = 0;
  let _hasConversation = false;
  let _silentMeetingCtx = null;
  const newBtn = $('chatsNewBtn');
  const attachBtn = $('chatsAttachBtn');
  const stopBtn = $('chatsStopBtn');

  const _scrollBtn = $('chatsScrollBtn');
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
    _scrollBtn.classList.toggle('generating', _streaming);
  }
  function _flashScrollbar() {
    msgList.classList.add('scrolling');
    clearTimeout(_scrollbarHideTimer);
    _scrollbarHideTimer = setTimeout(() => msgList.classList.remove('scrolling'), 1000);
  }
  function _jumpListToBottom() {
    _userScrolledUp = false;
    if (_streaming) { _startFollowLoop(); _updateScrollBtn(); return; }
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

  attachBtn?.addEventListener('click', () => togglePicker());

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

  let _micRec = null;
  let _micStream = null;
  let _micCancelled = false;
  let _micStarting = false, _micStopPending = false;

  const inputBar   = $('chatsInputBar');
  const listenBars = $('chatsListenBars');
  const listenLbl  = $('chatsListenLabel');
  const listenTime = $('chatsListenTime');
  let _levelCtx = null, _levelRaf = null, _timerInt = null, _startedAt = 0;

  function _fmtElapsed(ms) {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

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
    } catch { }
  }

  function _stopLevelMeter() {
    if (_levelRaf) { cancelAnimationFrame(_levelRaf); _levelRaf = null; }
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
        _micStopPending = false;
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      _micStream = stream;
      mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      const rec = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 128000 });
      const chunks = [];
      _micRec = rec;
      _micCancelled = false;
      rec.ondataavailable = e => { if (e.data?.size > 0) chunks.push(e.data); };
      rec.onstop = async () => {
        const cancelled = _micCancelled;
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
      const missing = err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError' || err?.name === 'OverconstrainedError';
      if (!missing) { try { window.electronAPI.micPermissionDenied?.(); } catch {} }
    }
  }

  function _stopVoiceInput({ cancel = false } = {}) {
    if (_micStarting) { _micStopPending = true; return; }
    const rec = _micRec;
    if (!rec) return;
    if (cancel) _micCancelled = true;
    if (rec._stopAsked) return;
    rec._stopAsked = Date.now();
    setTimeout(() => { try { if (rec.state !== 'inactive') rec.stop(); } catch {} }, 300);
  }

  micBtn?.addEventListener('click', () => {
    if (_meetingRecording) return;
    if (_overlayMicRecording || _micStarting) _stopVoiceInput();
    else _startVoiceInput();
  });
  $('chatsListenConfirm')?.addEventListener('click', () => _stopVoiceInput());
  $('chatsListenCancel')?.addEventListener('click', () => _stopVoiceInput({ cancel: true }));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && _overlayMicRecording) { e.stopPropagation(); _stopVoiceInput({ cancel: true }); }
  }, true);

  try {
    window.electronAPI.onStripMicActive(() => {
      if (micBtn) { micBtn.disabled = true; micBtn.style.opacity = '0.35'; micBtn.style.pointerEvents = 'none'; }
    });
    window.electronAPI.onStripMicIdle(() => {
      if (micBtn) { micBtn.disabled = false; micBtn.style.opacity = ''; micBtn.style.pointerEvents = ''; }
    });
  } catch {}

  stopBtn?.addEventListener('click', () => {
    if (!_streaming) return;
    window.electronAPI.overlayChatCancel();
    _streaming = false;
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) thinking.remove();
    if (_overlayWordTimer) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; }
    if (_currentAiBubble) { _currentAiBubble._qmFull = _currentAiFullText; _currentAiBubble._qmResumed = false; }
    _finishOverlayDone();
    _showStopBtn(false);
    _updateScrollBtn();
  });

  function _showStopBtn(show) {
    if (stopBtn) stopBtn.style.display = show ? 'flex' : 'none';
    if (sendBtn) sendBtn.style.display = show ? 'none' : 'flex';
  }

  let _userScrolledUp = false;
  msgList.addEventListener('scroll', () => {
    if (_isProgScroll()) return;
    const distFromBottom = msgList.scrollHeight - msgList.clientHeight - msgList.scrollTop;
    _userScrolledUp = distFromBottom > 30;
    _flashScrollbar();
    _updateScrollBtn();
  });
  msgList.addEventListener('wheel', (e) => {
    if (e.deltaY < 0) { _userScrolledUp = true; _updateScrollBtn(); }
  }, { passive: true });
  function _scrollToBottom() {
    if (_userScrolledUp) return;
    _markProgScroll();
    msgList.scrollTop = msgList.scrollHeight;
  }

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

  let _pasteCount = 0;
  inputField.addEventListener('paste', e => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageItems = [...items].filter(i => i.type.startsWith('image/'));
    if (imageItems.length === 0) return;
    e.preventDefault();
    imageItems.forEach(item => {
      const blob = item.getAsFile();
      if (!blob) return;
      const reader = new FileReader();
      reader.onload = () => {
        const base64 = String(reader.result || '').split(',')[1];
        if (!base64) return;
        const ext = blob.type.split('/')[1] || 'png';
        _pasteCount += 1;
        const name = `pasted-image-${_pasteCount}.${ext}`;
        addAttachment({ type: 'image', name, mimeType: blob.type, base64, content: null, preview: null }, { source: 'paste' });
      };
      reader.readAsDataURL(blob);
    });
  });

  const _refreshSendState = () => { if (sendBtn) sendBtn.disabled = inputField.value.trim().length === 0; };
  inputField.addEventListener('input', _refreshSendState);
  _refreshSendState();

  const _autoSize = () => {
    inputField.style.height = 'auto';
    inputField.style.height = Math.min(inputField.scrollHeight, 160) + 'px';
  };
  inputField.addEventListener('input', _autoSize);
  window._qmResetChatInputHeight = () => { inputField.style.height = 'auto'; };

  newBtn?.addEventListener('click', () => {
    if (!_hasConversation) return;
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
    retireCutNotices(msgList);
    inputField.value = '';
    inputField.style.height = 'auto';
    _refreshSendState();
    _showStopBtn(true);

    if (emptyState) emptyState.style.display = 'none';
    if (msgList) msgList.style.display = 'flex';
    if (!_hasConversation) {
      _hasConversation = true;
      if (newBtn) { newBtn.style.display = ''; newBtn.style.animation = 'none'; void newBtn.offsetWidth; newBtn.style.animation = ''; }
    }

    const msgChips = getContextChipsForMessage();
    const ctxPayload = getContextPayload();
    const attachments = ctxPayload?.attachments || undefined;

    const userDiv = document.createElement('div');
    userDiv.className = 'chat-msg chat-msg-user';
    const bubble = document.createElement('div');
    bubble.className = 'chat-msg-bubble';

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
    const _liveUserTime = _buildMsgTime({ ts: Date.now() });
    if (_liveUserTime) userDiv.appendChild(_liveUserTime);
    msgList.appendChild(userDiv);

    const thinkDiv = document.createElement('div');
    thinkDiv.className = 'chat-msg-thinking';
    thinkDiv.innerHTML = glyphHTML('thinking');
    const thinkLabel = document.createElement('span');
    thinkLabel.className = 'chat-msg-thinking-label qms-sh';
    thinkLabel.textContent = 'Thinking\u2026';
    thinkDiv.appendChild(thinkLabel);
    msgList.appendChild(thinkDiv);
    _userScrolledUp = false;
    msgList.scrollTop = msgList.scrollHeight;

    _currentAiBubble = null;
    _currentAiFullText = '';
    _lastUserText = msg;

    const meetingCtx = ctxPayload?.meetingContext || _silentMeetingCtx || undefined;
    _silentMeetingCtx = null;
    const _canvas = window._qm_canvas && window._qm_canvas.state.open ? window._qm_canvas : null;
    if (_canvas) {
      const _sendArgs = [msg, Array.isArray(attachments) ? attachments.slice() : attachments, ctxPayload?.selectedApps || undefined, meetingCtx, isScreenCtxEnabled()];
      _canvas.beforeSend().catch(() => null).then((canvas) => window.electronAPI.overlayChatSend(..._sendArgs, canvas || undefined));
    } else window.electronAPI.overlayChatSend(msg, attachments, ctxPayload?.selectedApps || undefined, meetingCtx, isScreenCtxEnabled());
    clearAllContext();
  }

  function _switchToChatTab() {
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.chats-tab[data-chats-tab="chat"]')?.classList.add('active');
    if ($('chatsHistoryPanel')) $('chatsHistoryPanel').style.display = 'none';
    if ($('chatsChatPanel')) $('chatsChatPanel').style.display = '';
  }

  sendBtn.addEventListener('click', () => { _switchToChatTab(); sendMessage(inputField.value); });
  inputField.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); _switchToChatTab(); sendMessage(inputField.value); }
  });
  inputField.addEventListener('input', () => {
    if (inputField.value.trim()) _switchToChatTab();
  });

  document.querySelectorAll('.chats-starter').forEach(btn => {
    btn.addEventListener('click', () => {
      _switchToChatTab();
      sendMessage(btn.textContent);
    });
  });

  let _overlayWordTimer = null;
  let _lastUserText = '';
  function _appendStreamText(node, s) {
    const lc = node.lastChild;
    if (lc && lc.nodeType === 3) lc.appendData(s);
    else node.appendChild(document.createTextNode(s));
  }
  let _drainBtnTs = 0;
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

  try {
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

  let _ovRun = null;
  let _ovRunRow = null;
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
  function _ovStatusToTail(label) {
    if (label && _streaming && _ovRun && !_ovRun.finished) _ovRun.head(label);
  }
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
    if (/ACTION\\?_JSON/.test(text) && _ovRunMarks.act !== (/send_email/.test(text) ? 'mail' : 'any')) {
      _ovRunMarks.act = /send_email/.test(text) ? 'mail' : 'any';
      const run = _ovEnsureRun();
      if (run && !run.hasReal('w4')) run.action('w4', { state: 'run', kind: 'mail', title: _ovRunMarks.act === 'mail' ? 'Writing the email' : 'Preparing it for you' });
    }
  }
  try {
    window.electronAPI.onOverlayChatStep?.((step) => {
      if (!step || !step.id) return;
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

  window.electronAPI.onOverlayChatChunk(({ text }) => {
    if (!_streaming) return;
    _startFollowLoop();
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) { thinking.remove(); if (_ovRun && !_ovRun.finished && thinking === _ovRunRow) _ovRun.head('Writing the answer\u2026'); }

    if (!_currentAiBubble) {
      const aiDiv = document.createElement('div');
      aiDiv.className = 'chat-msg chat-msg-ai';
      aiDiv.innerHTML = `<img src="assets/icons/1-icon.png" class="chat-msg-ai-logo" alt=""><div class="chat-msg-bubble"></div>`;
      const _liveAiTime = _buildMsgTime({ ts: Date.now() });
      if (_liveAiTime) aiDiv.appendChild(_liveAiTime);
      msgList.appendChild(aiDiv);
      _currentAiBubble = aiDiv.querySelector('.chat-msg-bubble');
      _currentAiFullText = '';
      _streamHasMarker = false;
      _streamMarkerScanFrom = 0;
    }
    _currentAiFullText += text;

    if (!_streamHasMarker) {
      const from = Math.max(0, _streamMarkerScanFrom - 16);
      if (_MARKER_OPEN_RE.test(_currentAiFullText.slice(from))) _streamHasMarker = true;
      _streamMarkerScanFrom = _currentAiFullText.length;
    }
    const displayText = _streamHasMarker ? _hideStreamingMarkers(_currentAiFullText) : _currentAiFullText;
    const parent = _currentAiBubble.parentElement;

    if (_streamHasMarker) _ovAnnounce(_currentAiFullText);

    if (_streamHasMarker && /\[RULE_/.test(_currentAiFullText) && parent && !parent.querySelector('.qmac-proc-rule')) {
      const c = busyCard({ kind: 'rule', icon: RULE_ICON_SVG, title: 'Updating rules' });
      c.classList.add('qmac-processing', 'qmac-proc-rule');
      parent.insertBefore(c, _currentAiBubble);
    }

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
  });

  let _creditsOut = null;
  window.electronAPI.onOverlayChatPremiumExhausted?.((data) => { _creditsOut = data || {}; });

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
    _updateScrollBtn();
    _showStopBtn(false);
    const thinking = msgList.querySelector('.chat-msg-thinking');
    if (thinking) thinking.remove();

    if (_overlayWordTimer) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; }
    const _answer = _currentAiBubble;
    if (_answer) { _answer._qmFull = _currentAiFullText; _answer._qmResumed = false; }
    _finishOverlayDone();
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

  window.electronAPI.onOverlayChatSources?.(({ sources }) => {
    if (!sources || !sources.length) return;
    _chatSources = sources;
    if (!msgList) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    const bubble = lastAi && lastAi.querySelector('.chat-msg-bubble');
    if (bubble && !_currentAiBubble) {
      try { renderCitations(bubble, sources); _chatSources = null; } catch { }
    }
  });

  const _pictureApi = {
    fetchPicture: (id) => window.electronAPI.fetchPicture(id),
    downloadFile: (name, base64) => window.electronAPI.downloadFile(name, base64),
    copyPicture: (base64) => window.electronAPI.copyPicture(base64),
  };

  window.electronAPI.onOverlayChatPicture?.(({ picture }) => {
    if (!msgList || !picture) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    if (!lastAi) return;
    placePictures(lastAi, [picture], _pictureApi, { after: lastAi.querySelector('.chat-msg-bubble') });
    try { msgList.scrollTop = msgList.scrollHeight; } catch {}
  });

  window.electronAPI.onOverlayChatImages?.(({ images }) => {
    if (!msgList || !images || !images.length) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    if (!lastAi || lastAi.querySelector('.search-images-grid')) return;
    const host = lastAi.querySelector('.chat-msg-bubble') || lastAi;
    host.insertBefore(_buildImageGrid(images), host.firstChild);
    try { msgList.scrollTop = msgList.scrollHeight; } catch {}
  });

  function _buildImageGrid(images) {
    const grid = document.createElement('div');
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
    box.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    render();
    document.body.appendChild(box);
  }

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

    if (_currentAiBubble) {
      const full = normalizeControlMarkers(_currentAiFullText || '');
      const parent = _currentAiBubble.parentElement;
      const _cardsFrom = Number.isFinite(_currentAiBubble._qmCardsFrom) ? _currentAiBubble._qmCardsFrom : 0;
      const cards = _cardsFrom ? full.slice(_cardsFrom) : full;
      _currentAiBubble._qmCardsFrom = null;

      parent?.querySelectorAll('.qm-reminder-processing, .qmac-processing').forEach(el => el.remove());

      const _run = _ovRun && _ovRun.el.isConnected && !_ovRun.finished ? _ovRun : null;
      const reminderMatch = cards.match(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/);
      if (reminderMatch) {
        try {
          const rData = JSON.parse(reminderMatch[1]);
          const rc = buildReminderCard(rData, { live: true });
          if (_run) _run.attach('w1', rc); else parent.insertBefore(rc, _currentAiBubble);
          reconcileReminderActions();
        } catch {}
      }

      const fileMatch = cards.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/);
      if (fileMatch) {
        try {
          const fSpec = JSON.parse(fileMatch[1]);
          const fname = fSpec.filename || `file.${fSpec.type || 'txt'}`;
          parent.dataset.pendingFile = '1';
          const card = _buildFileCard(fname, null, null, async () => {
            const result = await window.electronAPI.regenFile(fSpec, { server: true });
            if (result && result.success) {
              if (result.note) { try { showErr(result.note); } catch {} }
              return await window.electronAPI.downloadFile(result.filename, result.base64);
            }
          }, { spec: fSpec });
          card.dataset.fileCard = '1';
          if (_run) _run.attach('w3', card); else parent.appendChild(card);
        } catch {}
      }

      if (NOTE_BLOCK_RE.test(cards)) {
        if (_run) {
          const nf = document.createElement('div');
          renderNoteCards(cards, nf, null);
          [...nf.children].forEach((c, i) => _run.attach(i ? `w2.${i}` : 'w2', c));
        } else renderNoteCards(cards, parent, _currentAiBubble);
        reconcileNoteActions();
      }

      if (RULE_BLOCK_RE.test(cards)) renderRuleCards(cards, parent, _currentAiBubble);

      if (parent && cards.indexOf('[TASK]') !== -1) {
        for (const c of taskBlockCards(cards)) {
          if (parent.querySelector(`.qmac-taskcard[data-task-title="${CSS.escape(c.dataset.taskTitle || '')}"]`)) continue;
          parent.appendChild(c);
        }
      }

      let cleanText = stripControlBlocks(full);
      cleanText = stripRuleBlocks(cleanText);
      cleanText = cleanText.replace(/\[FILE\]\s*\{[\s\S]*$/, '').replace(/\[\/?FILE\]/g, '').trim();
      _currentAiBubble.innerHTML = renderReply(cleanText);
      try { renderCitations(_currentAiBubble, Array.isArray(_chatSources) ? _chatSources : []); } catch { }
      if (Array.isArray(_chatSources) && _chatSources.length) _chatSources = null;
      if (cleanText) {
        const _aiDiv = _currentAiBubble.parentElement;
        const _stamp = _aiDiv ? _aiDiv.querySelector(':scope > .chat-msg-time') : null;
        const actions = _buildChatActionRow(() => cleanText, () => _lastUserText, _stamp);
        _currentAiBubble.appendChild(actions);
        isAiVoiceMode().then(on => { if (on) { try { speak(cleanText); } catch {} } });
      }
    }
    _currentAiFullText = '';
    _currentAiBubble = null;
    _scrollToBottom();
    _updateScrollBtn();
    updateHome();
    if (_ovRun && _ovRun.el.isConnected && !_ovRun.finished) _ovRun.finish();
  }

  try {
    window.electronAPI.onReminderAction((data) => {
      if (data && data.reminder) {
        _pendingReminderActions.push({ reminder: data.reminder });
        try { reconcileReminderActions(); } catch {}
      }
    });
  } catch {}

  try {
    window.electronAPI.onActionPending((data) => {
      const action = data && data.action;
      if (!action) return;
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
      const _ais = msgList ? msgList.querySelectorAll('.chat-msg-ai') : [];
      const lastAi = _ais.length ? _ais[_ais.length - 1] : null;
      if (lastAi && lastAi.parentElement) lastAi.parentElement.insertBefore(card, lastAi.nextSibling);
      else if (msgList) msgList.appendChild(card);
    });
  } catch {}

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
  } catch { }
  try {
    if (window.electronAPI.onAssistantResult) {
      window.electronAPI.onAssistantResult((result) => {
        const hadCard = !!(result && result.status !== 'refused' && _ovAssistant && _ovAssistant.takeShown());
        if (!hadCard) appendAssistantNote(msgList, '.chat-msg-ai', result);
      });
    }
  } catch {}

  try {
    window.electronAPI.onNoteAction((data) => {
      if (typeof window._qm_loadNotes === 'function') { try { window._qm_loadNotes(); } catch {} }
      if (data && data.action) {
        _pendingNoteActions.push({ action: data.action, note: data.note });
        try { reconcileNoteActions(); } catch {}
      }
    });
  } catch {}

  try {
    window.electronAPI.onRuleAction((data) => {
      if (!data || !data.action || data.action === 'rule_suggested') return;
      _syncRuleActionToLocalSettings(data.action, data.rule);
    });
  } catch {}

  window.electronAPI.onFileReady((file) => {
    if (!file) return;
    if (!msgList) return;
    const aiMsgs = msgList.querySelectorAll('.chat-msg-ai');
    const lastAi = aiMsgs[aiMsgs.length - 1];
    if (!lastAi) return;
    if (coversFile(lastAi, file)) return;

    const cards = [...new Set([...lastAi.querySelectorAll('[data-file-card]'), ...(_ovRun && _ovRun.el.isConnected ? _ovRun.el.querySelectorAll('[data-file-card]') : [])])];
    const existing = cardFor(cards, file);
    if (existing) {
      existing._driveFile = file;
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
        if (file.size) {
          const ext = (file.filename || '').split('.').pop().toUpperCase();
          const sizeStr = file.size < 1048576 ? `${Math.round(file.size/1024)} KB` : `${(file.size/1048576).toFixed(1)} MB`;
          setCardSub(existing, [ext, sizeStr]);
        }
      }
      return;
    }

    const card = _buildFileCard(file.filename, file.size, file.mime, async () => {
      return await window.electronAPI.downloadFile(file.filename, file.base64);
    }, file);
    card.dataset.fileCard = '1';
    const _bub = lastAi.querySelector('.chat-msg-bubble');
    const _lastCard = cards[cards.length - 1];
    if (_ovRun && _ovRun.el.isConnected) _ovRun.attach(slotFor(cards.length), card);
    else if (_lastCard && _lastCard.parentElement) _lastCard.after(card);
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
    card._driveFile = driveFile || null;
    addDriveButton(card, window.electronAPI, (msg) => { try { showErr(msg); } catch {} });
    addCanvasButton(card, { isOn: () => window.electronAPI.canvasOn(), open: (spec) => window._qm_canvas?.openFromFile(spec) });
    return card;
  }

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

    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-weight:700;font-size:15px;color:#fff;margin-bottom:4px;line-height:1.3;';
    titleEl.textContent   = _fmtTitle(meeting);
    bubbleEl.appendChild(titleEl);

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

  window.electronAPI.onOverlayChatError(({ error, code, continued } = {}) => {
    if (continued && _currentAiBubble && _currentAiBubble._qmResumed) {
      const bubble = _currentAiBubble;
      _streaming = false;
      _showStopBtn(false);
      if (_overlayWordTimer) { clearInterval(_overlayWordTimer); _overlayWordTimer = null; }
      _currentAiFullText = typeof bubble._qmFull === 'string' ? bubble._qmFull : _currentAiFullText;
      bubble._qmCardsFrom = normalizeControlMarkers(_currentAiFullText).length;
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

  function _buildMsgTime(m) {
    const label = formatMessageTime(m && m.ts);
    if (!label) return null;
    const el = document.createElement('div');
    el.className = 'chat-msg-time';
    el.textContent = label;
    el.title = formatMessageTimeFull(m.ts);
    return el;
  }

  window._qm_openConversation = function(session, opts = {}) {
    if (!session) return;
    const msgs = (session.messages || []).filter(m => m.role === 'user' || m.role === 'assistant');
    if (!msgs.length) return;
    if (opts.task && !opts.conversationId) window.electronAPI.overlayChatNew();

    if (typeof switchView === 'function') switchView('historyView');
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.chats-tab[data-chats-tab="chat"]')?.classList.add('active');
    if ($('chatsHistoryPanel')) $('chatsHistoryPanel').style.display = 'none';
    if ($('chatsChatPanel'))   $('chatsChatPanel').style.display   = '';

    if (_streaming) { window.electronAPI.overlayChatCancel(); _streaming = false; }
    _currentAiBubble = null;
    if (msgList) {
      msgList.innerHTML = ''; msgList.style.display = 'flex';
      delete msgList.dataset.taskId;
      msgList.dataset.sessionId = session.id || '';
    }
    if (emptyState) emptyState.style.display = 'none';
    _hasConversation = true;
    if (newBtn) newBtn.style.display = '';

    let _replayLastUser = '';
    for (const m of msgs) {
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
        const _legacy = _text.match(/^Screen Context:\n"""\n([\s\S]*?)\n"""\n\n([\s\S]*)$/);
        if (_legacy) {
          _text = _legacy[2];
          if (!_chips.length) {
            const _snippet = _legacy[1].replace(/\s+/g, ' ').trim().slice(0, 140);
            _chips = [{ label: 'Screen Context', title: _snippet || 'Screen context' }];
          }
        }
        const _files = Array.isArray(m.attachedFiles) && m.attachedFiles.length
          ? m.attachedFiles
          : (m.attachedFile && m.attachedFile.name ? [m.attachedFile] : []);
        for (const _f of _files) {
          if (!_f || !_f.name) continue;
          const fchip = document.createElement('div');
          fchip.className = 'conv-uploaded-file';
          fchip.title = _f.name;
          fchip.innerHTML =
            `<span class="conv-uploaded-file__icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>` +
            `<span class="conv-uploaded-file__name"></span>`;
          fchip.querySelector('.conv-uploaded-file__name').textContent = _f.name;
          bubble.appendChild(fchip);
          _text = _text.replace(/^\[File:[^\]]+\]\s*/i, '');
        }
        if (m.image) {
          const imgRow = document.createElement('div');
          imgRow.className = 'chat-msg-images';
          const _srcs = Array.isArray(m.images) && m.images.length ? m.images : [m.image];
          for (const _src of _srcs) {
            const img = document.createElement('img');
            img.className = 'chat-msg-image';
            img.src = _src;
            img.title = 'Click to expand';
            img.addEventListener('click', () => openImageLightbox(_src));
            imgRow.appendChild(img);
          }
          bubble.appendChild(imgRow);
          _text = _text.replace(/^\[File:[^\]]+\]\s*/i, '');
        }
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
        if (m.taskRun) {
          aiDiv.dataset.taskRun = m.taskRun.runId || '';
          aiDiv.dataset.ranAt = m.taskRun.ranAt || '';
          aiDiv.dataset.headline = String(m.content || '').slice(0, 400);
        }

        let aiText = normalizeControlMarkers(m.content || '');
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
            _histFileCard = _buildFileCard(fname, null, null, async () => {
              const result = await window.electronAPI.regenFile(fSpec, { server: true });
              if (result && result.success) {
                if (result.note) { try { showErr(result.note); } catch {} }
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
        bubble.innerHTML = renderReply(aiText);
        try { renderCitations(bubble, Array.isArray(m.sources) ? m.sources : []); } catch { }
        const _aTime = _buildMsgTime(m);
        if (aiText.trim()) {
          const _t = aiText, _u = _replayLastUser;
          bubble.appendChild(_buildChatActionRow(() => _t, () => _u, _aTime, { regen: !m.taskRun }));
        }
        if (Array.isArray(m.images) && m.images.length) {
          bubble.insertBefore(_buildImageGrid(m.images), bubble.firstChild);
        }
        aiDiv.appendChild(bubble);
        if (_histFileCard) aiDiv.appendChild(_histFileCard);
        if (Array.isArray(m.pictures) && m.pictures.length) placePictures(aiDiv, m.pictures, _pictureApi, { after: bubble });
        for (const c of _histTaskCards) aiDiv.appendChild(c);
        if (_aTime && !_aTime.parentElement) aiDiv.appendChild(_aTime);
        msgList.appendChild(aiDiv);
      }
    }
    _lastUserText = _replayLastUser || _lastUserText;

    msgList.scrollTop = msgList.scrollHeight;

    window.electronAPI.overlayChatResume(msgs, opts.conversationId || undefined);
    try { window._qm_hydrateTaskCards?.(msgList); } catch { }
    setTimeout(() => inputField?.focus(), 50);
  };
})();

window._qm_updateHome = updateHome;
window._qm_renderHistory = renderHistory;
window._qm_loadSettings = loadSettings;
window._qm_renderImportedConvs = renderImportedConvs;
