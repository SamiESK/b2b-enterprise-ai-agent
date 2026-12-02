
const MAX_PREVIEW_LINES = 4;

const _item = (l) => l.replace(/^(?:[-*+•]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|\[[ xX]\]\s+|#{1,6}\s+)/, '');
const _lines = (s) => String(s || '').split('\n').map((l) => _item(l.trim())).filter(Boolean);

export function appendedText(prevBody, body) {
  const prev = String(prevBody || '');
  const next = String(body || '');
  if (prev && next.startsWith(prev)) return next.slice(prev.length).replace(/^\s+/, '');
  return prev ? '' : next;
}

export function noteCardSummary(action, data) {
  const d = data && typeof data === 'object' ? data : {};
  const title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : null;
  if (action === 'DELETE') return { title, sub: 'Note deleted', added: [] };
  if (action === 'CREATE') {
    const added = _lines(d.body);
    return { title, sub: added.length ? `New note · ${added.length} line${added.length === 1 ? '' : 's'}` : 'New note', added };
  }
  if (d.mode === 'replace') return { title, sub: 'Note rewritten', added: [] };
  const added = _lines(d.prev_body != null ? appendedText(d.prev_body, d.body) : d.body);
  return { title, sub: added.length ? `Added ${added.length} line${added.length === 1 ? '' : 's'}` : 'Note updated', added };
}

const _esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function addedPreviewHtml(added) {
  const list = Array.isArray(added) ? added : [];
  if (!list.length) return '';
  const shown = list.slice(0, MAX_PREVIEW_LINES);
  const more = list.length - shown.length;
  return `<div class="qmac-diff">${shown.map((l) =>
    `<div class="qmac-dl qmac-add"><span class="qmac-sg">+</span><span>${_esc(l)}</span></div>`).join('')}` +
    (more > 0 ? `<div class="qmac-dl qmac-more"><span class="qmac-sg"></span><span>+${more} more</span></div>` : '') +
    `</div>`;
}

let _notesPromise = null;
let _notesAt = 0;
function _notes(getNotes) {
  if (!_notesPromise || Date.now() - _notesAt > 30 * 1000) {
    _notesAt = Date.now();
    _notesPromise = Promise.resolve().then(() => getNotes()).then((r) => (Array.isArray(r) ? r : (r && Array.isArray(r.notes) ? r.notes : [])))
      .catch(() => []);
  }
  return _notesPromise;
}
export function _resetNotesCache() { _notesPromise = null; _notesAt = 0; }

export async function fillNoteTitle(card, id, getNotes) {
  if (!card || id == null || typeof getNotes !== 'function') return false;
  const notes = await _notes(getNotes);
  const n = notes.find((x) => x && String(x.id) === String(id));
  const el = card.querySelector('.qmac-ctitle');
  if (!n || !el || !n.title) return false;
  el.textContent = n.title;
  return true;
}

export function withPreview(card, html) {
  if (!card || !html) return card;
  const row = document.createElement('div');
  row.className = 'qmac-crow';
  while (card.firstChild) row.appendChild(card.firstChild);
  card.appendChild(row);
  const det = document.createElement('div');
  det.className = 'qmac-cdet';
  det.innerHTML = html;
  card.appendChild(det);
  card.classList.add('qmac-col');
  return card;
}
