import { $, esc, escA, showOk, showErr, collapseOut, toastName } from './utils.js';
import { qmConfirm } from './dialog.js';
import { setNavCount } from './nav-counts.js';

const STAR_KEY   = 'qm_dict_starred';
const BANNER_KEY = 'qm_dict_banner_dismissed';
function _getStarred() {
  try { return new Set(JSON.parse(localStorage.getItem(STAR_KEY) || '[]')); } catch { return new Set(); }
}
function _saveStarred(set) { localStorage.setItem(STAR_KEY, JSON.stringify([...set])); }
function _isBannerDismissed() { return localStorage.getItem(BANNER_KEY) === '1'; }
function _dismissBanner()     { localStorage.setItem(BANNER_KEY, '1'); }


let _words     = [];
let _tab       = 'all';
let _query     = '';
let _editingId = null;

function _timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1)   return 'just now';
  if (m < 60)  return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24)  return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7)   return `${d}d ago`;
  const w = Math.floor(d / 7);
  if (w < 5)   return `${w} week${w !== 1 ? 's' : ''} ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function _buildRow(w, starred) {
  const isStarred = starred.has(w.id);
  const autoTag   = w.autoLearned ? '<span class="dv-word-auto">Auto</span>' : '';
  const fromTag   = w.from ? `<span class="dv-word-from" title="When QuickMind writes “${escA(w.from)}”, it writes “${escA(w.word)}” instead">heard as “${esc(w.from)}”</span>` : '';

  const starColHTML = isStarred
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5">
         <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
       </svg>`
    : '';

  return `
    <div class="dv-word-item" data-id="${w.id}">
      <div class="dv-word-star-col">${starColHTML}</div>
      <span class="dv-word-name">${esc(w.word)}${autoTag}${fromTag}</span>
      <span class="dv-word-time">${_timeAgo(w.createdAt || w.timestamp)}</span>
      <div class="dv-word-actions">
        <button class="dv-word-act dv-word-act-star${isStarred ? ' starred' : ''}" data-id="${w.id}" title="${isStarred ? 'Unstar' : 'Star'}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="${isStarred ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </button>
        <button class="dv-word-act dv-word-act-edit" data-id="${w.id}" data-word="${escA(w.word)}" data-from="${escA(w.from || '')}" title="Edit">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
          </svg>
        </button>
        <button class="dv-word-act dv-word-act-del" data-id="${w.id}" title="Delete">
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

function _renderList() {
  const listEl = $('dvList');
  if (!listEl) return;
  const starred = _getStarred();

  _updateCounts();

  const q = _query.trim().toLowerCase();

  let visible = _words.filter(w => !q || w.word.toLowerCase().includes(q));
  if (_tab === 'starred') visible = visible.filter(w => starred.has(w.id));

  if (!visible.length) {
    listEl.innerHTML = _tab === 'starred' ? `<div class="dv-empty">No starred words yet.</div>` :
      q ? `<div class="dv-empty">No words match your search.</div>` :
      `<div class="qm-empty"><svg class="qm-empty__icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg><div class="qm-empty__title">Your dictionary is empty</div><p class="qm-empty__sub">Add words QuickMind keeps getting wrong — names, acronyms, product terms.</p></div>`;
    return;
  }

  listEl.innerHTML = `<div class="dv-list-card">${visible.map(w => _buildRow(w, starred)).join('')}</div>`;

  listEl.querySelectorAll('.dv-word-act-star').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const id  = btn.dataset.id;
      const set = _getStarred();
      if (set.has(id)) set.delete(id); else set.add(id);
      _saveStarred(set);
      _renderList();
    });
  });

  listEl.querySelectorAll('.dv-word-act-edit').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      _openModal({ id: btn.dataset.id, word: btn.dataset.word, from: btn.dataset.from || '' });
    });
  });

  listEl.querySelectorAll('.dv-word-act-del').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const word = _words.find(w => String(w.id) === String(id))?.word || '';
      if (!await qmConfirm({
        title: 'Delete this word?',
        body: word ? `“${word}” will be removed from your dictionary.` : 'This word will be removed from your dictionary.',
        confirmText: 'Delete',
        danger: true,
      })) return;
      const gone = window.electronAPI.deleteDictionaryWord(id);
      _words = _words.filter(w => String(w.id) !== String(id));
      const set = _getStarred(); set.delete(id); _saveStarred(set);
      await collapseOut(btn.closest('.dv-word-item'));
      _renderList();
      try { await gone; } catch { showErr('Couldn\u2019t delete that word'); await _reload(); return; }
      showOk(word ? `Deleted "${toastName(word)}" from Dictionary` : 'Word deleted');
    });
  });
}

function _updateCounts() {
  const el = $('dvCountAll');     if (el) el.textContent = String(_words.length);
  const es = $('dvCountStarred'); if (es) es.textContent = String(_getStarred().size);
  setNavCount('navCountDictionary', _words.length);
}

function _updateBanner() {
  const b = $('dvBanner');
  if (!b) return;
  b.style.display = _isBannerDismissed() ? 'none' : '';
}

function _showSkeleton() {
  const listEl = $('dvList');
  if (!listEl) return;
  const widths = ['42%', '55%', '30%', '65%', '48%', '38%', '57%', '33%'];
  const rows = widths.map(w => `
    <div class="dv-skel-row">
      <div class="dv-skel dv-skel-star"></div>
      <div class="dv-skel dv-skel-word" style="width:${w}"></div>
      <div class="dv-skel dv-skel-time"></div>
    </div>`).join('');
  listEl.innerHTML = `<div class="dv-list-card">${rows}</div>`;
}

let _loaded = false;
async function _reload() {
  if (!_loaded) _showSkeleton();
  try { _words = await window.electronAPI.getDictionary(); }
  catch { _words = []; }
  _loaded = true;
  try { localStorage.setItem('qm_dict_words', JSON.stringify(_words.map(w => w.word))); } catch {}
  _updateCounts();
  _renderList();
}

export async function loadDictionaryView() {
  _updateBanner();
  await _reload();
}
window._qm_loadDictionaryView = loadDictionaryView;

$('dvBannerClose')?.addEventListener('click', () => {
  _dismissBanner();
  const b = $('dvBanner'); if (b) b.style.display = 'none';
});
$('dvBannerAddBtn')?.addEventListener('click', () => _openModal());

$('dvTabAll')?.addEventListener('click', () => {
  _tab = 'all';
  $('dvTabAll')?.classList.add('active');
  $('dvTabStarred')?.classList.remove('active');
  _renderList();
});
$('dvTabStarred')?.addEventListener('click', () => {
  _tab = 'starred';
  $('dvTabStarred')?.classList.add('active');
  $('dvTabAll')?.classList.remove('active');
  _renderList();
});

$('dvSearch')?.addEventListener('input', e => {
  _query = e.target.value;
  _renderList();
});

$('dvAddBtn')?.addEventListener('click', () => _openModal());

function _openModal(opts = {}) {
  const modal      = $('dvModal');          if (!modal) return;
  const titleEl    = modal.querySelector('.dv-modal-title');
  const saveBtn    = $('dvModalSave');
  const wordIn     = $('dvWordInput');
  const soundsIn   = $('dvSoundsLikeInput');

  _editingId = opts.id || null;
  const isEdit = !!_editingId;

  if (titleEl) titleEl.textContent = isEdit ? 'Edit word' : 'Add a word';
  if (saveBtn) saveBtn.textContent = isEdit ? 'Save'      : 'Add word';
  if (wordIn)      wordIn.value  = opts.word  || '';
  if (soundsIn)    soundsIn.value = (opts.from && String(opts.from).trim()) || '';
  modal.style.display = 'flex';
  document.querySelector('.main')?.classList.add('qd-blurred'); document.querySelector('.sidebar')?.classList.add('qd-blurred');
  setTimeout(() => { wordIn?.focus(); wordIn?.select(); }, 50);
}
function _closeModal() {
  _editingId = null;
  const modal = $('dvModal'); if (modal) modal.style.display = 'none';
  document.querySelector('.main')?.classList.remove('qd-blurred'); document.querySelector('.sidebar')?.classList.remove('qd-blurred');
}

$('dvModalClose')?.addEventListener('click',  _closeModal);
$('dvModalCancel')?.addEventListener('click', _closeModal);
$('dvModal')?.addEventListener('click', e => { if (e.target === $('dvModal')) _closeModal(); });

$('dvModalSave')?.addEventListener('click', async () => {
  const saveBtn  = $('dvModalSave');
  if (saveBtn?.disabled) return;
  const wordIn   = $('dvWordInput');
  const soundsIn = $('dvSoundsLikeInput');
  const word     = wordIn?.value.trim();
  if (!word) { wordIn?.focus(); return; }

  const typed      = soundsIn?.value.trim() || '';
  const soundsLike = typed.toLowerCase() === word.toLowerCase() ? '' : typed;

  if (saveBtn) saveBtn.disabled = true;
  try {
    if (_editingId) {
      await window.electronAPI.deleteDictionaryWord(_editingId);
      await window.electronAPI.addDictionaryWord(word, soundsLike || undefined);
      _editingId = null;
      _closeModal();
      await _reload();
      showOk(`Updated to "${word}"`);
    } else {
      await window.electronAPI.addDictionaryWord(word, soundsLike || undefined);
      _closeModal();
      await _reload();
      showOk(soundsLike ? `Added "${word}" — "${soundsLike}" will be written as "${word}"` : `Added "${word}" to Dictionary`);
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
});

[$('dvWordInput'), $('dvSoundsLikeInput')].forEach(el => {
  el?.addEventListener('keydown', e => {
    if (e.key === 'Enter')  $('dvModalSave')?.click();
    if (e.key === 'Escape') _closeModal();
  });
});

try { window.electronAPI.onDictionaryChanged(() => _reload()); } catch {}
