/* ══ IMPORT CONVERSATIONS ══ */
import { qmConfirm } from './dialog.js';
import { $, esc, escA, showOk, toastName } from './utils.js';
import { renderHistory } from './history.js';
import { renderHomeFeed } from './home.js';
import { switchView } from './views.js';

const SOURCE_LABELS = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', custom: 'Custom' };
const SOURCE_COLORS = { chatgpt: '#10a37f', claude: '#d97706', gemini: '#4285f4', custom: '#7b6ef6' };

// ── Plan gate: importing is Pro/Max only (parse + memory extract + embeddings) ──
// The server 403s the extract endpoint regardless; this just makes the UI honest
// — locks the source cards + shows an upgrade banner for Free users. Fails OPEN:
// if the plan can't be read, we leave import enabled rather than trap a paying user.
async function _importLocked() {
  try {
    if (!window.__qmPlan) {
      const r = await window.electronAPI.getSubscription();
      window.__qmPlan = r && (r.subscription || r);
    }
    return !!(window.__qmPlan && window.__qmPlan.chatImport === false);
  } catch { return false; }
}

async function _applyImportGate() {
  const locked = await _importLocked();
  const banner = $('importLockBanner');
  if (banner) { banner.hidden = !locked; banner.style.display = locked ? 'block' : 'none'; }
  const grid = document.querySelector('.qm-import-grid');
  if (grid) { grid.style.pointerEvents = locked ? 'none' : ''; grid.style.opacity = locked ? '0.5' : ''; }
}

let activeConversationId = null;
let activeImportedLocalConvoId = null;

async function loadImportedList() {
  try {
    const convos = await window.electronAPI.getImportedConversations();
    const count = $('importedCount');
    const list = $('importedList');
    if (count) count.textContent = convos.length + ' conversation' + (convos.length !== 1 ? 's' : '');
    if (!list) return;
    if (convos.length === 0) {
      list.innerHTML = '<div style="font-size:12px;color:var(--t3);padding:16px;text-align:center;">No conversations imported yet</div>';
      return;
    }
    list.innerHTML = convos.map(c => {
      const color = SOURCE_COLORS[c.source] || '#7b6ef6';
      const label = SOURCE_LABELS[c.source] || c.source;
      const date = new Date(c.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      const isActive = c.id === activeConversationId;
      return `<div class="imported-convo-item${isActive ? ' active' : ''}" data-id="${c.id}" style="
        display:flex;align-items:center;gap:10px;padding:9px 12px;
        background:${isActive ? 'var(--green-bg)' : 'var(--bg-surf)'};
        border:1px solid ${isActive ? 'var(--green-bdr)' : 'var(--bdr)'};
        border-radius:var(--r-sm);cursor:pointer;transition:all 0.14s;
      ">
        <div style="width:28px;height:28px;border-radius:6px;background:${color}22;
          display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:9px;
          font-weight:800;color:${color};letter-spacing:0.04em;">${label.slice(0, 2).toUpperCase()}</div>
        <div style="flex:1;min-width:0;">
          <div style="font-size:12px;font-weight:500;color:var(--t1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.title)}</div>
          <div style="font-size:10px;color:var(--t3);margin-top:1px;">${c.messageCount} messages · ${date}</div>
        </div>
        <div style="display:flex;gap:5px;flex-shrink:0;">
          <button class="mini-btn convo-load-btn" data-id="${c.id}" data-title="${esc(c.title)}" data-source="${c.source}"
            title="Continue this conversation" style="font-size:10px;padding:3px 8px;border-radius:4px;
            background:${isActive ? 'var(--green)' : 'var(--ac-bg)'};color:${isActive ? '#fff' : 'var(--ac)'};
            border:1px solid ${isActive ? 'var(--green-bdr)' : 'var(--ac-bdr)'};">
            ${isActive ? 'Active' : 'Continue'}
          </button>
          <button class="mini-btn convo-del-btn" data-id="${c.id}" data-title="${escA(c.title || '')}" title="Delete"
            style="color:var(--red);font-size:10px;padding:3px 6px;">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
          </button>
        </div>
      </div>`;
    }).join('');

    list.querySelectorAll('.convo-load-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        loadConversationAsActive(btn.dataset.id, btn.dataset.title, btn.dataset.source);
      });
    });
    list.querySelectorAll('.convo-del-btn').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        await window.electronAPI.deleteImportedConversation({ id: btn.dataset.id });
        if (activeConversationId === btn.dataset.id) clearActiveConversation();
        showOk('Conversation deleted', toastName(btn.dataset.title || ''));
        loadImportedList();
      });
    });
  } catch(e) { console.error('loadImportedList:', e); }
}

function loadConversationAsActive(id, title, source) {
  activeConversationId = id;
  window.electronAPI.loadConversationAsActive({ id });
  const bar = $('wsConvoBar');
  if (bar) {
    bar.style.display = 'flex';
    const t = $('wsConvoTitle'); if (t) t.textContent = title;
    const s = $('wsConvoSource'); if (s) s.textContent = SOURCE_LABELS[source] || source;
  }
  showOk('Conversation loaded', 'Press your shortcut to continue');
  loadImportedList();
}

function clearActiveConversation() {
  activeConversationId = null;
  activeImportedLocalConvoId = null;
  window.electronAPI.loadConversationAsActive({ id: null });
  const bar = $('wsConvoBar');
  if (bar) bar.style.display = 'none';
  try { if ($('importedConvList')) renderImportedConvs(); } catch {}
}

if ($('importConvBtn')) {
  $('importConvBtn').addEventListener('click', async () => {
    const status = $('importStatus');
    if (await _importLocked()) {
      if (status) status.textContent = 'Importing chats is a Pro feature — upgrade in Account → Subscription.';
      return;
    }
    if (status) status.textContent = 'Importing…';
    try {
      const result = await window.electronAPI.importConversations();
      if (result.imported === 0) {
        if (status) status.textContent = 'No new conversations found.';
      } else {
        if (status) status.textContent = `✓ Imported ${result.imported} conversation${result.imported !== 1 ? 's' : ''}`;
        loadImportedList();
      }
      setTimeout(() => { if (status) status.textContent = ''; }, 3000);
    } catch(e) {
      if (status) status.textContent = 'Import failed: ' + e.message;
    }
  });
}

if ($('wsConvoClear')) {
  $('wsConvoClear').addEventListener('click', clearActiveConversation);
}

/* ══ LOCAL IMPORT (renderer-side parsers) ══ */
const IMPORT_KEY = 'qm_imported_convs';
const ACTIVE_CONV_KEY = 'qm_active_conv_id';
function importedConvsLoad() { try { return JSON.parse(localStorage.getItem(IMPORT_KEY) || '[]'); } catch { return []; } }
function importedConvsSave(c) {
  try { localStorage.setItem(IMPORT_KEY, JSON.stringify(c)); } catch {}
  try { window.electronAPI.syncLocalConversations(c); } catch {}
}
function activeConvSave(id) {
  try { if (id) { localStorage.setItem(ACTIVE_CONV_KEY, id); } else { localStorage.removeItem(ACTIVE_CONV_KEY); } } catch {}
  window.electronAPI?.syncUserData({ _activeConvId: id || null }).catch(() => {});
}
function activeConvRestore() { try { return localStorage.getItem(ACTIVE_CONV_KEY) || null; } catch { return null; } }

function parseChatGPT(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const arr = Array.isArray(data) ? data : [data];
  return arr.map(conv => {
    const messages = [];
    const nodes = Object.values(conv.mapping || {});
    nodes.sort((a, b) => (a.message?.create_time || 0) - (b.message?.create_time || 0));
    for (const node of nodes) {
      const msg = node.message; if (!msg || !msg.content) continue;
      const role = msg.author?.role; if (role !== 'user' && role !== 'assistant') continue;
      let text = '';
      if (Array.isArray(msg.content.parts)) text = (msg.content.parts || []).filter(p => typeof p === 'string').join('');
      else if (typeof msg.content === 'string') text = msg.content;
      if (text.trim()) messages.push({ role, content: text.trim() });
    }
    return { id: conv.id || ('cg_' + Date.now() + Math.random()), title: conv.title || 'ChatGPT Conversation', source: 'ChatGPT', date: conv.create_time ? new Date(conv.create_time * 1000).toISOString() : new Date().toISOString(), messages };
  }).filter(c => c.messages.length > 0);
}

function parseClaude(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const arr = Array.isArray(data) ? data : [data];
  return arr.map(conv => {
    const messages = [];
    for (const msg of (conv.chat_messages || conv.messages || [])) {
      const role = msg.sender === 'human' ? 'user' : msg.sender === 'assistant' ? 'assistant' : msg.role;
      if (role !== 'user' && role !== 'assistant') continue;
      let text = Array.isArray(msg.content) ? msg.content.filter(c => c.type === 'text').map(c => c.text).join('') : msg.text || msg.content || '';
      if (text.trim()) messages.push({ role, content: text.trim() });
    }
    return { id: conv.uuid || conv.id || ('cl_' + Date.now() + Math.random()), title: conv.name || 'Claude Conversation', source: 'Claude', date: conv.created_at || new Date().toISOString(), messages };
  }).filter(c => c.messages.length > 0);
}

function parseGemini(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const convs = data.conversations || (Array.isArray(data) ? data : [data]);
  return convs.map(conv => {
    const messages = [];
    for (const msg of (conv.messages || conv.turns || [])) {
      const role = (msg.author === 'user' || msg.role === 'user') ? 'user' : 'assistant';
      const text = msg.text || msg.content || '';
      if (text.trim()) messages.push({ role, content: text.trim() });
    }
    return { id: conv.id || ('gm_' + Date.now() + Math.random()), title: conv.title || 'Gemini Conversation', source: 'Gemini', date: conv.createTime || new Date().toISOString(), messages };
  }).filter(c => c.messages.length > 0);
}

function parseCustom(raw, filename) {
  try {
    const data = JSON.parse(raw);
    if (Array.isArray(data.messages)) {
      const messages = data.messages.filter(m => m.role && m.content).map(m => ({ role: m.role === 'human' ? 'user' : m.role, content: String(m.content) }));
      return [{ id: 'cu_' + Date.now(), title: data.title || filename, source: 'Custom', date: new Date().toISOString(), messages }];
    }
    if (Array.isArray(data)) {
      if (data[0]?.role || data[0]?.sender) {
        const messages = data.map(m => ({ role: (m.role === 'human' || m.sender === 'human') ? 'user' : m.role || 'user', content: String(m.content || m.text || '') })).filter(m => m.content.trim());
        return [{ id: 'cu_' + Date.now(), title: filename, source: 'Custom', date: new Date().toISOString(), messages }];
      }
      try { return parseChatGPT(data); } catch {}
    }
  } catch {}
  const lines = raw.split('\n').filter(l => l.trim());
  const messages = lines.map((l, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: l.trim() }));
  return [{ id: 'cu_' + Date.now(), title: filename, source: 'Custom', date: new Date().toISOString(), messages }];
}

function showImportStatus(msg, type = 'info') {
  const el = $('importStatus'); el.style.display = 'block';
  const colors = { success: ['var(--green-bg)', 'var(--green)', 'var(--green-bdr)'], error: ['var(--red-bg)', 'var(--red)', 'rgba(248,113,113,0.2)'], info: ['var(--ac-bg)', 'var(--ac)', 'var(--ac-bdr)'] };
  const [bg, col, bdr] = colors[type] || colors.info;
  el.style.cssText = `display:block;padding:10px 14px;border-radius:8px;font-size:12px;margin-bottom:16px;background:${bg};color:${col};border:1px solid ${bdr};`;
  el.textContent = msg;
  if (type === 'success') setTimeout(() => { el.style.display = 'none'; }, 3000);
}

async function doImport(platform, raw, filename) {
  if (await _importLocked()) {
    showImportStatus('Importing chats is a Pro feature. Upgrade to Pro or Max in Account → Subscription.', 'error');
    return;
  }
  try {
    let parsed = [];
    if (platform === 'chatgpt') parsed = parseChatGPT(raw);
    else if (platform === 'claude') parsed = parseClaude(raw);
    else if (platform === 'gemini') parsed = parseGemini(raw);
    else parsed = parseCustom(raw, filename);
    if (!parsed.length) { showImportStatus('No conversations found in this file.', 'error'); return; }
    const existing = importedConvsLoad();
    const existingIds = new Set(existing.map(c => c.id));
    const newOnes = parsed.filter(c => !existingIds.has(c.id));
    importedConvsSave([...existing, ...newOnes]);
    const srcName = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', custom: 'Custom' }[platform];

    const needsSync = [
      ...newOnes,
      ...existing.filter(c => !c.serverSynced && parsed.find(p => p.id === c.id)),
    ];
    if (needsSync.length > 0) {
      showImportStatus(`Imported ${newOnes.length} conversation${newOnes.length !== 1 ? 's' : ''} from ${srcName}. Syncing to cloud…`, 'success');
      window.electronAPI.syncImportedToServer(needsSync)
        .then(r => {
          if (r && r.success) {
            showImportStatus(`${srcName} conversations synced. Memories are being extracted in the background.`, 'success');
            const syncedIds = new Set(needsSync.map(c => c.id));
            const updated = importedConvsLoad().map(c => syncedIds.has(c.id) ? { ...c, serverSynced: true } : c);
            try { localStorage.setItem(IMPORT_KEY, JSON.stringify(updated)); } catch {}
          } else {
            showImportStatus(`Import saved locally. Server sync failed: ${r && r.error || 'unknown error'}`, 'error');
          }
        })
        .catch(e => showImportStatus('Server sync failed: ' + e.message, 'error'));
    } else {
      showImportStatus(`${parsed.length} conversation${parsed.length !== 1 ? 's' : ''} already imported from ${srcName}.`, 'info');
    }
    renderImportedConvs();
  } catch(err) { showImportStatus('Failed to parse: ' + err.message, 'error'); }
}

const SRC_ICONS = {
  ChatGPT: `<img src="assets/icons/chatgpt-icon.svg" width="14" height="14" style="border-radius:3px;display:block;">`,
  Claude: `<img src="assets/icons/claude-ai-icon.svg" width="14" height="14" style="border-radius:3px;display:block;">`,
  Gemini: `<img src="assets/icons/google-gemini-icon.svg" width="14" height="14" style="display:block;">`,
  Custom: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
};

export function renderImportedConvs() {
  _applyImportGate();   // reflect plan lock each time the Import screen opens
  const convs = importedConvsLoad();
  const list = $('importedConvItems');
  const empty = $('importHistoryEmpty');
  const footer = $('importHistoryFooter');
  if (!list) return;
  if (!convs.length) {
    list.innerHTML = '';
    if (empty) empty.style.display = 'block';
    if (footer) footer.style.display = 'none';
    return;
  }
  if (empty) empty.style.display = 'none';
  const sorted = convs.slice().reverse();
  list.innerHTML = sorted.map(conv => {
    const date = new Date(conv.date);
    const dateStr = isNaN(date) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    const srcIcon = SRC_ICONS[conv.source] || SRC_ICONS.Custom;
    const srcLabel = SOURCE_LABELS[conv.source] || conv.source;
    const n = conv.messageCount || (conv.messages ? conv.messages.length : 0);
    return `<div class="qm-import-row" data-id="${escA(conv.id)}">
      <span class="qm-import-row__icon">${srcIcon}</span>
      <span class="qm-import-row__body">
        <span class="qm-import-row__title">${esc(conv.title)}</span>
        <span class="qm-import-row__meta">${esc(srcLabel)} &middot; ${n} message${n !== 1 ? 's' : ''}${dateStr ? ' &middot; ' + dateStr : ''}</span>
      </span>
      <button class="qm-import-row__del" data-id="${escA(conv.id)}" title="Delete">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
      </button>
    </div>`;
  }).join('');

  list.querySelectorAll('.qm-import-row__del').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const conv = convs.find(c => c.id === id);
      const name = conv ? conv.title : 'this conversation';
      if (!await qmConfirm({
        title: `Delete “${name}”?`,
        body: 'Removes this imported conversation. You can re-import it later.',
        confirmText: 'Delete',
        danger: true,
      })) return;
      const updated = convs.filter(c => c.id !== id);
      importedConvsSave(updated);
      if (activeImportedLocalConvoId === id) { activeImportedLocalConvoId = null; activeConvSave(null); }
      await window.electronAPI.deleteImportedConversation({ id });
      showOk('Conversation deleted', conv ? toastName(conv.title) : '');
      renderImportedConvs();
    });
  });

  if (footer) { footer.textContent = `${sorted.length} conversation${sorted.length !== 1 ? 's' : ''}`; footer.style.display = 'block'; }
}

function wireImportCard(cardId, inputId, platform) {
  $(cardId) && $(cardId).addEventListener('click', () => $(inputId).click());
  $(inputId) && $(inputId).addEventListener('change', e => {
    const file = e.target.files[0]; if (!file) return;
    showImportStatus('Parsing ' + file.name + '...', 'info');
    const reader = new FileReader();
    reader.onload = ev => doImport(platform, ev.target.result, file.name);
    reader.readAsText(file);
    e.target.value = '';
  });
}
wireImportCard('importChatGPT', 'fileInputChatGPT', 'chatgpt');
wireImportCard('importClaude', 'fileInputClaude', 'claude');
wireImportCard('importGemini', 'fileInputGemini', 'gemini');
wireImportCard('importCustom', 'fileInputCustom', 'custom');

$('clearImportsBtn') && $('clearImportsBtn').addEventListener('click', async () => {
  const ok = await qmConfirm({
    title: 'Delete all imported conversations?',
    body: 'You can re-import them later.',
    confirmText: 'Delete all',
    danger: true,
  });
  if (ok) { importedConvsSave([]); activeImportedLocalConvoId = null; activeConvSave(null); renderImportedConvs(); }
});

// wipeAllDataBtn is handled by settings.js → qmWipeAllData (nuclear wipe)

// On startup, push all localStorage conversations into electron-store
(function initialSync() {
  try {
    const all = importedConvsLoad();
    if (all.length) window.electronAPI.syncLocalConversations(all);

    const unsynced = all.filter(c => !c.serverSynced);
    if (unsynced.length) {
      window.electronAPI.syncImportedToServer(unsynced)
        .then(r => {
          if (r && r.success) {
            const updated = importedConvsLoad().map(c =>
              unsynced.find(u => u.id === c.id) ? { ...c, serverSynced: true } : c
            );
            try { localStorage.setItem(IMPORT_KEY, JSON.stringify(updated)); } catch {}
          }
        })
        .catch(() => {});
    }
  } catch {}
})();

try {
  window.electronAPI.onRemoveLocalConversation(({ id }) => {
    importedConvsSave(importedConvsLoad().filter(c => c.id !== id));
    renderImportedConvs();
  });
} catch {}

// Restore active conversation on startup
(function restoreActiveConv() {
  const savedId = activeConvRestore();
  if (!savedId) return;
  const conv = importedConvsLoad().find(c => c.id === savedId);
  if (!conv) { activeConvSave(null); return; }
  activeImportedLocalConvoId = savedId;
  try { window.electronAPI.continueImportedConversation({ id: conv.id, messages: conv.messages, title: conv.title, source: conv.source }); } catch {}
  const bar = $('wsConvoBar');
  if (bar) {
    bar.style.display = 'flex';
    const titleEl = $('wsConvoTitle'); const sourceEl = $('wsConvoSource');
    if (titleEl) titleEl.textContent = conv.title || '';
    if (sourceEl) sourceEl.textContent = (SOURCE_LABELS[conv.source] || conv.source);
  }
})();

try {
  window.electronAPI.onImportedConversationsUpdated((summary) => {
    const existing = importedConvsLoad();
    const survivingIds = new Set(summary.map(c => c.id));
    const merged = existing.filter(c => survivingIds.has(c.id));
    try { localStorage.setItem(IMPORT_KEY, JSON.stringify(merged)); } catch {}
    if (activeImportedLocalConvoId && !survivingIds.has(activeImportedLocalConvoId)) {
      activeImportedLocalConvoId = null;
      activeConvSave(null);
      const bar = $('wsConvoBar');
      if (bar) bar.style.display = 'none';
    }
    renderImportedConvs();
  });
} catch {}

try {
  window.electronAPI.onConversationActivated(({ id }) => {
    activeImportedLocalConvoId = id || null;
    activeConvSave(id || null);
    const bar = $('wsConvoBar');
    if (!id) {
      if (bar) bar.style.display = 'none';
    } else {
      const conv = importedConvsLoad().find(c => c.id === id);
      if (conv && bar) {
        bar.style.display = 'flex';
        const titleEl = $('wsConvoTitle'), sourceEl = $('wsConvoSource');
        if (titleEl) titleEl.textContent = conv.title || '';
        if (sourceEl) sourceEl.textContent = (SOURCE_LABELS[conv.source] || conv.source);
      }
    }
    renderImportedConvs();
  });
} catch {}

// Expose on window for views.js lazy calls
window._qm_renderImportedConvs = renderImportedConvs;
