/* ══ ACTION CARDS ══
   Shared, framework-free DOM factory for the QuickMind action-result cards
   (file / note / reminder / rule / email / deleted). Both renderers — the Mini
   Strip (conv-renderer.js) and the Dashboard chat (ipc-handlers.js) — import
   this so the markup lives in ONE place instead of being duplicated. Styling is
   in desktop/css/action-cards.css (classes namespaced `qmac-*`).

   Handlers stay with the caller: build the card, then append buttons to its
   `.qmac-cact` (or `.qmac-foot`) and wire them there. */

// Escape any value that can originate from AI output (titles, file names in
// [FILE]/[REMINDER]/[NOTE]/[RULE] blocks steered by prompt-injection in the
// screen/email/web content the model reads). Never innerHTML raw model text.
export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _subHtml(sub) {
  const parts = (Array.isArray(sub) ? sub : [sub]).filter(v => v != null && v !== '');
  return parts.map(escHtml).join('<span class="qmac-d"></span>');
}

/**
 * Build an action card shell.
 * @param {object} o
 * @param {'file'|'note'|'rem'|'rule'|'mail'|'gone'} o.kind  colour + tile
 * @param {'done'|'edit'|null} [o.badge]  corner badge (created / updated)
 * @param {string} [o.icon]   tile SVG markup
 * @param {string} [o.title]  escaped
 * @param {string|string[]} [o.sub]  meta parts, joined by the dot separator (escaped)
 * @param {boolean} [o.busy]  in-progress (dashed edge)
 * @returns {HTMLDivElement}  with a `.qmac-cact` slot ready for buttons
 */
export function actionCard({ kind = 'file', badge = null, icon = '', title = '', sub = [], busy = false } = {}) {
  const card = document.createElement('div');
  card.className = 'qmac-card' + (busy ? ' qmac-busy' : '') + (kind === 'gone' ? ' qmac-gone' : '');
  const tileCls = ['qmac-tile', 'qmac-' + kind];
  if (badge) tileCls.push('qmac-' + badge);
  const subHtml = _subHtml(sub);
  card.innerHTML =
    `<span class="${tileCls.join(' ')}">${icon || ''}</span>` +
    `<div class="qmac-cbody">` +
      `<span class="qmac-ctitle">${escHtml(title)}</span>` +
      (subHtml ? `<span class="qmac-csub">${subHtml}</span>` : '') +
    `</div>` +
    `<div class="qmac-cact"></div>`;
  return card;
}

/** Replace a card's meta line (used when data arrives late, e.g. file bytes). */
export function setCardSub(card, sub) {
  if (!card) return;
  let el = card.querySelector('.qmac-csub');
  const html = _subHtml(sub);
  if (!el && html) {
    el = document.createElement('span');
    el.className = 'qmac-csub';
    card.querySelector('.qmac-cbody')?.appendChild(el);
  }
  if (el) el.innerHTML = html;
}

/**
 * Build a card action button.
 * @param {object} o
 * @param {string} [o.label]
 * @param {string} [o.icon]  leading SVG
 * @param {'pri'|'gh'|'danger'|'done'|''} [o.variant]
 * @returns {HTMLButtonElement}
 */
export function cardButton({ label = '', icon = '', variant = '' } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'qmac-btn' + (variant ? ' qmac-' + variant : '');
  b.innerHTML = (icon || '') + (icon && label ? ' ' : '') + escHtml(label);
  return b;
}

/**
 * In-progress card — shown while an action is being generated (file / reminder /
 * note / rule). Dashed "busy" edge + a spinner, and an animated progress bar for
 * longer jobs (file generation). Matches the design's "Generating" card.
 * @param {object} o
 * @param {'file'|'note'|'rem'|'rule'} o.kind
 * @param {string} [o.icon]
 * @param {string} [o.title]
 * @param {string|string[]} [o.sub]
 * @param {boolean} [o.bar]  show the animated progress bar (default false → spinner only)
 * @returns {HTMLDivElement}
 */
export function busyCard({ kind = 'file', icon = '', title = '', sub = [], bar = false } = {}) {
  // Same compact row layout as a finished card (tile | body | action) so it can
  // never balloon in height — the progress bar lives inside the body, under the
  // title, and the spinner sits in the action slot.
  const card = document.createElement('div');
  card.className = 'qmac-card qmac-busy';
  const subHtml = _subHtml(sub);
  card.innerHTML =
    `<span class="qmac-tile qmac-${kind}">${icon || ''}</span>` +
    `<div class="qmac-cbody">` +
      `<span class="qmac-ctitle">${escHtml(title)}</span>` +
      (subHtml ? `<span class="qmac-csub">${subHtml}</span>` : '') +
      (bar ? `<div class="qmac-bar"><i></i></div>` : '') +
    `</div>` +
    `<div class="qmac-cact"><span class="qmac-spin"></span></div>`;
  return card;
}

// Pretty format labels for the file busy card, keyed by the [FILE] block's "type".
const _FILE_FORMATS = { pdf: 'PDF', csv: 'CSV', xlsx: 'XLSX', docx: 'DOCX', txt: 'TXT', md: 'MD', markdown: 'MD' };

/**
 * Pull { format, name } out of a partially-streamed `[FILE]{…}` block so the busy
 * card can say "PDF • Acme — Q3 recap" instead of a bare "Generating file". Both
 * "type" and "filename" are the first keys the model emits, so they're usually
 * available within a chunk of the marker opening — before the JSON even closes.
 * Returns null until at least one is parseable.
 */
export function parseFileMeta(text = '') {
  const i = String(text).indexOf('[FILE]');
  if (i < 0) return null;
  const seg = text.slice(i, i + 400);
  const type  = (seg.match(/"type"\s*:\s*"([a-z0-9]+)"/i) || [])[1];
  const fname = (seg.match(/"filename"\s*:\s*"([^"]+)"/)   || [])[1];
  if (!type && !fname) return null;
  return {
    format: type ? (_FILE_FORMATS[type.toLowerCase()] || type.toUpperCase()) : null,
    name:   fname ? fname.replace(/\.[a-z0-9]+$/i, '') : null,
  };
}

/**
 * Fill in a file busy card's meta line from the streaming [FILE] marker. Idempotent
 * and cheap to call every chunk — it no-ops once both format + name are known.
 */
export function syncFileBusyMeta(card, text) {
  if (!card || card._metaSet) return;
  const meta = parseFileMeta(text);
  if (!meta) return;
  setCardSub(card, [meta.format, meta.name].filter(Boolean));
  if (meta.format && meta.name) card._metaSet = true;
}

// LCS line diff → array of { t: 'same'|'add'|'rem', text }. Notes are small, so
// the O(n·m) table is fine. Used to show what an update actually changed.
export function diffLines(oldText = '', newText = '') {
  const a = String(oldText || '').split('\n');
  const b = String(newText || '').split('\n');
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ t: 'same', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'rem', text: a[i] }); i++; }
    else { out.push({ t: 'add', text: b[j] }); j++; }
  }
  while (i < n) out.push({ t: 'rem', text: a[i++] });
  while (j < m) out.push({ t: 'add', text: b[j++] });
  return out;
}

// HTML for a `.qmac-diff` block — only the changed (add/rem) lines, blank lines
// skipped. Returns '' when nothing changed. Text is escaped.
export function renderDiff(oldText, newText) {
  const rows = diffLines(oldText, newText).filter(r => r.t !== 'same' && r.text.trim() !== '');
  if (!rows.length) return '';
  const lines = rows.map(r =>
    `<div class="qmac-dl qmac-${r.t}"><span class="qmac-sg">${r.t === 'add' ? '+' : '−'}</span><span>${escHtml(r.text)}</span></div>`
  ).join('');
  return `<div class="qmac-diff">${lines}</div>`;
}

/** Set a button's label + optional leading icon (state changes: Saving…, Saved). */
export function setButton(btn, { label = '', icon = '', variant = null } = {}) {
  if (!btn) return;
  btn.innerHTML = (icon || '') + (icon && label ? ' ' : '') + escHtml(label);
  if (variant) btn.classList.add('qmac-' + variant);
}
