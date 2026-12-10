import { conversation, streamText, CFG, modelDisplayLabel, getResolvedModel, getStatusLabel } from './state.js';
import { buildCreditsOutCard } from '../shared/credits-out.js';
import { cardFor, slotFor, filesReady } from '../shared/file-cards.js';
import { isWriteStep, DEFAULT_TAIL } from '../shared/step-trail.js';
import { createRunCard, buildConfirmRow, isShowableLabel } from '../shared/run-card.js';
import { convThread, _streamingBubbleEl, setStreamingBubbleEl, _streamingThinkRowEl, setStreamingThinkRowEl, _firstChunkReceived, setFirstChunkReceived, _hideThinking, setConvScrollTop } from './elements.js';
import { adjustHeight } from './fade.js';
import { makeSpeakBtn, speak, ttsStreamReset, ttsStreamFeed, ttsStreamFlush } from './tts.js';
import { renderMarkdown, renderReply } from '../shared/markdown.js';
import { openImageLightbox, buildImageGrid } from '../shared/image-lightbox.js';
import { renderCitations } from '../shared/citations.js';
import { placePictures } from '../shared/inline-pictures.js';
import { parseUtcInstant } from '../shared/message-time.js';
import { stripControlBlocks, normalizeControlMarkers } from '../shared/control-blocks.js';
import { hasDraft, stripDraftMarkers, emailWithoutBlock } from '../shared/drafts.js';
import { noteCardSummary, addedPreviewHtml, fillNoteTitle, withPreview } from '../shared/note-card.js';
import { actionCard, cardButton, setCardSub, setButton, busyCard, renderDiff, parseFileMeta } from '../shared/action-cards.js';
import { addDriveButton } from '../shared/drive-save.js';
import { addCanvasButton } from '../shared/canvas-button.js';
import { glyphHTML, setGlyph } from '../shared/status-line.js';
import { taskBlocks } from '../shared/tasks.js';
import { taskCard, taskFailedCard } from '../shared/task-card.js';

export const _renderMarkdown = renderMarkdown;
const _renderReply = renderReply;

function _escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const NOTE_BLOCK_RE = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/;
const NOTE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

function _stripNoteBlocks(text) {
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

function _stripRuleBlocks(text) {
  return _extractRuleBlocks(text).text;
}

function _stripImageBlocks(text) {
  return text.replace(/\[IMAGES\][\s\S]*?\[\/IMAGES\]/g, '').trim();
}

export function extractFileBlocks(text) {
  if (!text || text.indexOf('[FILE]') === -1) return { text, spec: null };
  let spec = null, out = '', i = 0;
  while (i < text.length) {
    const idx = text.indexOf('[FILE]', i);
    if (idx === -1) { out += text.slice(i); break; }
    out += text.slice(i, idx);
    const j = text.indexOf('{', idx);
    const closerIdx = text.indexOf('[/FILE]', idx);
    const nextFile = text.indexOf('[FILE]', idx + 6);

    if (j === -1) {
      i = closerIdx !== -1 ? closerIdx + 7 : (nextFile !== -1 ? nextFile : text.length);
      continue;
    }

    let depth = 0, inStr = false, esc = false, end = -1;
    for (let k = j; k < text.length; k++) {
      const ch = text[k];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
    }

    let parsed = null;
    if (end !== -1) { try { parsed = JSON.parse(text.slice(j, end + 1)); } catch {} }
    if (parsed) {
      if (!spec) spec = parsed;
      let after = end + 1;
      const close = text.slice(after).match(/^[\s\}]*\[\/FILE\]/);
      if (close) after += close[0].length;
      i = after;
    } else {
      const regionEnd = closerIdx !== -1 ? closerIdx : (nextFile !== -1 ? nextFile : text.length);
      if (!spec) { try { spec = JSON.parse(text.slice(j, regionEnd)); } catch {} }
      i = closerIdx !== -1 ? closerIdx + 7 : regionEnd;
    }
  }
  out = out.replace(/\[\/?FILE\]/g, '');
  return { text: out, spec };
}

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
  const card = actionCard({ kind: 'file', badge: 'done', icon: _FILE_ICON, title: fname, sub: [ext, sizeStr] });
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
      if (!base64 && f.spec) {
        const result = await window.stripAPI.regenFile(f.spec, { server: true });
        if (!result || !result.success) throw new Error('regen failed');
        if (result.note) { try { window._qm_showError?.(result.note); } catch {} }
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
  card._driveFile = file;
  addDriveButton(card, window.stripAPI, (msg) => { try { window._qm_showError?.(msg); } catch {} });
  addCanvasButton(card, { isOn: () => window.stripAPI.canvasOn?.(), open: (spec) => window.stripAPI.openCanvas?.(spec) });
  return card;
}

export function upgradeFileCard(card, file) {
  if (!card || !file) return;
  card._file = file;
  card._driveFile = file;
  const { ext, sizeStr } = _fileCardMeta(file);
  setCardSub(card, [ext, sizeStr]);
}

const _MARKER_KEYWORDS = [
  'FILE', '/FILE', 'REMINDER', '/REMINDER', 'IMAGES', '/IMAGES',
  'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  '/NOTE_CREATE', '/NOTE_UPDATE', '/NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE',
  '/RULE_SUGGEST', '/RULE_CREATE', '/RULE_UPDATE', '/RULE_DELETE',
  'TASK', '/TASK', 'TASK_STOP', '/TASK_STOP', 'TASK_UPDATE', '/TASK_UPDATE',
  'DRAFT', '/DRAFT',
];

const _MARKER_OPEN_RE = /\\?\[\\?\/?(?:FILE|REMINDER|IMAGES|NOTE\\?_(?:CREATE|UPDATE|DELETE)|RULE\\?_(?:SUGGEST|CREATE|UPDATE|DELETE)|TASK(?:\\?_(?:STOP|UPDATE))?|DRAFT)|ACTION\\?_JSON|\[D(?:R(?:A(?:F(?:T)?)?)?)?$/;
let _streamHasMarker = false;
let _streamMarkerScanFrom = 0;
function _hideStreamingMarkers(text) {
  if (!text) return text;
  let t = text.replace(/^\s*INTENT:\s*[a-z_]+\b[^\n]*(?:\n|$)/i, '');
  t = stripControlBlocks(t);
  const openIdx = t.search(/\[(?:\/?FILE|\/?REMINDER|\/?IMAGES|\/?NOTE_(?:CREATE|UPDATE|DELETE)|\/?RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|\/?TASK(?:_STOP|_UPDATE)?)\]/);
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
function _buildNoteCard(action, data) {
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
    card.title = 'Open note';
    card.addEventListener('click', async () => {
      if (card.dataset.noteId) return;
      let list = [];
      try { const r = await window.stripAPI.getNotes(); list = Array.isArray(r) ? r : (r && r.notes) || []; } catch {}
      const note = list.find((n) => n && String(n.id) === id);
      if (note) import('./notes-panel.js').then((m) => m.openNoteViewer(note, { fromChat: true })).catch(() => {});
    });
    if (!s.title && window.stripAPI?.getNotes) fillNoteTitle(card, id, () => window.stripAPI.getNotes()).catch(() => {});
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
      const r = await window.stripAPI.updateNote(note.id, note.title || 'Note', note.prev_body || '');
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
      const r = await window.stripAPI.createNote(note.title || 'Note', note.body || '');
      if (!r || r.ok === false) throw new Error((r && r.error) || 'not saved');
      card.replaceWith(actionCard({ kind: 'note', badge: 'done', icon: NOTE_ICON_SVG, title: note.title || 'Note', sub: ['Note restored'] }));
    } catch { btn.disabled = false; btn.textContent = 'Undo'; }
  });
}

const _pendingNoteActions = [];

function _noteActionTag(action) {
  return action === 'note_updated' ? 'UPDATE' : action === 'note_deleted' ? 'DELETE' : 'CREATE';
}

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

async function _saveSuggestedRule(name, instructions, appScope) {
  const settings = await window.stripAPI.getSettings().catch(() => ({}));
  const existing = Array.isArray(settings && settings.writingRules) ? settings.writingRules : [];
  const rule = { id: _ruleUid(), name, instructions, appScope: appScope || null, addedAt: Date.now() };
  await window.stripAPI.saveSettings({ writingRules: [rule, ...existing] });
  return rule;
}

function _ruleScopeLabel(appScope) {
  if (!appScope) return '';
  const label = String(appScope).charAt(0).toUpperCase() + String(appScope).slice(1);
  return ` · only on ${_escHtml(label)}`;
}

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

function _ruleScopeName(appScope) {
  if (!appScope) return '';
  return `only on ${String(appScope).charAt(0).toUpperCase()}${String(appScope).slice(1)}`;
}

function _buildRuleCard(action, data) {
  const name = (data && data.name) || 'Rule';

  if (action === 'SUGGEST') {
    const instructions = (data && data.instructions) || '';
    const appScope = (data && data.appScope) || null;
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
  card.addEventListener('click', () => {
    try { window.stripAPI.openRulesTab(); } catch {}
  });
}

try {
  window.stripAPI.onRuleAction(({ action, rule }) => {
    if (action === 'rule_suggested') return;
    _syncRuleActionToLocalSettings(action, rule);
  });
} catch {}

function _appendRuleCards(fullText, container) {
  for (const { action, data } of _extractRuleBlocks(fullText).rules) {
    container.appendChild(_buildRuleCard(action, data));
  }
}

const REMINDER_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.2V7L8.7 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function _buildReminderCard(data, { live = false } = {}) {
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
      await window.stripAPI.dismissReminder(reminder.id);
      const title = reminder.title || card.querySelector('.qmac-ctitle')?.textContent || 'Reminder';
      const gone = actionCard({ kind: 'gone', icon: REMINDER_ICON_SVG, title, sub: [inRun ? 'Reminder removed' : 'Dismissed'] });
      if (inRun) gone.classList.add('qmrun-row');
      card.replaceWith(gone);
    } catch { btn.disabled = false; btn.textContent = inRun ? 'Undo' : 'Dismiss'; }
  });
}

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
  if (hasDraft(text) || emailWithoutBlock(text)) return null;
  if (/^subject\s*:/im.test(text)) return { type: 'email', label: 'Email' };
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
  if (!date) return el;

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
    let top = r.bottom + 6;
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

export const stripPictureApi = {
  fetchPicture: (id) => window.stripAPI.fetchPicture(id),
  downloadFile: (name, base64) => window.stripAPI.downloadFile(name, base64),
  copyPicture: (base64) => window.stripAPI.copyPicture(base64),
  onSettled: () => { try { adjustHeight(); } catch {} },
};

export function placeStripPictures(bubble, pictures) {
  if (!bubble || !Array.isArray(pictures) || !pictures.length) return null;
  const text = bubble.querySelector('.conv-md, .conv-artifact-body');
  return placePictures(bubble, pictures, stripPictureApi, { after: text && text.parentElement === bubble ? text : null });
}

export function _appendCompletedExchange(userText, aiText, intent, aiTs, turnIdx, userImage, animate = false, userMsg = null, aiImages = null, aiSources = null, aiPictures = null) {
  const wrap = document.createElement('div');
  wrap.className = animate ? 'conv-exchange conv-exchange--enter' : 'conv-exchange';
  const uBubble = document.createElement('div');
  uBubble.className = 'conv-msg-user';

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

  const _histRaw = normalizeControlMarkers(String(aiText || ''));
  let _cleanAiText = stripControlBlocks(_histRaw);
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
  _cleanAiText = _cleanAiText.replace(/\[\/?FILE\]/g, '').trim();

  _cleanAiText = _stripImageBlocks(_cleanAiText);

  if (NOTE_BLOCK_RE.test(_histRaw)) {
    _appendNoteCards(_histRaw, aBubble);
    _reconcileNoteActions();
    _cleanAiText = _stripNoteBlocks(_cleanAiText);
  }

  if (RULE_BLOCK_RE.test(_histRaw)) {
    _appendRuleCards(_histRaw, aBubble);
    _cleanAiText = _stripRuleBlocks(_cleanAiText);
  }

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
    aBubble.appendChild(txt);
    aBubble.appendChild(_makeResponseActions(() => _cleanAiText, () => userText, aiTs ? new Date(aiTs) : undefined));
  }

  if (Array.isArray(aiImages) && aiImages.length) {
    aBubble.insertBefore(buildImageGrid(aiImages), aBubble.firstChild);
  }

  try { renderCitations(aBubble, Array.isArray(aiSources) ? aiSources : []); } catch { }
  placeStripPictures(aBubble, aiPictures);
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
      _appendCompletedExchange(conversation[i].content, conversation[i + 1].content, null, conversation[i + 1].ts, i / 2, conversation[i].image, false, conversation[i], conversation[i + 1].images, conversation[i + 1].sources, conversation[i + 1].pictures);
      i++;
    }
  }
  try { window._qm_reattachAssistantRun && window._qm_reattachAssistantRun(); } catch { }
  _scrollToLast();
  adjustHeight();
  try { requestAnimationFrame(() => { try { _updateScrollBtn(); } catch {} }); } catch {}
}

export function beginStreamingBubble(userText, messageChips) {
  _hideThinking();
  setFirstChunkReceived(false);
  window._qm_lastFileReady = null;
  window._qm_filesReady = null;
  window._qm_lastSources = null;
  window._qm_lastPictures = null;
  window._qm_premiumExhausted = null;
  _run = null; _runMarks = {}; _fileMetaKey = '';
  try { window._qm_pauseTitleObserver && window._qm_pauseTitleObserver(); } catch {}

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
  thinkRow.innerHTML = `${glyphHTML('thinking')}<span class="conv-think-label qms-sh">${_initLabel}</span>`;
  if (getResolvedModel()) setGlyph(thinkRow.querySelector('.qms-glyph'), { phase: 'model', model: getResolvedModel() });
  wrap.appendChild(thinkRow);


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

  if (CFG.aiVoiceMode) ttsStreamReset();

  _pinToTop(wrap);
}

export function resumeStreamingBubble(bubbleEl, priorText, { sources = null } = {}) {
  if (!bubbleEl || !bubbleEl.isConnected || _serverStreaming) return false;
  const prior = String(priorText || '');
  _hideThinking();
  window._qm_lastFileReady = null;
  window._qm_filesReady = null;
  window._qm_lastSources = Array.isArray(sources) && sources.length ? sources : null;
  window._qm_premiumExhausted = null;
  try { window._qm_pauseTitleObserver && window._qm_pauseTitleObserver(); } catch {}

  bubbleEl._qmResumed = true;
  bubbleEl._qmPrior = prior;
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

let _wordTimer = null;
const WORD_PACE_MS = 16;

function _renderStreamingMd(node) {
  const text = node._revealed || '';
  let cut = text.lastIndexOf('\n\n');
  let stable = cut >= 0 ? text.slice(0, cut + 2) : '';
  if (stable && (stable.split('```').length % 2) === 0) {
    stable = stable.slice(0, stable.lastIndexOf('```'));
  }
  const _openDraft = stable.lastIndexOf('[DRAFT]');
  if (_openDraft !== -1 && stable.indexOf('[/DRAFT]', _openDraft) === -1) {
    stable = stable.slice(0, _openDraft);
  }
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
    let n = q.length > 30 ? 3 : 1;
    while (n-- > 0 && q.length) node._revealed += q.shift();
    _renderStreamingMd(node);
    try { _scrollThread(); } catch {}
  }, WORD_PACE_MS);
}

let _run = null;
let _lastRun = null;
let _runMarks = {};
let _fileMetaKey = '';
const _WRITE_KIND = { w1: 'rem', w2: 'note', w3: 'file', w4: 'mail' };

function _runResized() { try { adjustHeight(); } catch {} _updateRunDock(); }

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
  if (step.state !== 'run') run.head(DEFAULT_TAIL);
}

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
  if (/ACTION\\?_JSON/.test(text) && _runMarks.act !== (/send_email/.test(text) ? 'mail' : 'any')) {
    _runMarks.act = /send_email/.test(text) ? 'mail' : 'any';
    const run = _ensureRun();
    if (run && !run.hasReal('w4')) run.action('w4', { state: 'run', kind: 'mail', title: _runMarks.act === 'mail' ? 'Writing the email' : 'Preparing it for you' });
  }
}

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

export function attachConfirmRow(action, execute) {
  let run = _run && _run.el.isConnected ? _run : (_lastRun && _lastRun.el.isConnected ? _lastRun : null);
  if (!run) {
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

export function mountAssistantRun(el) {
  const bubbles = convThread.querySelectorAll('.conv-msg-ai');
  const last = bubbles[bubbles.length - 1];
  const host = last && last.parentNode;
  if (!host || !el) return false;
  const u = host.querySelector('.conv-user-text');
  el.dataset.forUser = _sameUser(u ? u.textContent : '');
  host.appendChild(el);
  _runResized();
  _scrollRowIntoView(el);
  return true;
}

const _sameUser = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 400);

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

export function placeLateFile(file) {
  const run = _lastRun && _lastRun.el.isConnected ? _lastRun : null;
  const cards = run ? [...run.el.querySelectorAll('[data-file-card]')] : [];
  const existing = cardFor(cards, file);
  if (existing) { upgradeFileCard(existing, file); return true; }
  if (run) { run.attach(slotFor(cards.length), buildFileCard(file)); _runResized(); return true; }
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
      if (_streamingThinkRowEl._skelRow) _streamingThinkRowEl._skelRow.style.display = 'none';
    }
    _streamTextNode = document.createElement('div');
    _streamTextNode.className = 'conv-md streaming';
    _streamCursor = null;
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
    _startFollowLoop();
  }

  if (_streamTextNode && text !== _prevText) {
    if (!_streamHasMarker) {
      const from = Math.max(0, _streamMarkerScanFrom - 16);
      if (_MARKER_OPEN_RE.test(text.slice(from))) _streamHasMarker = true;
      _streamMarkerScanFrom = text.length;
    }
    const displayText = _streamHasMarker ? _hideStreamingMarkers(text) : text;

    if (CFG.aiVoiceMode) ttsStreamFeed(displayText);

    if (_streamHasMarker) _announceFromMarkers(text);

    if (_streamHasMarker && /\[RULE_/.test(text) && !_streamingBubbleEl.querySelector('.qmac-proc-rule')) {
      const c = busyCard({ kind: 'rule', icon: RULE_ICON_SVG, title: 'Updating rules' });
      c.classList.add('qmac-processing', 'qmac-proc-rule');
      _streamingBubbleEl.insertBefore(c, _streamTextNode);
    }

    const fed = _streamTextNode._fed || 0;
    if (displayText.length > fed) {
      const delta = displayText.slice(fed);
      if (!_streamTextNode._wq) _streamTextNode._wq = [];
      _streamTextNode._wq.push(...delta.split(/(\s+)/).filter(Boolean));
      _streamTextNode._fed = displayText.length;
      _streamWords();
    } else if (displayText.length < fed) {
      _streamTextNode._revealed = displayText;
      _streamTextNode._stableSrc = null;
      _streamTextNode._wq = [];
      _streamTextNode._fed = displayText.length;
      _renderStreamingMd(_streamTextNode);
    }
    _prevText = text;
  }
}

let _pendingFinalizeIntent = null;
let _finalizeOnComplete = null;
export function finalizeStreamingBubble(intent, onComplete) {
  _pendingFinalizeIntent = intent;
  _finalizeOnComplete = onComplete || null;
  _serverStreaming = false;
  try { _updateScrollBtn(); } catch {}
  if (_streamingThinkRowEl) {
    clearTimeout(_streamingThinkRowEl._timer);
    _streamingThinkRowEl.style.display = 'none';
    setStreamingThinkRowEl(null);
  }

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
  const _wasAtBottom = !_userScrolledUp;
  if (_streamingBubbleEl) {
    _streamingBubbleEl.classList.remove('streaming');
    _streamingBubbleEl.querySelectorAll('.qm-reminder-processing, .qmac-processing').forEach(el => el.remove());
    const _raw = normalizeControlMarkers(String(streamText || ''));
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
      for (const el of _keptCards) _streamingBubbleEl.appendChild(el);
      const _place = (id, card) => { if (_run && _run.el.isConnected) _run.attach(id, card); else _streamingBubbleEl.appendChild(card); };
      if (_reminderData) {
        _place('w1', _buildReminderCard(_reminderData, { live: true }));
        _reconcileReminderActions();
      }
      if (_noteBlocksText) {
        const _nf = document.createElement('div');
        _appendNoteCards(_noteBlocksText, _nf);
        [..._nf.children].forEach((c, i) => _place(i ? `w2.${i}` : 'w2', c));
        _reconcileNoteActions();
      }
      if (_ruleBlocksText) _appendRuleCards(_ruleBlocksText, _streamingBubbleEl);
      if (_cardsSrc.indexOf('[TASK]') !== -1) {
        for (const c of _taskCardsFrom(_cardsSrc)) _streamingBubbleEl.appendChild(c);
      }
      _reconcileTaskActions();
      const _ready = filesReady(window._qm_filesReady, window._qm_lastFileReady);
      if (_ready.length) {
        _ready.forEach((f, i) => _place(slotFor(i), buildFileCard(f)));
        window._qm_lastFileReady = null;
        window._qm_filesReady = null;
      } else if (_fileSpec) {
        _place('w3', buildFileCard({ spec: _fileSpec, filename: _fileSpec.filename }));
      }
      _streamingBubbleEl.appendChild(mdDiv);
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
      const _src = window._qm_lastSources;
      try { renderCitations(mdDiv, Array.isArray(_src) ? _src : []); } catch { }
      if (Array.isArray(_src) && _src.length) window._qm_lastSources = null;
    }
    if (Array.isArray(window._qm_lastPictures) && window._qm_lastPictures.length) {
      placeStripPictures(_streamingBubbleEl, window._qm_lastPictures);
      window._qm_lastPictures = null;
    }
    if (CFG.aiVoiceMode && snapshotText && snapshotText.trim() && !artifact) {
      try { ttsStreamFlush(snapshotText); } catch {}
    }
    setStreamingBubbleEl(null);
  }
  if (_run && _run.el.isConnected) _run.finish();
  const _wasFollowing = _following;
  _following = false;
  _trimSpacer();
  if (_wasFollowing && !_userScrolledUp) {
    _scrollTo(_contentMaxScrollTop());
  }
  try { _updateScrollBtn(); } catch {}
  if (_finalizeOnComplete) { const cb = _finalizeOnComplete; _finalizeOnComplete = null; try { cb(); } catch {} }
  try { window._qm_resumeTitleObserver && window._qm_resumeTitleObserver(); } catch {}
}

export function clearConvThread(animated = false) {
  const _doClear = () => {
    convThread.classList.remove('conv-swipe-up');
    convThread.innerHTML = '';
    setStreamingBubbleEl(null);
    setStreamingThinkRowEl(null);
    if (_scrollBtn) _scrollBtn.classList.remove('show', 'generating');
    try { window._qm_resumeTitleObserver && window._qm_resumeTitleObserver(); } catch {}
    if (animated) _chipsByTurn.clear();
  };
  if (animated && convThread.innerHTML) {
    convThread.classList.add('conv-swipe-up');
    setTimeout(_doClear, 180);
  } else {
    _doClear();
  }
}

const _chipsByTurn = new Map();

const MAX_VISIBLE_CHIPS = 4;

function _makeChipRow(chips) {
  if (!chips || chips.length === 0) return null;

  const images = chips.filter(c => c.imageData);
  const rest   = chips.filter(c => !c.imageData);
  const visible = rest.slice(0, MAX_VISIBLE_CHIPS);
  const hidden  = rest.slice(MAX_VISIBLE_CHIPS);

  const wrap = document.createElement('div');
  wrap.className = 'conv-msg-attachments';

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

let _pinnedTop      = -1;
let _userScrolledUp = false;
let _following      = false;
let _progScroll     = false;
let _followTimer    = null;
let _lastScrollTop  = 0;

let _userInteracting = false;
let _interactTimer = null;

const _scrollBtn = document.getElementById('convScrollBtn');
let _scrollbarHideTimer = null;
let _smoothTimer = null;

let _serverStreaming = false;
function _isGenerating() { return _serverStreaming; }

export function isStreaming() { return _serverStreaming; }
export function isStreamSettling() {
  return _serverStreaming || !!_streamTextNode || !!_wordTimer;
}
export function abortStreaming() {
  _serverStreaming = false;
  _pinnedTop = -1;
  _following = false;
  if (_wordTimer) { clearInterval(_wordTimer); _wordTimer = null; }
  _streamTextNode = null;
  _streamCursor = null;
  if (_streamingThinkRowEl) {
    clearTimeout(_streamingThinkRowEl._timer);
    try { _streamingThinkRowEl._skelRow?.remove(); } catch {}
    try { _streamingThinkRowEl.remove(); } catch {}
    setStreamingThinkRowEl(null);
  }
  if (_run && _run.el.isConnected && !_run.finished) _run.finish();
  try { _updateScrollBtn(); } catch {}
  try { window._qm_resumeTitleObserver && window._qm_resumeTitleObserver(); } catch {}
}

function _updateScrollBtn() {
  if (!_scrollBtn) return;
  if (!_isGenerating() && _atBottom()) {
    _scrollBtn.classList.remove('show', 'generating');
    return;
  }
  let below = false;
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (last) {
    const threadBottom = convThread.getBoundingClientRect().bottom;
    below = last.getBoundingClientRect().bottom > threadBottom + 8;
  }
  const show = below || (_isGenerating() && _userScrolledUp);
  _scrollBtn.classList.toggle('show', show);
  _scrollBtn.classList.toggle('generating', _isGenerating());
}

let _scrollBtnTs = 0;
function _updateScrollBtnThrottled() {
  const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (now - _scrollBtnTs < 120) return;
  _scrollBtnTs = now;
  _updateScrollBtn();
}

function _flashScrollbar() {
  convThread.classList.add('scrolling');
  clearTimeout(_scrollbarHideTimer);
  _scrollbarHideTimer = setTimeout(() => convThread.classList.remove('scrolling'), 1000);
}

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
    const target = _contentMaxScrollTop();
    _scrollTo(start + (target - start) * easeOutCubic(t));
    _flashScrollbar();
    if (t < 1) {
      _jumpRaf = requestAnimationFrame(step);
    } else {
      _jumpRaf = null;
      _scrollTo(_contentMaxScrollTop());
      _updateScrollBtn();
    }
  };
  _jumpRaf = requestAnimationFrame(step);
}

function _jumpToBottom() {
  _userScrolledUp = false;
  if (_isGenerating() && _pinnedTop >= 0) { _following = true; _startFollowLoop(); _updateScrollBtn(); return; }
  _smoothScrollToBottom();
}
if (_scrollBtn) _scrollBtn.addEventListener('click', _jumpToBottom);

export function refreshScrollAffordance() {
  _userScrolledUp = !_atBottom();
  _updateScrollBtn();
  [80, 220, 420].forEach((ms) => setTimeout(() => {
    try { _userScrolledUp = !_atBottom(); _updateScrollBtn(); } catch {}
  }, ms));
}

function _atBottom() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (last) {
    return last.getBoundingClientRect().bottom <= convThread.getBoundingClientRect().bottom + 8;
  }
  const maxST = convThread.scrollHeight - convThread.clientHeight;
  return convThread.scrollTop >= maxST - 30;
}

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
  _userInteracting = true;
  _flashScrollbar();
  clearTimeout(_interactTimer);
  _interactTimer = setTimeout(() => {
    _userInteracting = false;
    _userScrolledUp = !_atBottom();
    _following = _wantsToFollow();
    _updateScrollBtn();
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

function _wantsToFollow() {
  return _pinnedTop >= 0 && convThread.scrollTop > _pinnedTop + 4 && _atBottom();
}

convThread.addEventListener('scroll', () => {
  _updateRunDock();
  const st = convThread.scrollTop;
  _lastScrollTop = st;
  if (_isProgScroll()) return;
  if (document.body.classList.contains('qm-morphing')) return;
  _flashScrollbar();
  if (_pinnedTop >= 0) {
    _userScrolledUp = st < (convThread.scrollHeight - convThread.clientHeight) - 30;
    _following = !_userScrolledUp && st > _pinnedTop + 4;
  }
  _updateScrollBtnThrottled();
}, { passive: true });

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

function _pinToTop(exchange) {
  _userScrolledUp = false;
  _following = false;
  _pinnedTop = -1;

  const spacer = _upsertSpacer();
  spacer.style.height = convThread.clientHeight + 'px';
  void convThread.scrollHeight;

  const threadRect = convThread.getBoundingClientRect();
  const exRect     = exchange.getBoundingClientRect();
  const exTop  = convThread.scrollTop + (exRect.top - threadRect.top);
  _pinnedTop   = Math.max(0, exTop - 14);
  const _u = exchange.querySelector('.conv-msg-user');
  if (_u) {
    const uBottom = convThread.scrollTop + (_u.getBoundingClientRect().bottom - threadRect.top);
    _pinnedTop = Math.max(_pinnedTop, Math.round(uBottom + 72 - convThread.clientHeight));
  }

  const pbPx = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const exBottom = convThread.scrollTop + (exRect.bottom - threadRect.top);
  const contentEnd = exBottom + pbPx;
  const clientH = convThread.clientHeight;
  const needed = Math.max(0, _pinnedTop + clientH - contentEnd);
  spacer.style.height = needed + 'px';
  void convThread.scrollHeight;

  _scrollTo(_pinnedTop);
}

function _followStreaming() {
  _followTimer = null;
  if (_userScrolledUp || _userInteracting || _pinnedTop < 0) return;

  const spacer    = _upsertSpacer();
  const clientH   = convThread.clientHeight;
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last      = exchanges[exchanges.length - 1];
  if (!last) return;

  const threadRect = convThread.getBoundingClientRect();
  const exRect     = last.getBoundingClientRect();
  const exBottom   = convThread.scrollTop + (exRect.bottom - threadRect.top);
  const pbPx       = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const contentEnd = exBottom + pbPx;

  const target = Math.max(_pinnedTop, exBottom + 14 - clientH);

  spacer.style.height = Math.max(0, target + clientH - contentEnd) + 'px';
  void convThread.scrollHeight;
  _updateScrollBtn();
}

let _followRaf = null;
let _followTarget = -1;
let _followMeasureTs = 0;
function _measureFollowTarget() {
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
  _followMeasureTs = 0;
  const step = () => {
    _followRaf = null;
    if (_pinnedTop < 0) return;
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

function _trimSpacer() {
  _pinnedTop = -1;
  _stopFollowLoop();

  const spacer = _upsertSpacer();
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (!last) { spacer.style.height = '0px'; return; }

  const savedTop = convThread.scrollTop;

  spacer.style.height = '0px';
  void convThread.scrollHeight;

  const clientH    = convThread.clientHeight;
  const threadRect = convThread.getBoundingClientRect();
  const exRect     = last.getBoundingClientRect();
  const exTop      = convThread.scrollTop + (exRect.top    - threadRect.top);
  const exBottom   = convThread.scrollTop + (exRect.bottom - threadRect.top);

  const pbPx       = parseFloat(getComputedStyle(convThread).paddingBottom) || 14;
  const contentEnd = exBottom + pbPx;

  const desired = Math.max(exTop - 14, exBottom + 14 - clientH, 0);
  spacer.style.height = Math.max(0, desired + clientH - contentEnd) + 'px';
  void convThread.scrollHeight;

  if (convThread.scrollTop < savedTop) _scrollTo(savedTop);
  _updateScrollBtn();
}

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
for (const ev of ['wheel', 'touchstart', 'mousedown', 'keydown']) {
  convThread.addEventListener(ev, () => { _userScrollAt = performance.now(); }, { passive: true, capture: true });
}

export function _scrollToLast() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (!last) return;
  _trimSpacer();
  const threadRect = convThread.getBoundingClientRect();
  const exRect     = last.getBoundingClientRect();
  const exTop      = convThread.scrollTop + (exRect.top - threadRect.top);
  _scrollTo(Math.max(0, exTop - 14));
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

export function repinCurrentExchange() {
  const exchanges = convThread.querySelectorAll('.conv-exchange');
  const last = exchanges[exchanges.length - 1];
  if (last) _pinToTop(last);
}

window._qm_renderConvThread = renderConvThread;
