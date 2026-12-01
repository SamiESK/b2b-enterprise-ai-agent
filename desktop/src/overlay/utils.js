/* ══ UTILS ══ */
export const $ = id => document.getElementById(id);
export const esc = s => { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; };
export const escA = s => (s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const ago = ts => { const d = Date.now() - ts, m = Math.floor(d / 60000); if (m < 1) return 'now'; if (m < 60) return m + 'm'; const h = Math.floor(m / 60); if (h < 24) return h + 'h'; return Math.floor(h / 24) + 'd'; };

// Flatten markdown to plain text for list previews/titles — never show raw "##",
// "**", links, or JSON-escaped "\n" in the chat history or home feed.
export function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')             // fenced code blocks
    .replace(/`([^`]+)`/g, '$1')                 // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')       // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')     // links → label
    .replace(/#{1,6}\s+/g, '')                   // headings (incl. inline "### ")
    .replace(/\*\*\*|\*\*|~~/g, '')              // bold / strikethrough markers
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1$2') // *italic*
    .replace(/(^|[^\w_])_([^_\n]+)_(?=[^\w_]|$)/g, '$1$2')   // _italic_ (keeps snake_case)
    .replace(/^\s{0,3}>\s?/gm, '')               // blockquotes
    .replace(/^\s*[-*+]\s+/gm, '')               // bullet markers
    .replace(/^\s*\d+\.\s+/gm, '')               // ordered-list markers
    .replace(/\\[nt]/g, ' ')                     // literal "\n"/"\t" from JSON-escaped bodies
    .replace(/\r?\n+/g, ' ')                     // real newlines → space
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Action blocks ([NOTE_*]/[REMINDER]/[FILE]/[TASK*]) the model embeds in replies carry raw
// JSON that must never surface verbatim. Replace each with its human-readable
// content (note body/title, reminder title, filename) so the preview is useful
// instead of blank when a message is nothing but an action block.
function _humanizeActionBlocks(text) {
  const pick = (json, ...keys) => { try { const o = JSON.parse(json); for (const k of keys) if (o[k]) return String(o[k]); } catch {} return ''; };
  return String(text)
    .replace(/\[NOTE_(?:CREATE|UPDATE)\]([\s\S]*?)\[\/NOTE_(?:CREATE|UPDATE)\]/g, (_, j) => ' ' + pick(j, 'body', 'title') + ' ')
    .replace(/\[NOTE_DELETE\][\s\S]*?\[\/NOTE_DELETE\]/g, ' ')
    .replace(/\[REMINDER\]([\s\S]*?)\[\/REMINDER\]/g, (_, j) => ' ' + pick(j, 'title') + ' ')
    .replace(/\[FILE\]([\s\S]*?)\[\/FILE\]/g, (_, j) => ' ' + pick(j, 'filename') + ' ')
    .replace(/\[TASK\]([\s\S]*?)\[\/TASK\]/g, (_, j) => ' ' + pick(j, 'title') + ' ')
    .replace(/\[TASK_(STOP|UPDATE)\][\s\S]*?\[\/TASK_\1\]/g, ' ');
}

// Clean stored assistant/note content into a human-readable one-line preview:
// humanize action blocks (drop a truncated/unclosed one) then flatten markdown.
export function cleanPreview(text) {
  if (!text) return '';
  let t = _humanizeActionBlocks(text)
    // A truncated/unclosed block (stored content cut mid-JSON) — drop from the marker.
    .replace(/\[(?:\/?FILE|\/?REMINDER|\/?NOTE_(?:CREATE|UPDATE|DELETE)|\/?TASK(?:_STOP|_UPDATE)?)\][\s\S]*$/, ' ');
  return stripMarkdown(t);
}

/* Toasts (design: ltoast) — icon tile + title (+ optional sub line) */
const TOAST_SVG = {
  ok:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
};
const _toastTimers = {};
function _showToast(id, kind, msg, sub, ms) {
  const t = $(id);
  if (!t) return;
  t.innerHTML = `<div class="l-tile ${kind}">${TOAST_SVG[kind]}</div><div class="ltext"><div class="ltitle">${esc(msg)}</div>${sub ? `<div class="lsub">${esc(sub)}</div>` : ''}</div>`;
  t.classList.add('show');
  clearTimeout(_toastTimers[id]);
  _toastTimers[id] = setTimeout(() => t.classList.remove('show'), ms);
}
/**
 * Take a row out of a list smoothly: it fades as its height closes, so the
 * rows below glide up instead of jumping. Resolves once it is gone (at once
 * under reduced motion). The list can re-render after.
 */
export function collapseOut(el, ms = 180) {
  return new Promise((resolve) => {
    if (!el || !el.isConnected) { resolve(); return; }
    let reduce = false;
    try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* motion stays on */ }
    if (reduce) { el.remove(); resolve(); return; }
    el.style.height = `${el.getBoundingClientRect().height}px`;
    el.style.overflow = 'hidden';
    el.style.transition = `height ${ms}ms ease, opacity ${ms}ms ease, padding ${ms}ms ease, margin ${ms}ms ease`;
    void el.offsetHeight;   // the starting height, committed before it changes
    Object.assign(el.style, { height: '0px', opacity: '0', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px' });
    let done = false;
    const end = () => { if (done) return; done = true; el.remove(); resolve(); };
    el.addEventListener('transitionend', (e) => { if (e.propertyName === 'height') end(); });
    setTimeout(end, ms + 80);   // a transition that never reports must not strand the list
  });
}

/** A name for a toast's line: one line's worth, cut with an ellipsis. */
export function toastName(s, max = 60) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export function showErr(msg, sub) { _showToast('errToast', 'err', msg, sub, 4500); }
export function showOk(msg, sub)  { _showToast('okToast',  'ok',  msg, sub, 2500); }
