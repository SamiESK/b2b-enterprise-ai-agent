/* ══ DICTATIONS VIEW ══ */
import { $ } from './utils.js';
import { getStats } from './stats.js';

function _esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function _fmtTime(ts) {
  return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function _wordsAndDur(text) {
  const words = (text || '').split(/\s+/).filter(Boolean).length;
  const secs  = Math.max(1, Math.round(words / 2.5));
  const m = Math.floor(secs / 60), s = secs % 60;
  return { words, dur: `${m}:${String(s).padStart(2, '0')}` };
}

function _fmtTotalTime(totalSecs) {
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = Math.floor(totalSecs % 60);
  if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  return `${m}:${String(s).padStart(2,'0')}`;
}

function _numFmt(n) {
  return n.toLocaleString();
}

function _dateGroup(ts) {
  const d   = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'TODAY';
  if (d.toDateString() === new Date(Date.now() - 86400000).toDateString()) return 'YESTERDAY';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).toUpperCase();
}

function _buildItem(entry) {
  const { words, dur } = _wordsAndDur(entry.command);
  const app = entry.app
    ? `<span>·</span><span>→ ${_esc(entry.app)}</span>`
    : '';
  return `
    <div class="dict-item" data-text="${_esc(entry.command || '')}">
      <div class="dict-item-time">${_esc(_fmtTime(entry.timestamp))}</div>
      <div class="dict-item-body">
        <div class="dict-item-text">${_esc(entry.command || '')}</div>
        <div class="dict-item-meta">
          <span>${dur}</span>
          <span>·</span>
          <span>${words} word${words !== 1 ? 's' : ''}</span>
          ${app}
        </div>
      </div>
      <div class="dict-item-copy-wrap">
        <div class="dict-item-copy">
          <svg class="dict-item-copy-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <svg class="dict-item-check-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
        </div>
      </div>
    </div>`;
}

export function renderDictations(filter = '') {
  const listEl = $('dictList');
  if (!listEl) return;

  const stats = getStats();
  const all   = (stats.history || [])
    .filter(h => h.intent === 'dictation')
    .slice()
    .sort((a, b) => b.timestamp - a.timestamp); // most recent first

  // Update stats
  const totalWords = all.reduce((acc, e) => acc + _wordsAndDur(e.command).words, 0);
  const totalSecs  = all.reduce((acc, e) => {
    const w = _wordsAndDur(e.command).words;
    return acc + Math.max(1, Math.round(w / 2.5));
  }, 0);
  const el = id => $(id);
  if (el('dictStatTotal')) el('dictStatTotal').textContent = String(all.length);
  if (el('dictStatWords')) el('dictStatWords').textContent = _numFmt(totalWords);
  if (el('dictStatTime'))  el('dictStatTime').textContent  = _fmtTotalTime(totalSecs);

  // Filter
  const q        = filter.trim().toLowerCase();
  const filtered = q ? all.filter(e => (e.command || '').toLowerCase().includes(q)) : all;

  if (!filtered.length) {
    listEl.innerHTML = q
      ? `<div class="dict-empty-card">No dictations match your search.</div>`
      : `<div class="qm-empty"><svg class="qm-empty__icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/></svg><div class="qm-empty__title">No dictations yet</div><p class="qm-empty__sub">Press your dictation shortcut to speak and paste text anywhere.</p></div>`;
    return;
  }

  // Group by date
  const groups = new Map();
  for (const e of filtered) {
    const key = _dateGroup(e.timestamp);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  let html = '';
  for (const [label, entries] of groups) {
    html += `<div class="dict-date-sep">${label}</div>`;
    html += `<div class="dict-group-card">${entries.map(_buildItem).join('')}</div>`;
  }
  listEl.innerHTML = html;

  // Click-to-copy on entire row
  listEl.querySelectorAll('.dict-item').forEach(item => {
    item.addEventListener('click', () => {
      try { window.electronAPI.copyToClipboard(item.dataset.text || ''); }
      catch { navigator.clipboard.writeText(item.dataset.text || '').catch(() => {}); }
      item.classList.add('dict-item-copied');
      setTimeout(() => item.classList.remove('dict-item-copied'), 1500);
    });
  });
}

// Live search + clear button
const _dictSearchEl = $('dictSearch');
const _dictClearEl  = $('dictSearchClear');
_dictSearchEl?.addEventListener('input', e => {
  const val = e.target.value;
  if (_dictClearEl) _dictClearEl.style.display = val ? '' : 'none';
  renderDictations(val);
});
_dictClearEl?.addEventListener('click', () => {
  if (_dictSearchEl) { _dictSearchEl.value = ''; _dictSearchEl.focus(); }
  if (_dictClearEl)  _dictClearEl.style.display = 'none';
  renderDictations('');
});

// Expose for views.js
window._qm_renderDictations = renderDictations;
