// ── What a chat note card says, in every window ──────────────────────────────
// An AI note action ([NOTE_CREATE] / [NOTE_UPDATE] / [NOTE_DELETE]) shows as a
// card. It used to say only "Note — Note updated": the model's block carries
// the note's id and the added text but rarely its title, and the full card
// (title, +/- diff, Undo) was built only from the server's post-stream event,
// which a reopened chat never has. So a chat from yesterday showed a bare card.
//
// This is the one place that turns a block (or the server's note row) into
// what the card says: the note's title, what changed ("Added 3 lines"), and a
// preview of the added lines. Both the strip (src/strip/conv-renderer.js) and
// the main window (src/overlay/ipc-handlers.js) draw from it. A title the block
// does not carry is looked up by id from the local notes (fillNoteTitle).
//
// Pure apart from fillNoteTitle; tested in __tests__/note-card.test.js.

const MAX_PREVIEW_LINES = 4;

// A note body is markdown: "- test1", "1. test1", "[ ] test1". The preview
// shows the item, not the list syntax ("- test1" read as a typo on the card).
const _item = (l) => l.replace(/^(?:[-*+•]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|\[[ xX]\]\s+|#{1,6}\s+)/, '');
const _lines = (s) => String(s || '').split('\n').map((l) => _item(l.trim())).filter(Boolean);

/** The text an append added: the new body minus the old one, when it grew at the end. */
export function appendedText(prevBody, body) {
  const prev = String(prevBody || '');
  const next = String(body || '');
  if (prev && next.startsWith(prev)) return next.slice(prev.length).replace(/^\s+/, '');
  return prev ? '' : next;
}

/**
 * What the card says for a note action.
 * @param {'CREATE'|'UPDATE'|'DELETE'} action
 * @param {object} data  the block's JSON ({ id?, title?, mode?, body? }) or the server's note row
 * @returns {{ title: string|null, sub: string, added: string[] }}
 *   added — the lines this action put in the note (for the preview); [] for a
 *   replace, a delete, or nothing to show.
 */
export function noteCardSummary(action, data) {
  const d = data && typeof data === 'object' ? data : {};
  const title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : null;
  if (action === 'DELETE') return { title, sub: 'Note deleted', added: [] };
  if (action === 'CREATE') {
    const added = _lines(d.body);
    return { title, sub: added.length ? `New note · ${added.length} line${added.length === 1 ? '' : 's'}` : 'New note', added };
  }
  // UPDATE
  if (d.mode === 'replace') return { title, sub: 'Note rewritten', added: [] };
  const added = _lines(d.prev_body != null ? appendedText(d.prev_body, d.body) : d.body);
  return { title, sub: added.length ? `Added ${added.length} line${added.length === 1 ? '' : 's'}` : 'Note updated', added };
}

const _esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The added lines as green "+" rows (the diff card's look), at most a few. */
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

// One fetch of the user's notes per window, shared by every card that needs a
// title; refreshed after 30 s (a note renamed meanwhile) or on demand.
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

/** Put the note's real title on a card whose block did not carry one. */
export async function fillNoteTitle(card, id, getNotes) {
  if (!card || id == null || typeof getNotes !== 'function') return false;
  const notes = await _notes(getNotes);
  const n = notes.find((x) => x && String(x.id) === String(id));
  const el = card.querySelector('.qmac-ctitle');
  if (!n || !el || !n.title) return false;
  el.textContent = n.title;
  return true;
}

/** Give a row card a preview below it (the column layout the diff card uses). */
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
