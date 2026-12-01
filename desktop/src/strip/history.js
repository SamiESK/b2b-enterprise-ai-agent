/* ══ STRIP HISTORY ══ */
import { conversation, setConversation, originalScreenContext, setOriginalScreenContext, activeConversationId, setActiveConversationId, S } from './state.js';
import { adjustHeight, _closeAllPanels, _syncMinimizeBtn, clearFadeTimer, _stripMode, STRIP_MODE } from './fade.js';
import { cmdInput, convThread } from './elements.js';
import { updateActiveConvoBar } from './conversation-viewer.js';
import { openNoteViewer } from './notes-panel.js';
import { openImageLightbox, buildImageGrid } from '../shared/image-lightbox.js';
import { stripControlBlocks } from '../shared/control-blocks.js';
import { buildFileCard } from './conv-renderer.js';
import { MEETING_CONTEXT_CLASS } from './thread-content.js';
import { featureOff } from '../shared/company-features.js';

const historyPanel       = document.getElementById('historyPanel');
const historyViewerPanel = document.getElementById('historyViewerPanel');
const historyBtn         = document.getElementById('historyBtn');

let _historyCache           = [];
let _meetingsCache          = [];
let _notesCache             = [];
let _historyViewingId       = null;
let _historyViewingMessages = null;
let _viewingMeetingData     = null;
let _allHistoryEntries      = [];
let _historyListLoaded      = false;
let _viewerOpenedDirectly   = false; // true when opened via View Notes, not history list

function _escHtml(str) {
  return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

export function openHistoryPanel() {
  _closeAllPanels();
  historyPanel.classList.add('open');
  historyBtn.classList.add('active');
  clearFadeTimer();
  _syncMinimizeBtn();
  if (!_historyListLoaded) {
    loadHistoryList();
  } else {
    // Render the cache instantly, then refresh silently — notes/chats/meetings
    // created since the last load (e.g. via the strip notes editor) appear
    // without a skeleton flash.
    renderHistoryList(document.getElementById('historyList'));
    loadHistoryList({ silent: true });
  }
  setTimeout(() => adjustHeight(), 50);
}

export function closeHistoryPanel() {
  historyPanel.classList.remove('open');
  historyViewerPanel.classList.remove('open');
  historyBtn.classList.remove('active');
  _historyListLoaded = false;
  _syncMinimizeBtn();
  setTimeout(() => adjustHeight(), 50);
}

let _loadingHistory = false;

function _historySkeleton() {
  const widths = [72, 55, 68, 60, 74];
  return widths.map(w => `
    <div style="padding:10px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px;pointer-events:none;">
      <div style="flex:1;min-width:0;">
        <div class="hist-skel" style="height:12px;width:${w}%;border-radius:4px;margin-bottom:6px;"></div>
        <div class="hist-skel" style="height:9px;width:${Math.round(w * 0.55)}%;border-radius:3px;"></div>
      </div>
      <div class="hist-skel" style="height:9px;width:38px;border-radius:3px;flex-shrink:0;"></div>
    </div>`).join('');
}

export async function loadHistoryList({ silent = false } = {}) {
  const list = document.getElementById('historyList');
  if (!list || _loadingHistory) return;
  _loadingHistory = true;

  // Show skeleton while loading (skip in silent refresh — cache is on screen)
  if (!silent) list.innerHTML = _historySkeleton();

  try {
    _historyCache = await window.stripAPI.getChatHistory() || [];
  } catch {
    _historyCache = [];
  }

  try {
    const data = await window.stripAPI.meetingGetList();
    _meetingsCache = (data?.meetings || []).sort((a, b) =>
      new Date(b.started_at) - new Date(a.started_at)
    );
  } catch {
    _meetingsCache = [];
  }

  try {
    _notesCache = (await window.stripAPI.getNotes() || []).sort((a, b) =>
      new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at)
    );
  } catch {
    _notesCache = [];
  }

  let dictationEntries = [];
  try {
    const stats = JSON.parse(localStorage.getItem('qm_stats') || '{}');
    dictationEntries = (stats.history || [])
      .filter(h => h.intent === 'dictation')
      .map(h => ({
        id: 'local_' + h.timestamp,
        timestamp: h.timestamp,
        title: h.command || '',
        intent: 'dictation',
        isLocal: true,
      }));
  } catch {}

  _allHistoryEntries = [
    ..._historyCache.map(h => ({ ...h, isLocal: false })),
    ...dictationEntries,
  ].sort((a, b) => new Date(b.lastInteractedAt || b.timestamp) - new Date(a.lastInteractedAt || a.timestamp));

  _historyListLoaded = true;
  _loadingHistory    = false;

  renderHistoryList(list);
  adjustHeight();
}

// Section-appropriate icons for the empty-state cards below.
const _EMPTY_ICONS = {
  chat:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  note:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  meeting: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
};

/** Per-section empty state — compact variant of .qm-empty (icon + title only,
 *  no subtitle, so three stacked sections don't dominate the list). */
function _emptyRow(iconKey, title) {
  return `<div class="hist-empty hist-empty--compact">
    <div class="hist-empty__icon">${_EMPTY_ICONS[iconKey] || ''}</div>
    <div class="hist-empty__title">${title}</div>
  </div>`;
}

export function renderHistoryList(list, { showAllChats = false, showAllMeetings = false } = {}) {
  if (!list) return;

  const chats = _allHistoryEntries.filter(h => !h.isLocal);
  const chatSlice = showAllChats ? chats : chats.slice(0, 5);
  const meetingSlice = showAllMeetings ? _meetingsCache : _meetingsCache.slice(0, 5);

  if (!chats.length && !_meetingsCache.length && !_notesCache.length) {
    list.innerHTML = `<div class="hist-empty">
      <div class="hist-empty__icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div>
      <div class="hist-empty__title">Nothing here yet</div>
      <p class="hist-empty__sub">${featureOff('meetings') ? 'Start a conversation or jot a note — it all shows up here.' : 'Start a conversation, jot a note, or record a meeting — it all shows up here.'}</p>
    </div>`;
    return;
  }

  let html = '';

  // ── CHATS section ──────────────────────────────────────────
  html += `<div class="hist-section-hdr">
    <span class="hist-section-label">CHATS</span>
    ${chats.length > 5 ? `<button class="hist-see-all" data-section="chats">See All</button>` : ''}
  </div>`;

  if (!chats.length) {
    html += _emptyRow('chat', 'No conversations yet');
  } else {
    html += chatSlice.map(h => {
      const date      = new Date(h.lastInteractedAt || h.timestamp);
      const dateStr   = date.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
      const timeStr   = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: true });
      const rawTitle  = (h.title || h.command || 'Untitled').replace(/^\[File:[^\]]+\]\s*/, '');
      const title     = rawTitle.replace(/\*+/g,'').replace(/^#+\s*/,'').replace(/[_`]/g,'').replace(/^["']|["']$/g,'').trim().replace(/</g,'&lt;');
      return `<div class="hist-card" data-id="${h.id}" data-type="chat">
        <div class="hist-card-info">
          <span class="hist-card-title">${title}</span>
          <span class="hist-card-meta">${dateStr} · ${timeStr}</span>
        </div>
      </div>`;
    }).join('');
  }

  // ── NOTES section ───────────────────────────────────────────
  html += `<div class="hist-section-hdr" style="margin-top:10px;">
    <span class="hist-section-label">NOTES</span>
    ${_notesCache.length > 5 ? `<button class="hist-see-all" data-section="notes">See All</button>` : ''}
  </div>`;

  if (!_notesCache.length) {
    html += _emptyRow('note', 'No notes yet');
  } else {
    html += _notesCache.slice(0, 5).map(n => {
      const date    = new Date(n.updated_at || n.created_at);
      const dateStr = date.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
      const timeStr = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: true });
      const title   = _escHtml((n.title || 'Untitled note').slice(0, 80));
      return `<div class="hist-card hist-meeting-card" data-id="${n.id}" data-type="note">
        <div class="hist-meeting-icon">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.7)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </div>
        <div class="hist-meeting-info">
          <span class="hist-card-title">${title}</span>
        </div>
        <span class="hist-card-meta">${dateStr} · ${timeStr}</span>
      </div>`;
    }).join('');
  }

  // ── MEETINGS section ────────────────────────────────────────
  // (none in a company's app, which has no meetings: src/shared/company-features.js)
  if (featureOff('meetings')) {
    // nothing
  } else {
  html += `<div class="hist-section-hdr" style="margin-top:10px;">
    <span class="hist-section-label">MEETINGS</span>
    ${_meetingsCache.length > 5 ? `<button class="hist-see-all" data-section="meetings">See All</button>` : ''}
  </div>`;

  if (!_meetingsCache.length) {
    html += _emptyRow('meeting', 'No meetings captured');
  } else {
    html += meetingSlice.map(m => {
      const date    = new Date(m.started_at);
      const dateStr = date.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
      const timeStr = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: true });
      const durMin  = Math.round((m.duration_seconds || 0) / 60);
      // Build a meaningful title from the summary, like the overlay does
      const _sumText = typeof m.summary === 'string' ? m.summary.trim() : '';
      let appCtx = m.app_context || 'Meeting';
      if (_sumText) {
        const first = _sumText.split(/[.!?]/)[0].trim();
        const words = first.split(/\s+/).slice(0, 8).join(' ');
        appCtx = words.length > 55 ? words.slice(0, 52) + '\u2026' : words;
      }
      const sub     = durMin > 0 ? `${durMin} min` : ((m.action_items||[]).length ? `${m.action_items.length} action items` : '');
      return `<div class="hist-card hist-meeting-card" data-id="${m.id}" data-type="meeting">
        <div class="hist-meeting-icon">
          <img src="assets/icons/li_notepad-text.svg" alt="" style="width:16px;height:16px;filter:brightness(0) invert(1);opacity:0.7;">
        </div>
        <div class="hist-meeting-info">
          <span class="hist-card-title">${_escHtml(appCtx)}</span>
          ${sub ? `<span class="hist-card-subtitle">${sub}</span>` : ''}
        </div>
        <span class="hist-card-meta">${dateStr} · ${timeStr}</span>
      </div>`;
    }).join('');
  }
  }

  list.innerHTML = html;

  // Chat click
  list.querySelectorAll('.hist-card[data-type="chat"]').forEach(card => {
    card.addEventListener('click', () => openHistoryViewer(card.dataset.id));
  });

  // Meeting click
  list.querySelectorAll('.hist-card[data-type="meeting"]').forEach(card => {
    card.addEventListener('click', () => openMeetingViewer(card.dataset.id));
  });

  // Note click — open in the strip's note viewer
  list.querySelectorAll('.hist-card[data-type="note"]').forEach(card => {
    card.addEventListener('click', () => {
      const note = _notesCache.find(n => String(n.id) === String(card.dataset.id));
      if (note) openNoteViewer(note);
    });
  });

  // See All — open the overlay to the relevant view
  list.querySelectorAll('.hist-see-all').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const viewId = btn.dataset.section === 'meetings' ? 'meetingsView'
        : btn.dataset.section === 'notes' ? 'notesView' : 'historyView';
      try { window.stripAPI.openOverlayView(viewId); } catch {}
    });
  });
}

async function openHistoryViewer(id) {
  _historyViewingId   = id;
  _viewingMeetingData = null;

  const entry      = _historyCache.find(h => h.id === id);
  const cleanTitle = (entry?.title || 'Conversation').replace(/^\[File:[^\]]+\]\s*/, '');
  document.getElementById('historyViewerTitle').textContent = cleanTitle.slice(0, 40);
  document.getElementById('historyViewerBody').innerHTML    = `
    <div class="viewer-skeleton">
      <div class="viewer-skel-bubble ai">
        <div class="viewer-skel-line" style="width:88%"></div>
        <div class="viewer-skel-line" style="width:72%"></div>
        <div class="viewer-skel-line" style="width:55%"></div>
      </div>
      <div class="viewer-skel-bubble user">
        <div class="viewer-skel-line" style="width:62%"></div>
        <div class="viewer-skel-line" style="width:44%"></div>
      </div>
      <div class="viewer-skel-bubble ai">
        <div class="viewer-skel-line" style="width:92%"></div>
        <div class="viewer-skel-line" style="width:76%"></div>
        <div class="viewer-skel-line" style="width:38%"></div>
      </div>
    </div>`;
  document.getElementById('historyViewerContinue').textContent = 'Continue this conversation';

  historyPanel.classList.remove('open');
  historyViewerPanel.classList.add('open');
  clearFadeTimer();
  _syncMinimizeBtn();

  try {
    _historyViewingMessages = await window.stripAPI.getHistoryMessages({ id });

    if (!_historyViewingMessages?.length) {
      document.getElementById('historyViewerBody').innerHTML = '<div class="viewer-empty">No messages found.</div>';
      return;
    }

    const body = document.getElementById('historyViewerBody');
    body.innerHTML = '';
    for (const m of _historyViewingMessages) {
      const role  = m.role === 'user' ? 'user' : 'ai';
      const label = role === 'user' ? 'You' : 'QuickMind';
      let content = String(m.content || '');

      const wrap = document.createElement('div');
      wrap.className = `viewer-msg viewer-msg-${role}`;
      const labelEl = document.createElement('div');
      labelEl.className = 'viewer-msg-label';
      labelEl.textContent = label;
      wrap.appendChild(labelEl);

      if (role === 'ai') {
        // [FILE] is READ first (it becomes a card), then stripControlBlocks
        // removes every block type in one pass. This used to be a hand-written
        // list that had drifted: it knew about REMINDER, RULE_* and FILE, but
        // not [NOTE_*] and not ACTION_JSON — which is why reopening an older
        // conversation here printed raw calendar JSON at the user.
        const fMatch = content.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/);
        content = stripControlBlocks(content);
        if (fMatch) {
          try {
            const fSpec = JSON.parse(fMatch[1]);
            const fname = fSpec.filename || `file.${fSpec.type || 'txt'}`;
            // Shared action card — download regenerates from the spec on click.
            wrap.appendChild(buildFileCard({ spec: fSpec, filename: fname }));
          } catch {}
        }
      }

      // Persisted image attachment — show the thumbnail (click to expand) and drop
      // the "[File: name]" text prefix, matching the continued conversation view.
      if (role === 'user' && m.image) {
        const img = document.createElement('img');
        img.className = 'conv-msg-image';
        img.src = m.image;
        img.title = 'Click to expand';
        img.style.cursor = 'zoom-in';
        img.addEventListener('click', () => openImageLightbox(m.image));
        wrap.appendChild(img);
        content = content.replace(/^\[File:[^\]]+\]\s*/i, '');
      }

      // Persisted photo grid (AI image showcase) — same as the live/continued view.
      if (role === 'ai' && Array.isArray(m.images) && m.images.length) {
        try { wrap.appendChild(buildImageGrid(m.images)); } catch {}
      }

      const textEl = document.createElement('div');
      textEl.className = 'viewer-msg-text';
      textEl.innerHTML = content.replace(/</g, '&lt;').replace(/\n/g, '<br>');
      wrap.appendChild(textEl);
      body.appendChild(wrap);
    }

    adjustHeight();
    setTimeout(() => adjustHeight(), 80);
  } catch {
    document.getElementById('historyViewerBody').innerHTML = '<div class="viewer-empty">Failed to load.</div>';
    adjustHeight();
  }
}

function openMeetingViewer(id) {
  const meeting = _meetingsCache.find(m => m.id === id);
  if (!meeting) return;

  _viewingMeetingData     = meeting;
  _historyViewingId       = null;
  _historyViewingMessages = null;

  document.getElementById('historyViewerTitle').textContent = _escHtml(meeting.app_context || 'Meeting');
  document.getElementById('historyViewerBody').innerHTML    = _renderMeetingContent(meeting);
  document.getElementById('historyViewerContinue').textContent = 'Ask about this meeting';

  historyPanel.classList.remove('open');
  historyViewerPanel.classList.add('open');
  clearFadeTimer();
  _syncMinimizeBtn();
  adjustHeight();
  setTimeout(() => adjustHeight(), 80);
}

function _renderMeetingContent(m) {
  const { summary, key_decisions, action_items, topics_discussed, notable_quotes } = m;
  const date    = new Date(m.started_at);
  const isValid = !isNaN(date.getTime());
  const dateStr = isValid
    ? date.toLocaleDateString(undefined, { month: 'long', day: 'numeric' }) +
      ' at ' + date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : '';
  const durMin  = Math.round((m.duration_seconds || 0) / 60);
  const metaParts = [durMin > 0 ? `${durMin} min` : '', dateStr].filter(Boolean).join(' · ');

  let html = `<div class="viewer-meeting-title">${_escHtml(m.app_context || 'Meeting')}</div>`;
  if (metaParts) html += `<div class="viewer-meeting-meta">${_escHtml(metaParts)}</div>`;

  if (summary) {
    html += `<div class="viewer-meeting-section-title">Summary</div>
    <div class="viewer-meeting-block">${_escHtml(summary)}</div>`;
  }

  if (key_decisions?.length) {
    html += `<div class="viewer-meeting-section-title">Key Decisions</div>
    <ul class="viewer-meeting-list">${key_decisions.map(d => `<li>${_escHtml(d)}</li>`).join('')}</ul>`;
  }

  if (action_items?.length) {
    html += `<div class="viewer-meeting-section-title">Action Items</div>
    <ul class="viewer-meeting-list">${action_items.map(a => `<li>${_escHtml(a.task || a)}</li>`).join('')}</ul>`;
  }

  if (topics_discussed?.length) {
    html += `<div class="viewer-meeting-section-title">Topics</div>
    <div class="viewer-meeting-tags">${topics_discussed.map(t => `<span class="viewer-meeting-tag">${_escHtml(t)}</span>`).join('')}</div>`;
  }

  if (notable_quotes?.length) {
    html += `<div class="viewer-meeting-section-title">Notable Quotes</div>`;
    for (const q of notable_quotes) {
      html += `<div class="viewer-meeting-block">"${_escHtml(q.quote || q)}"`;
      if (q.speaker) html += `<br><span style="opacity:0.55;font-size:13px;">— ${_escHtml(q.speaker)}</span>`;
      html += `</div>`;
    }
  }

  return html || '<div class="viewer-empty">No summary available.</div>';
}

export function closeHistoryViewer() {
  historyViewerPanel.classList.remove('open');
  _historyViewingId       = null;
  _historyViewingMessages = null;
  _viewingMeetingData     = null;

  if (_viewerOpenedDirectly) {
    _viewerOpenedDirectly = false;
    clearFadeTimer();
    adjustHeight();
  } else {
    historyPanel.classList.add('open');
    historyBtn.classList.add('active');
    clearFadeTimer();
    adjustHeight();
  }
}

// Open meeting viewer directly (e.g. from "View Notes" header button)
export function openMeetingInViewer(meeting) {
  if (!meeting) return;
  _closeAllPanels();
  _viewerOpenedDirectly   = true;
  _viewingMeetingData     = meeting;
  _historyViewingId       = null;
  _historyViewingMessages = null;

  document.getElementById('historyViewerTitle').textContent = _escHtml(meeting.app_context || 'Meeting');
  document.getElementById('historyViewerBody').innerHTML    = _renderMeetingContent(meeting);
  document.getElementById('historyViewerContinue').textContent = 'Ask about this meeting';

  historyViewerPanel.classList.add('open');
  clearFadeTimer();
  _syncMinimizeBtn();
  adjustHeight();
  setTimeout(() => adjustHeight(), 80);
}

// Expose for settings-panel.js Escape handler
window._qm_closeHistoryViewer = closeHistoryViewer;

document.getElementById('historyBackBtn').addEventListener('click', closeHistoryPanel);
document.getElementById('historyViewerBack').addEventListener('click', closeHistoryViewer);

document.getElementById('historyViewerDelete').addEventListener('click', async () => {
  if (_viewingMeetingData) {
    // No delete API for meetings — just go back
    closeHistoryViewer();
    return;
  }
  if (!_historyViewingId) return;
  const id = _historyViewingId;
  _historyCache      = _historyCache.filter(h => h.id !== id);
  _allHistoryEntries = _allHistoryEntries.filter(h => h.id !== id);
  try { await window.stripAPI.deleteHistoryEntry({ id }); } catch {}
  closeHistoryViewer();
  renderHistoryList(document.getElementById('historyList'));
});

document.getElementById('historyViewerContinue').addEventListener('click', () => {
  // Meeting: set context and let user ask
  if (_viewingMeetingData) {
    const m = _viewingMeetingData;
    const parts = [
      m.summary,
      m.key_decisions?.length ? 'Key Decisions:\n' + m.key_decisions.map(d => '- ' + d).join('\n') : '',
      m.action_items?.length  ? 'Action Items:\n'  + m.action_items.map(a => '- ' + (a.task || a)).join('\n') : '',
    ].filter(Boolean);
    setConversation([]);
    window._qm_historyViewingMessages = null;
    setOriginalScreenContext(parts.join('\n\n'));
    _closeAllPanels();

    // Render meeting content directly into conv thread (same as history viewer).
    // Tagged, so the + (new chat) knows there is something to clear: without
    // an exchange or the notes view it stayed grey and did nothing here.
    convThread.innerHTML = '';
    const ctx = document.createElement('div');
    ctx.className = MEETING_CONTEXT_CLASS;
    ctx.style.cssText = 'padding: 12px 14px 8px;';
    ctx.innerHTML = _renderMeetingContent(m);
    convThread.appendChild(ctx);

    if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
    cmdInput.dataset.placeholder = 'Ask about this meeting…';
    cmdInput.focus();
    clearFadeTimer();
    return;
  }

  // Chat: continue conversation
  if (!_historyViewingMessages?.length) return;
  setConversation(_historyViewingMessages);
  const entry = _historyCache.find(h => h.id === _historyViewingId);
  setOriginalScreenContext((entry?.sourceText) || '');
  updateThreadIndicator();
  try { window.stripAPI.saveConversation(conversation, _historyViewingId); } catch {}
  if (_historyViewingId?.startsWith('qm_')) {
    setActiveConversationId(_historyViewingId);
    try { window.stripAPI.setConvActive(_historyViewingId); } catch {}
  } else {
    setActiveConversationId(null);
  }
  _closeAllPanels();
  if (typeof window._qm_renderConvThread === 'function') window._qm_renderConvThread();
  if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
  cmdInput.dataset.placeholder = 'Ask anything';
  cmdInput.focus();
  clearFadeTimer();
});

document.getElementById('historyClearAll').addEventListener('click', async () => {
  if (!_allHistoryEntries.length) return;
  _historyCache      = [];
  _allHistoryEntries = [];
  _historyListLoaded = false;
  try { await window.stripAPI.clearChatHistory(); } catch {}
  renderHistoryList(document.getElementById('historyList'));
});

historyBtn.addEventListener('click', () => {
  if (historyPanel.classList.contains('open') || historyViewerPanel.classList.contains('open')) {
    closeHistoryPanel();
  } else {
    openHistoryPanel();
  }
});

// Enable mouse wheel scrolling on panels
document.querySelectorAll('.settings-panel').forEach(panel => {
  panel.addEventListener('wheel', (e) => {
    if (panel.scrollHeight > panel.clientHeight) {
      e.stopPropagation();
      panel.scrollTop += e.deltaY;
    }
  }, { passive: true });
});
document.querySelectorAll('.settings-body').forEach(body => {
  body.addEventListener('wheel', (e) => {
    if (body.scrollHeight > body.clientHeight) {
      e.stopPropagation();
      body.scrollTop += e.deltaY;
    }
  }, { passive: true });
});

// Expose for inline calls
export function updateThreadIndicator() {}
window._qm_updateThreadIndicator = updateThreadIndicator;
