/* ══ SNIPPETS VIEW ══ */
import { $, showOk, showErr, collapseOut, toastName } from './utils.js';
import { qmConfirm } from './dialog.js';
import { setNavCount } from './nav-counts.js';

// ── Persistent starred state ──
const STAR_KEY   = 'qm_snip_starred';
const BANNER_KEY = 'qm_snip_banner_dismissed';
function _getStarred() {
  try { return new Set(JSON.parse(localStorage.getItem(STAR_KEY) || '[]')); } catch { return new Set(); }
}
function _saveStarred(set) { localStorage.setItem(STAR_KEY, JSON.stringify([...set])); }
function _isBannerDismissed() { return localStorage.getItem(BANNER_KEY) === '1'; }
function _dismissBanner()     { localStorage.setItem(BANNER_KEY, '1'); }

// ── State ──
let _snippets  = [];
let _tab       = 'all';
let _query     = '';
let _editingId = null;

// ── Time-ago helper ──
function _timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7)  return `${d}d ago`;
  const w = Math.floor(d / 7);
  if (w < 5)  return `${w} week${w !== 1 ? 's' : ''} ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function _esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Build a snippet row ──
function _buildRow(s, starred) {
  const isStarred  = starred.has(s.id);
  const starCol    = isStarred
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`
    : '';
  // Trigger shown in quotes, italic via CSS
  const trigger    = `"${_esc(s.trigger)}"`;
  // Expansion truncated for display
  const expansion  = _esc(s.expansion.length > 80 ? s.expansion.slice(0, 80) + '…' : s.expansion);

  return `
    <div class="sn-item" data-id="${s.id}">
      <div class="sn-item-star-col">${starCol}</div>
      <div class="sn-item-content">
        <span class="sn-item-trigger">${trigger}</span>
        <span class="sn-item-arrow">→</span>
        <span class="sn-item-expansion">${expansion}</span>
      </div>
      <span class="sn-item-time">${_timeAgo(s.createdAt || s.timestamp)}</span>
      <div class="sn-item-actions">
        <button class="sn-item-act sn-item-act-star${isStarred ? ' starred' : ''}" data-id="${s.id}" title="${isStarred ? 'Unstar' : 'Star'}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="${isStarred ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </button>
        <button class="sn-item-act sn-item-act-edit" data-id="${s.id}" data-trigger="${_esc(s.trigger)}" data-expansion="${_esc(s.expansion)}" title="Edit">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
          </svg>
        </button>
        <button class="sn-item-act sn-item-act-del" data-id="${s.id}" title="Delete">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6l-1 14H6L5 6"/>
            <path d="M10 11v6"/><path d="M14 11v6"/>
            <path d="M9 6V4h6v2"/>
          </svg>
        </button>
      </div>
    </div>`;
}

// ── Render list ──
// Owns ALL display state: counts + list are always updated together.
function _renderList() {
  const listEl = $('snList');
  if (!listEl) return;
  const starred = _getStarred();

  // Always sync counts from current state — starred reads fresh localStorage
  _updateCounts();

  const q = _query.trim().toLowerCase();

  let visible = _snippets.filter(s =>
    !q || s.trigger.toLowerCase().includes(q) || s.expansion.toLowerCase().includes(q)
  );
  if (_tab === 'starred') visible = visible.filter(s => starred.has(s.id));

  if (!visible.length) {
    listEl.innerHTML = _tab === 'starred' ? `<div class="sn-empty">No starred snippets yet.</div>` :
      q ? `<div class="sn-empty">No snippets match your search.</div>` :
      `<div class="qm-empty"><svg class="qm-empty__icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg><div class="qm-empty__title">No snippets yet</div><p class="qm-empty__sub">Create trigger phrases that expand into full text when you dictate.</p></div>`;
    return;
  }

  listEl.innerHTML = `<div class="sn-list-card">${visible.map(s => _buildRow(s, starred)).join('')}</div>`;

  // Star/unstar
  listEl.querySelectorAll('.sn-item-act-star').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const set = _getStarred();
      if (set.has(id)) set.delete(id); else set.add(id);
      _saveStarred(set);
      _renderList();
    });
  });

  // Edit
  listEl.querySelectorAll('.sn-item-act-edit').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      _openModal({ id: btn.dataset.id, trigger: btn.dataset.trigger, expansion: btn.dataset.expansion });
    });
  });

  // Delete — asked first: one stray click on the bin used to drop the snippet.
  listEl.querySelectorAll('.sn-item-act-del').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const trigger = _snippets.find(sn => String(sn.id) === String(id))?.trigger || '';
      if (!await qmConfirm({
        title: 'Delete this snippet?',
        body: trigger ? `Saying “${trigger}” will no longer paste its text.` : 'This snippet will be removed.',
        confirmText: 'Delete',
        danger: true,
      })) return;
      // In place: the row closes up and the list follows the data. It used to
      // reload, and the reload painted the skeleton over the list first: the
      // jitter, and a long list lost its scroll.
      const gone = window.electronAPI.deleteSnippet(id);
      _snippets = _snippets.filter(sn => String(sn.id) !== String(id));
      const set = _getStarred(); set.delete(id); _saveStarred(set);
      await collapseOut(btn.closest('.sn-item'));
      _updateCounts();
      _renderList();
      try { await gone; } catch { showErr('Couldn\u2019t delete that snippet'); await _reload(); return; }
      showOk(trigger ? `Deleted "${toastName(trigger)}"` : 'Snippet deleted');
    });
  });
}

// ── Update tab counts ──
function _updateCounts() {
  const el = $('snCountAll');     if (el) el.textContent = String(_snippets.length);
  const es = $('snCountStarred'); if (es) es.textContent = String(_getStarred().size);
  // …and the sidebar's, so a delete or an add moves it too.
  setNavCount('navCountSnippets', _snippets.length);
}

// ── Banner ──
function _updateBanner() {
  const b = $('snBanner');
  if (!b) return;
  b.style.display = _isBannerDismissed() ? 'none' : '';
}

// ── Skeleton ──
function _showSkeleton() {
  const listEl = $('snList');
  if (!listEl) return;
  const rows = [['30%','52%'],['22%','65%'],['28%','40%'],['35%','58%'],['20%','70%'],['32%','45%']]
    .map(([tw, ew]) => `
      <div class="sn-skel-row">
        <div class="sn-skel sn-skel-star"></div>
        <div class="sn-skel sn-skel-trigger" style="width:${tw}"></div>
        <div class="sn-skel sn-skel-arrow"></div>
        <div class="sn-skel sn-skel-exp" style="max-width:${ew}"></div>
        <div class="sn-skel sn-skel-time"></div>
      </div>`).join('');
  listEl.innerHTML = `<div class="sn-list-card">${rows}</div>`;
}

// ── Reload from API ──
// The skeleton is for the FIRST load only: on a reload (an edit, coming back
// to the page) it painted grey rows over the list and then the list again,
// which jumped.
let _loaded = false;
async function _reload() {
  if (!_loaded) _showSkeleton();
  try { _snippets = await window.electronAPI.getSnippets(); }
  catch { _snippets = []; }
  _loaded = true;
  _updateCounts();
  _renderList();
}

// ── Public entry ──
export async function loadSnippetsView() {
  _updateBanner();
  await _reload();
}
window._qm_loadSnippetsView = loadSnippetsView;

// ── Banner events ──
$('snBannerClose')?.addEventListener('click', () => {
  _dismissBanner();
  const b = $('snBanner'); if (b) b.style.display = 'none';
});
$('snBannerAddBtn')?.addEventListener('click', () => _openModal());

// ── Tabs ──
$('snTabAll')?.addEventListener('click', () => {
  _tab = 'all';
  $('snTabAll')?.classList.add('active');
  $('snTabStarred')?.classList.remove('active');
  _renderList();
});
$('snTabStarred')?.addEventListener('click', () => {
  _tab = 'starred';
  $('snTabStarred')?.classList.add('active');
  $('snTabAll')?.classList.remove('active');
  _renderList();
});

// ── Search ──
$('snSearch')?.addEventListener('input', e => {
  _query = e.target.value;
  _renderList();
});

// ── Header add btn ──
$('snAddBtn')?.addEventListener('click', () => _openModal());

// ── Modal ──
function _openModal(opts = {}) {
  const modal    = $('snModal');          if (!modal) return;
  const titleEl  = $('snModalTitle');
  const saveBtn  = $('snModalSave');
  const trigIn   = $('snTriggerInput');
  const expIn    = $('snExpansionInput');

  _editingId = opts.id || null;
  const isEdit = !!_editingId;

  if (titleEl) titleEl.textContent = isEdit ? 'Edit snippet' : 'Add snippet';
  if (saveBtn) saveBtn.textContent = isEdit ? 'Save changes' : 'Add snippet';
  if (trigIn)  { trigIn.value  = opts.trigger   || ''; }
  if (expIn)   { expIn.value   = opts.expansion || ''; }
  modal.style.display = 'flex';
  document.querySelector('.main')?.classList.add('qd-blurred'); document.querySelector('.sidebar')?.classList.add('qd-blurred');
  setTimeout(() => { trigIn?.focus(); if (isEdit) trigIn?.select(); }, 50);
}

function _closeModal() {
  _editingId = null;
  const modal = $('snModal'); if (modal) modal.style.display = 'none';
  document.querySelector('.main')?.classList.remove('qd-blurred'); document.querySelector('.sidebar')?.classList.remove('qd-blurred');
}

$('snModalClose')?.addEventListener('click',  _closeModal);
$('snModalCancel')?.addEventListener('click', _closeModal);
$('snModal')?.addEventListener('click', e => { if (e.target === $('snModal')) _closeModal(); });

$('snModalSave')?.addEventListener('click', async () => {
  const saveBtn = $('snModalSave');
  if (saveBtn?.disabled) return;
  const trigIn = $('snTriggerInput');
  const expIn  = $('snExpansionInput');
  const trigger   = trigIn?.value.trim();
  const expansion = expIn?.value.trim();
  if (!trigger)   { trigIn?.focus(); return; }
  if (!expansion) { expIn?.focus();  return; }

  if (saveBtn) saveBtn.disabled = true;
  try {
    if (_editingId) {
      await window.electronAPI.deleteSnippet(_editingId);
      await window.electronAPI.addSnippet(trigger, expansion);
      _editingId = null;
      _closeModal();
      await _reload();
      showOk(`Updated "${trigger}"`);
    } else {
      await window.electronAPI.addSnippet(trigger, expansion);
      _closeModal();
      await _reload();
      showOk(`Added "${trigger}"`);
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
});

// Keyboard shortcuts in modal
$('snTriggerInput')?.addEventListener('keydown', e => {
  if (e.key === 'Escape') _closeModal();
  if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); $('snExpansionInput')?.focus(); }
});
$('snExpansionInput')?.addEventListener('keydown', e => {
  if (e.key === 'Escape') _closeModal();
  // Ctrl/Cmd+Enter to save from textarea
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('snModalSave')?.click();
});
