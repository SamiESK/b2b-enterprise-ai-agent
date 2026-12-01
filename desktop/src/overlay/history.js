/* ══ CHATS VIEW — History + Chat tabs ══ */
import { qmConfirm } from './dialog.js';
import morphdom from 'morphdom';
import { ICONS } from './icons.js';
import { $, esc, escA, cleanPreview, showOk, showErr, toastName } from './utils.js';
import { switchView } from './views.js';
import { updateHome, renderHomeFeed } from './home.js';
import { loadTasks } from './tasks.js';
import { taskForSession, TASK_ICON } from '../shared/tasks.js';
import { featureOff } from '../shared/company-features.js';

let _searchFilter = '';

/* ── Tab switching ── */
document.querySelectorAll('.chats-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    const isHistory = tab.dataset.chatsTab === 'history';
    const histPanel = $('chatsHistoryPanel');
    const chatPanel = $('chatsChatPanel');
    if (histPanel) histPanel.style.display = isHistory ? '' : 'none';
    if (chatPanel) chatPanel.style.display = isHistory ? 'none' : '';
  });
});

/* ── Search ── */
try {
  $('chatsSearchInput')?.addEventListener('input', e => {
    _searchFilter = (e.target.value || '').trim().toLowerCase();
    renderHistory();
  });
} catch {}

/* ── Clear history (hidden compat button) ── */
try {
  $('clearHistoryBtn')?.addEventListener('click', async () => {
    if (!await qmConfirm({
      title: 'Delete all chat history?',
      body: featureOff('meetings')
        ? 'Deletes every conversation, and everything QuickMind learned from them.'
        : 'Deletes every conversation, and everything QuickMind learned from them. Memories from meetings stay.',
      confirmText: 'Delete all',
      danger: true,
    })) return;
    try { await window.electronAPI.clearChatHistory(); showOk('Chat history deleted'); }
    catch { showErr('Couldn\u2019t delete your chat history'); }
    renderHistory();
    renderHomeFeed('');
  });
} catch {}

function timeStr(ts) {
  const d = new Date(ts);
  const now = new Date();
  const todayStr = now.toDateString();
  const yestStr = new Date(now - 86400000).toDateString();
  const dStr = d.toDateString();
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (dStr === todayStr) return time;
  if (dStr === yestStr) return 'Yesterday';
  // Within this week: day name
  const diff = (now - d) / 86400000;
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function dateBucket(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'TODAY';
  if (d.toDateString() === new Date(now - 86400000).toDateString()) return 'YESTERDAY';
  const diff = (now - d) / 86400000;
  if (diff < 7) return 'THIS WEEK';
  return 'MORE';
}

export async function renderHistory() {
  const list = $('historyList');
  if (!list) return;

  let sessions = [];
  try { sessions = await window.electronAPI.getChatHistory() || []; } catch {}
  // Chats that made a scheduled task (ADR 0023) say so, with its latest
  // update as the line under the title. Never held up long by the lookup.
  let tasks = null;
  try { tasks = await Promise.race([loadTasks().then(c => c.tasks), new Promise(r => setTimeout(() => r(null), 600))]); } catch {}
  // A task's chat moves up when an update lands in it, like a new message.
  const _taskOf = new Map();
  if (tasks) for (const s of sessions) { const t = taskForSession(s, tasks); if (t) _taskOf.set(s.id, t); }
  const _when = (s) => {
    const own = new Date(s.timestamp || 0).getTime() || 0;
    const t = _taskOf.get(s.id);
    const upd = t && t.last_status === 'ok' && t.last_run_at ? new Date(t.last_run_at).getTime() || 0 : 0;
    return Math.max(own, upd);
  };
  if (_taskOf.size) sessions = sessions.slice().sort((a, b) => _when(b) - _when(a));

  // Filter
  if (_searchFilter) {
    sessions = sessions.filter(s =>
      (s.title || '').toLowerCase().includes(_searchFilter) ||
      (s.lastResult || '').toLowerCase().includes(_searchFilter)
    );
  }

  if (!sessions.length) {
    list.innerHTML = '<div class="qm-empty"><svg class="qm-empty__icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><div class="qm-empty__title">No conversations yet</div><p class="qm-empty__sub">Start a conversation from the Assistant or ask anything below.</p></div>';
    return;
  }

  // Group by date bucket
  const groups = [];
  let curBucket = null;
  sessions.forEach(s => {
    const bucket = dateBucket(_when(s));
    if (bucket !== curBucket) {
      curBucket = bucket;
      groups.push({ label: bucket, items: [] });
    }
    groups.at(-1).items.push(s);
  });

  const html = groups.map(g => {
    const items = g.items.map(s => {
      const title = (cleanPreview((s.title || '').replace(/^\[File:[^\]]+\]\s*/, '')) || 'Untitled').slice(0, 90);
      const time = timeStr(_when(s));
      // Get last assistant message as description — strip action blocks + markdown
      // so raw [NOTE_CREATE]{…} JSON and "##"/"**" never show in the preview.
      const msgs = s.messages || [];
      const lastAI = [...msgs].reverse().find(m => m.role === 'assistant');
      const task = _taskOf.get(s.id) || null;
      const desc = (task && task.last_summary ? `Latest: ${task.last_summary}` : cleanPreview(lastAI?.content || '')).slice(0, 120);
      const taskTag = task ? `<span class="chats-history-task" title="${escA(task.stopped ? 'Task stopped' : (task.schedule || 'Scheduled task'))}">${TASK_ICON}${task.stopped ? 'Stopped' : 'Task'}</span>` : '';

      return `<div class="chats-history-item" data-id="${escA(s.id || '')}">
        <div class="chats-history-body">
          <div class="chats-history-title">${esc(title)}${taskTag}</div>
          ${desc ? `<div class="chats-history-desc">${esc(desc)}</div>` : ''}
        </div>
        <div class="chats-history-right">
          <div class="chats-history-time">${time}</div>
          <button class="chats-history-delete" data-id="${escA(s.id || '')}" title="Delete" aria-label="Delete conversation">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
          </button>
        </div>
      </div>`;
    }).join('');
    return `<div class="chats-date-sep">${g.label}</div>${items}`;
  }).join('');

  const wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  morphdom(list, wrapper, { childrenOnly: true });

  // Delete button
  list.querySelectorAll('.chats-history-delete[data-id]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      if (!id) return;
      const title = btn.closest('.chats-history-item')?.querySelector('.chats-history-title')?.textContent || '';
      if (!await qmConfirm({
        title: 'Delete this chat?',
        // Server-side the chat's memories go too (ADR 0024): its facts, its
        // summary and its embedded text. Mobile's confirm already says so.
        body: title ? `\u201c${toastName(title)}\u201d and everything QuickMind learned from it will be removed.` : 'This chat and everything QuickMind learned from it will be removed.',
        confirmText: 'Delete',
        danger: true,
      })) return;
      const ok = await window.electronAPI.deleteHistoryEntry({ id }).then(() => true, () => false);
      if (ok) showOk('Chat deleted', toastName(title)); else showErr('Couldn\u2019t delete that chat');
      renderHistory(); // re-render list from updated store
    });
  });

  // Click → open conversation in Chat panel
  list.querySelectorAll('.chats-history-item[data-id]').forEach(item => {
    item.addEventListener('click', async () => {
      const id = item.dataset.id;
      if (!id) return;
      const all = await window.electronAPI.getChatHistory().catch(() => []);
      const session = all.find(s => s.id === id);
      // A chat that made a scheduled task opens as that task's chat, with its
      // updates (src/overlay/tasks.js); any other chat opens as it was.
      if (session && typeof window._qm_openChatSession === 'function') {
        window._qm_openChatSession(session);
      } else if (session && typeof window._qm_openConversation === 'function') {
        window._qm_openConversation(session);
      }
    });
  });
}
