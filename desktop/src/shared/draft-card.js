/* ══ THE DRAFT CARD (ADR 0039) ══
 * The part of a reply that is sent or pasted (an email, a message), drawn as
 * the card the user put together from the designs on 2026-11-04 ("a
 * combination of 2, 3 and 5"):
 *
 *   2  it looks like the message about to go out: who it is to (the name in
 *      its greeting), the message, then Copy;
 *   3  it says what happened: when the strip's automatic paste of the reply
 *      lands, its foot turns green ("Pasted into Gmail · just now");
 *   5  versions to choose from are ONE card with a switch, and Copy takes the
 *      one showing.
 *
 * A card never pastes (2026-11-04, from the user, after one offered "Paste
 * into Claude", the app that happened to be behind the strip: "remove that
 * paste to claude button and logic. its gonna cause issues and i dont want it
 * anymore"). The reply's own automatic paste (its PASTE flag, into the app the
 * command came from) is not the card's, and is unchanged.
 *
 * shared/markdown.js draws it as a string, in the strip and the main window
 * alike. One document listener answers every card, because cards are drawn
 * again as a reply streams and when the strip reopens; what the automatic
 * paste sent is remembered by its text, so a card drawn again still says so.
 *
 * A NEW email (2026-11-04, from the user: "it should be a Send via Gmail, and
 * a drop down … to Open in Mail. And when i clicked on Send via Gmail, it
 * would open a compose email tab … with the subject body etc. left for me to
 * add the recipient"). Its draft starts with "Subject: …" (drafts.js
 * splitSubject; the model writes one only for a new email), so its card shows
 * the subject as a field and opens the email ready to send, To left empty:
 * Gmail's compose page, or from the ▾ the computer's own mail app. A reply
 * inside an open thread, or a chat message, has no subject: Copy alone.
 */

import { splitSubject } from './drafts.js';

const _esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const _SVG = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const ICON = {
  copy: `<svg class="i-main" ${_SVG} stroke-width="1.9"><rect x="9" y="9" width="12" height="12" rx="2.5"></rect><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"></path></svg>`,
  check: `<svg class="i-check" ${_SVG} stroke-width="2.6"><path d="M20 6 9 17l-5-5"></path></svg>`,
  tick: `<svg ${_SVG} stroke-width="3.4"><path d="M20 6 9 17l-5-5"></path></svg>`,
  pen: `<svg ${_SVG} stroke-width="1.9"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`,
  // Gmail's own mark, in its colours, on what opens Gmail.
  gmail: '<svg class="i-gmail" viewBox="52 42 88 66" aria-hidden="true"><path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6"></path><path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15"></path><path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2"></path><path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92"></path><path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2"></path></svg>',
  plane: `<svg ${_SVG} stroke-width="1.9"><path d="M22 2 11 13"></path><path d="M22 2 15 22l-4-9-9-4Z"></path></svg>`,
  chevron: `<svg ${_SVG} stroke-width="2.2"><path d="m6 9 6 6 6-6"></path></svg>`,
};

/* ── A new email: the link that opens it, ready to send ──
 * Gmail's compose page, or the computer's own mail app (mailto:), with the
 * subject and the message filled in and To left for the person: the draft
 * names who it is to, not their address. */
const _WINDOWS = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '');
// Electron hands Windows no link past 2,048 characters, and a mail app there
// takes no more. Past the line the message goes on the clipboard and the link
// carries the subject alone. A Mac's browser and Mail take far longer links.
export const LINK_MAX = _WINDOWS ? 2000 : 8000;

/** Gmail's compose page, subject and message filled in, To empty. */
export function gmailComposeUrl(subject, body) {
  return 'https://mail.google.com/mail/?view=cm&fs=1'
    + (subject ? `&su=${encodeURIComponent(subject)}` : '')
    + (body ? `&body=${encodeURIComponent(body)}` : '');
}

/** A new message in the computer's own mail app: no address, CRLF line ends. */
export function mailtoUrl(subject, body) {
  const q = [];
  if (subject) q.push(`subject=${encodeURIComponent(subject)}`);
  if (body) q.push(`body=${encodeURIComponent(String(body).replace(/\r?\n/g, '\r\n'))}`);
  return `mailto:${q.length ? `?${q.join('&')}` : ''}`;
}

/** The message as a mail app shows it: plain text. The card draws markdown's
 * bold and links; Gmail and Mail would show the asterisks and brackets. */
export function plainMessage(text) {
  return String(text || '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, url) => (label === url ? url : `${label} (${url})`))
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
    .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,;:!?]|$)/gm, '$1$2')
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^```[^\n]*\n?/gm, '');
}

/** How an email goes out (`how`: 'gmail' or 'mail'): the link to open, its
 * message as plain text, and whether that message had to go on the clipboard
 * because the whole of it would not fit in a link. */
export function emailLink(how, subject, body, max = LINK_MAX) {
  const build = how === 'mail' ? mailtoUrl : gmailComposeUrl;
  const message = plainMessage(body);
  const url = build(subject, message);
  if (url.length <= max) return { url, message, messageCopied: false };
  return { url: build(subject, ''), message, messageCopied: true };
}

/* ── Who it is to: the name its greeting uses ──
 * "Hi ReelHunter," → ReelHunter. Only a short first line that is a greeting
 * and a name: "Hi Sam, thanks for…" is a sentence, "Hey team," names nobody.
 * A label for the card, never a decision about what the reply means. */
const _GREETING = /^(?:hi|hello|hey|hiya|dear|greetings|good (?:morning|afternoon|evening))[ ,]+(.+?)[,!:]?$/i;
const _NOT_A_NAME = /^(?:there|all|everyone|everybody|team|folks|guys|y'all|both|you)$/i;
export function draftRecipient(text) {
  const first = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  if (!first || first.length > 48) return '';
  const m = first.match(_GREETING);
  if (!m) return '';
  const name = m[1].replace(/[*_`]/g, '').trim();
  if (!name || _NOT_A_NAME.test(name) || /[.?!;]$/.test(name) || name.split(/\s+/).length > 4) return '';
  return name;
}

/* ── Where a paste went: the app behind the strip, by the name its window gives ──
 * Only the green "Pasted into Gmail" after the automatic paste says it. A tab's
 * site, or a window's app, comes last in its title: "Inbox (3) - you@x.com -
 * Gmail", "(3) Feed | LinkedIn", "Report - Word". A title with no such part
 * names a page, not a place, so the app's own name stands. */
const _BROWSER = /^(?:google chrome|chrome|chromium|safari|microsoft edge|edge|firefox|mozilla firefox|brave|brave browser|arc|opera|vivaldi)$/i;
export function pasteTargetLabel(app) {
  if (!app) return '';
  const title = String(app.displayName || app.title || '').trim();
  const name = String(app.appName || app.name || '').trim();
  const parts = title.split(/\s+[-–—|]\s+/).map((s) => s.trim()).filter(Boolean);
  while (parts.length > 1 && _BROWSER.test(parts[parts.length - 1])) parts.pop();
  if (parts.length > 1 && parts[parts.length - 1].length <= 24) return parts[parts.length - 1];
  const own = name || title;
  return own.length <= 24 ? own : '';
}

/* ── Versions: a label line before each ──
 * "Formal:", "**Casual:**", "Option 1 (formal):". Up to three words, no
 * sentence: "Here are two ways to say it:" introduces, it does not label. */
function _asLabel(line) {
  let t = String(line || '').trim();
  if (!/:\s*(?:\*\*|__)?\s*$/.test(t)) return null;
  t = t.replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/[*_`#>]/g, '').replace(/:\s*$/, '').trim();
  if (!t || t.length > 24 || /[.!?]/.test(t)) return null;
  if (t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length > 3) return null;
  return t;
}
const _onlyLabel = (text) => (String(text || '').trim().includes('\n') ? null : _asLabel(text));
function _trailingLabel(text) {
  const s = String(text || '').replace(/\s+$/, '');
  const i = s.lastIndexOf('\n');
  const label = _asLabel(s.slice(i + 1));
  return label ? { label, rest: s.slice(0, i + 1) } : null;
}

// Drafts with nothing but a label between them are versions of one message:
// one card. A sentence between them, or a draft still being written, keeps
// them apart (they fold together once the reply is whole).
function _layout(parts) {
  const items = [];
  for (const p of parts) {
    if (p.kind !== 'draft') { items.push({ kind: 'text', text: p.text }); continue; }
    const last = items[items.length - 1];
    const before = items[items.length - 2];
    if (p.closed && last && last.kind === 'card' && last.closed) {
      last.drafts.push({ text: p.text, label: '' });
      continue;
    }
    if (p.closed && last && last.kind === 'text' && before && before.kind === 'card' && before.closed) {
      const label = _onlyLabel(last.text);
      if (label !== null) { items.pop(); before.drafts.push({ text: p.text, label }); continue; }
    }
    const card = { kind: 'card', closed: !!p.closed, drafts: [{ text: p.text, label: '' }], lead: null };
    if (last && last.kind === 'text') {
      const t = _trailingLabel(last.text);
      if (t) card.lead = { item: last, label: t.label, rest: t.rest };
    }
    items.push(card);
  }
  // The label line before the first of several versions belongs to the switch;
  // before a lone draft ("Here it is:") it stays where it was written.
  for (const it of items) {
    if (it.kind !== 'card') continue;
    if (it.lead && it.drafts.length > 1) { it.drafts[0].label = it.lead.label; it.lead.item.text = it.lead.rest; }
    it.lead = null;
  }
  return items;
}

/* ── State that outlives a drawing of the card ── */
const _pasted = new Map(); // draft text → { label, at }: what the automatic paste sent, and where
let _target = '';          // the app behind the strip, by name: where this reply's paste would go
let _pending = null;       // the automatic paste main has not answered yet

// Only the strip pastes a reply by itself (into the app it was opened over),
// so only its cards can turn green. The main window has nothing behind it.
function _autoPastes() {
  try { return typeof window !== 'undefined' && !!window.stripAPI && typeof window.stripAPI.replaceSelection === 'function'; } catch { return false; }
}
const _statusText = (info) => (info && info.label ? `Pasted into ${info.label}` : 'Pasted');
function _when(at) {
  const s = Math.max(0, (Date.now() - (at || 0)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  try { return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
}

// Send via Gmail, and the ▾ that offers the computer's own mail app.
const _sendHtml = () => '<span class="qm-draft-send">'
  + `<button type="button" class="qm-draft-gmail" title="Open it in Gmail, ready to send: you add who it goes to">${ICON.gmail}<span>Send via Gmail</span></button>`
  + `<button type="button" class="qm-draft-more" aria-label="More ways to send it" title="More ways to send it" aria-haspopup="menu" aria-expanded="false">${ICON.chevron}</button>`
  + '</span>';

function _cardHtml(card, renderBody) {
  const n = card.drafts.length;
  const labels = n > 1 && card.drafts.every((d) => d.label)
    ? card.drafts.map((d) => d.label)
    : card.drafts.map((_, i) => `Version ${i + 1}`);
  // A new email: its subject comes off the top of the message, and it is sent
  // (Send via Gmail). What Copy takes is the message alone.
  const mails = card.drafts.map((d) => splitSubject(d.text));
  const email = mails.some((m) => m.subject);
  // Only a lone draft is ever pasted by itself (versions never are), and a new
  // email keeps its buttons whatever a paste did: those cards can turn green.
  const confirms = _autoPastes() && !email && n === 1;
  const info = confirms ? (_pasted.get(mails[0].body) || null) : null;
  const to = draftRecipient(mails[0].body);
  const cls = `qm-draft${n > 1 ? ' has-versions' : ''}${email ? ' is-email' : ''}${info ? ' is-pasted' : ''}`;

  let h = `<div class="${cls}" data-draft="${_esc(mails[0].body)}" data-active="0">`;
  h += '<div class="qm-draft-head">'
    + (to
      ? `<span class="qm-draft-avatar" aria-hidden="true">${_esc(to.charAt(0).toUpperCase())}</span>`
      : `<span class="qm-draft-avatar anon" aria-hidden="true">${ICON.pen}</span>`)
    + `<span class="qm-draft-who"><span class="qm-draft-to">${to ? `To ${_esc(to)}` : 'Draft'}</span></span>`
    + '</div>';
  if (n > 1) {
    h += '<div class="qm-draft-switch"><span class="qm-draft-tabs">'
      + labels.map((l, i) => `<button type="button" class="qm-draft-tab${i === 0 ? ' on' : ''}" data-v="${i}" aria-pressed="${i === 0}">${_esc(l)}</button>`).join('')
      + `</span><span class="qm-draft-note">${n} versions</span></div>`;
  }
  if (email) {
    h += `<div class="qm-draft-subject"${mails[0].subject ? '' : ' hidden'}>`
      + '<span class="qm-draft-subject-k">Subject:</span>'
      + `<span class="qm-draft-subject-v">${_esc(mails[0].subject)}</span></div>`;
  }
  h += mails.map((m, i) => `<div class="qm-draft-body" data-v="${i}" data-draft="${_esc(m.body)}"${email ? ` data-subject="${_esc(m.subject)}"` : ''}${i === 0 ? '' : ' hidden'}>${renderBody(m.body)}</div>`).join('');
  h += '<div class="qm-draft-foot"><div class="qm-draft-ready">'
    + `<button type="button" class="qm-draft-copy" title="Copy only this message">${ICON.copy}<span>Copy</span></button>`
    + (email ? _sendHtml() : '')
    + '</div>';
  if (confirms) {
    h += '<div class="qm-draft-done">'
      + `<span class="qm-draft-status"><span class="qm-draft-tick" aria-hidden="true">${ICON.tick}</span>`
      + `<span class="qm-draft-status-text">${_esc(_statusText(info))}</span>`
      + `<span class="qm-draft-when">${info ? `· ${_esc(_when(info.at))}` : ''}</span></span>`
      + '<span class="qm-draft-done-actions">'
      + `<button type="button" class="qm-draft-copy qm-draft-icon" aria-label="Copy" title="Copy">${ICON.copy}${ICON.check}</button>`
      + '</span></div>';
  }
  return h + '</div></div>';
}

/** A reply that holds drafts, as HTML: its text through `renderBlock`, each
 * card's messages through `renderBody` (shared/markdown.js passes both). */
export function draftCardsHtml(parts, renderBlock, renderBody) {
  // The blank lines around a card are its margin's to space, not a <br> each.
  const edges = (t) => String(t || '').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
  return _layout(parts).map((it) => {
    if (it.kind === 'card') return _cardHtml(it, renderBody);
    const t = edges(it.text);
    return t.trim() ? renderBlock(t) : '';
  }).join('');
}

/* ── A drawn card's state, from its attributes ── */
function _apply(card) {
  const bodies = [...card.querySelectorAll('.qm-draft-body')];
  if (!bodies.length) return;
  const active = Math.max(0, Math.min(bodies.length - 1, parseInt(card.getAttribute('data-active'), 10) || 0));
  bodies.forEach((b, i) => { b.hidden = i !== active; });
  card.setAttribute('data-draft', bodies[active].getAttribute('data-draft') || '');
  card.querySelectorAll('.qm-draft-tab').forEach((t, i) => { t.classList.toggle('on', i === active); t.setAttribute('aria-pressed', String(i === active)); });
  const subject = card.querySelector('.qm-draft-subject');
  if (subject) {
    const s = bodies[active].getAttribute('data-subject') || '';
    subject.hidden = !s;
    const v = subject.querySelector('.qm-draft-subject-v');
    if (v) v.textContent = s;
  }
  // What the automatic paste did, on the cards that can say it (_cardHtml):
  // said again, its "· just now" moving on.
  const info = card.querySelector('.qm-draft-done') ? _pasted.get(card.getAttribute('data-draft')) : null;
  card.classList.toggle('is-pasted', !!info);
  if (!info) return;
  const status = card.querySelector('.qm-draft-status-text');
  if (status) status.textContent = _statusText(info);
  const when = card.querySelector('.qm-draft-when');
  if (when) when.textContent = `· ${_when(info.at)}`;
}

/** Where this reply's automatic paste would go, by name ("Gmail"): the app
 * behind the strip, which the strip sets as it changes. Only the green "Pasted
 * into Gmail" ever says it: no card offers to paste. */
export function setDraftTarget(label) { _target = String(label || '').trim(); }
export function draftTarget() { return _target; }

/** Copy a draft through the app's clipboard. */
export function copyDraftText(text) {
  if (!text) return;
  try {
    if (window.stripAPI && window.stripAPI.copyToClipboard) return window.stripAPI.copyToClipboard(text);
    if (window.electronAPI && window.electronAPI.copyToClipboard) return window.electronAPI.copyToClipboard(text);
  } catch { /* fall through to the page's own clipboard */ }
  try { navigator.clipboard.writeText(text).catch(() => {}); } catch { /* nothing to copy with */ }
}

// A button says what happened for a moment ("Copied", or a tick), then goes back.
function _flash(btn, said, ms = 1500) {
  clearTimeout(btn._qmFlash);
  btn.classList.add('done');
  const label = said ? btn.querySelector('span') : null;
  if (label) {
    if (!btn.hasAttribute('data-name')) btn.setAttribute('data-name', label.textContent);
    label.textContent = said;
  }
  btn._qmFlash = setTimeout(() => {
    btn.classList.remove('done');
    if (label) { label.textContent = btn.getAttribute('data-name') || label.textContent; btn.removeAttribute('data-name'); }
    const card = btn.closest('.qm-draft');
    if (card) _apply(card);
  }, ms);
}

/* ── Sending a new email ── */
function _openExternal(url) {
  try {
    if (window.stripAPI && window.stripAPI.openExternalUrl) return window.stripAPI.openExternalUrl(url);
    if (window.electronAPI && window.electronAPI.openExternalUrl) return window.electronAPI.openExternalUrl(url);
  } catch { /* fall through to the page */ }
  try { window.open(url, '_blank'); } catch { /* nowhere to open it */ }
  return undefined;
}

// The version showing: its subject and message are the ones that go.
function _activeBody(card) {
  const bodies = card.querySelectorAll('.qm-draft-body');
  return bodies[parseInt(card.getAttribute('data-active'), 10) || 0] || bodies[0] || null;
}

// Open the email ready to send ('gmail' or 'mail'). A message too long for a
// link goes on the clipboard instead, and the button says so, longer.
function _sendEmail(card, how) {
  const body = _activeBody(card);
  if (!body) return;
  const { url, message, messageCopied } = emailLink(how, body.getAttribute('data-subject') || '', body.getAttribute('data-draft') || '');
  if (messageCopied) copyDraftText(message);
  _openExternal(url);
  const main = card.querySelector('.qm-draft-gmail');
  if (main) {
    _flash(main, messageCopied ? 'Message copied: paste it in' : (how === 'mail' ? 'Opened in Mail' : 'Opened in Gmail'), messageCopied ? 4000 : 1800);
  }
}

// The ▾'s menu hangs from the page, not the card: the card's rounded clip and
// the thread's scroll would cut it off. Anything that moves the page closes it.
let _menu = null; // { el, card, btn }
function _closeMenu() {
  if (!_menu) return;
  try { _menu.el.remove(); } catch { /* already gone */ }
  try { _menu.btn.setAttribute('aria-expanded', 'false'); } catch { /* card drawn again */ }
  _menu = null;
}
function _openMenu(card, btn) {
  if (_menu && _menu.btn === btn) { _closeMenu(); return; }   // the ▾ again closes it
  _closeMenu();
  const el = document.createElement('div');
  el.className = 'qm-draft-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = `<button type="button" role="menuitem" class="qm-draft-menu-item" data-send="gmail">${ICON.gmail}<span>Send via Gmail</span></button>`
    + `<button type="button" role="menuitem" class="qm-draft-menu-item" data-send="mail">${ICON.plane}<span>Open in Mail</span></button>`;
  document.body.appendChild(el);
  // Under the ▾, right edges together; above it when the window has no room below.
  const r = btn.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const below = r.bottom + 6 + h <= window.innerHeight - 8;
  el.style.top = `${Math.round(below ? r.bottom + 6 : Math.max(8, r.top - 6 - h))}px`;
  el.style.left = `${Math.round(Math.max(8, Math.min(r.right - w, window.innerWidth - 8 - w)))}px`;
  if (!below) el.classList.add('up');
  btn.setAttribute('aria-expanded', 'true');
  _menu = { el, card, btn };
}

/** The strip's automatic paste of a draft at the end of a reply (its PASTE
 * flag): when main says it landed, that card turns green. `label` is where it
 * goes (the command's app). */
export function expectDraftPaste(text, label) {
  if (!text) return;
  if (_pending) clearTimeout(_pending.timer);
  const p = { text, label: String(label || '') };
  // No answer in 8 s: let it go, claiming nothing.
  p.timer = setTimeout(() => { if (_pending === p) _pending = null; }, 8000);
  _pending = p;
}

/** Main's answer to that paste (strip-paste-result). Pasted: the draft's card
 * turns green and stays so. Not pasted: the card stays as it was (main left
 * the text on the clipboard, and the reply's own label says so). */
export function draftPasteResult({ pasted } = {}) {
  const p = _pending;
  if (!p) return;
  _pending = null;
  clearTimeout(p.timer);
  if (!pasted) return;
  _pasted.set(p.text, { label: p.label, at: Date.now() });
  if (typeof document !== 'undefined') document.querySelectorAll('.qm-draft').forEach(_apply);
}

// One listener for every card: the switch, Copy, and a new email's Send via
// Gmail, its ▾ and the menu's two ways to send.
if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window.__qmDraftCardWired) {
  window.__qmDraftCardWired = true;
  document.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target : null;
    if (_menu) {
      const item = t ? t.closest('.qm-draft-menu-item') : null;
      if (item && _menu.el.contains(item)) {
        e.preventDefault();
        e.stopPropagation();
        const { card } = _menu;
        _closeMenu();
        _sendEmail(card, item.getAttribute('data-send') === 'mail' ? 'mail' : 'gmail');
        return;
      }
      // Anywhere else closes it (the ▾ itself toggles it, below).
      if (!t || t.closest('.qm-draft-more') !== _menu.btn) _closeMenu();
    }
    const btn = t ? t.closest('.qm-draft-tab, .qm-draft-copy, .qm-draft-gmail, .qm-draft-more') : null;
    const card = btn ? btn.closest('.qm-draft') : null;
    if (!card) return;
    e.preventDefault();
    e.stopPropagation();
    if (btn.classList.contains('qm-draft-more')) { _openMenu(card, btn); return; }
    if (btn.classList.contains('qm-draft-gmail')) { _sendEmail(card, 'gmail'); return; }
    if (btn.classList.contains('qm-draft-tab')) {
      card.setAttribute('data-active', btn.getAttribute('data-v') || '0');
      _apply(card);
      return;
    }
    copyDraftText(card.getAttribute('data-draft') || '');
    _flash(btn, btn.classList.contains('qm-draft-icon') ? '' : 'Copied');
  }, true);
  // Escape closes the menu, and only the menu; a scroll, a resize or the
  // window losing focus closes it too.
  document.addEventListener('keydown', (e) => {
    if (_menu && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _closeMenu(); }
  }, true);
  window.addEventListener('scroll', () => _closeMenu(), true);
  window.addEventListener('resize', () => _closeMenu());
  window.addEventListener('blur', () => _closeMenu());
}
