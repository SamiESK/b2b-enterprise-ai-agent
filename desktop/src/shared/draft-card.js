
import { splitSubject } from './drafts.js';

const _esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const _SVG = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const ICON = {
  copy: `<svg class="i-main" ${_SVG} stroke-width="1.9"><rect x="9" y="9" width="12" height="12" rx="2.5"></rect><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"></path></svg>`,
  check: `<svg class="i-check" ${_SVG} stroke-width="2.6"><path d="M20 6 9 17l-5-5"></path></svg>`,
  tick: `<svg ${_SVG} stroke-width="3.4"><path d="M20 6 9 17l-5-5"></path></svg>`,
  pen: `<svg ${_SVG} stroke-width="1.9"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`,
  gmail: '<svg class="i-gmail" viewBox="52 42 88 66" aria-hidden="true"><path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6"></path><path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15"></path><path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2"></path><path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92"></path><path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2"></path></svg>',
  plane: `<svg ${_SVG} stroke-width="1.9"><path d="M22 2 11 13"></path><path d="M22 2 15 22l-4-9-9-4Z"></path></svg>`,
  chevron: `<svg ${_SVG} stroke-width="2.2"><path d="m6 9 6 6 6-6"></path></svg>`,
};

const _WINDOWS = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '');
export const LINK_MAX = _WINDOWS ? 2000 : 8000;

export function gmailComposeUrl(subject, body) {
  return 'https://mail.google.com/mail/?view=cm&fs=1'
    + (subject ? `&su=${encodeURIComponent(subject)}` : '')
    + (body ? `&body=${encodeURIComponent(body)}` : '');
}

export function mailtoUrl(subject, body) {
  const q = [];
  if (subject) q.push(`subject=${encodeURIComponent(subject)}`);
  if (body) q.push(`body=${encodeURIComponent(String(body).replace(/\r?\n/g, '\r\n'))}`);
  return `mailto:${q.length ? `?${q.join('&')}` : ''}`;
}

export function plainMessage(text) {
  return String(text || '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, url) => (label === url ? url : `${label} (${url})`))
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
    .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,;:!?]|$)/gm, '$1$2')
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^```[^\n]*\n?/gm, '');
}

export function emailLink(how, subject, body, max = LINK_MAX) {
  const build = how === 'mail' ? mailtoUrl : gmailComposeUrl;
  const message = plainMessage(body);
  const url = build(subject, message);
  if (url.length <= max) return { url, message, messageCopied: false };
  return { url: build(subject, ''), message, messageCopied: true };
}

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
  for (const it of items) {
    if (it.kind !== 'card') continue;
    if (it.lead && it.drafts.length > 1) { it.drafts[0].label = it.lead.label; it.lead.item.text = it.lead.rest; }
    it.lead = null;
  }
  return items;
}

const _pasted = new Map();
let _target = '';
let _pending = null;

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

const _sendHtml = () => '<span class="qm-draft-send">'
  + `<button type="button" class="qm-draft-gmail" title="Opens Gmail's compose page in your browser with the subject and message filled in. Nothing is sent: you add who it goes to and send it there.">${ICON.gmail}<span>Open in Gmail</span></button>`
  + `<button type="button" class="qm-draft-more" aria-label="More ways to open it" title="More ways to open it" aria-haspopup="menu" aria-expanded="false">${ICON.chevron}</button>`
  + '</span>';

function _cardHtml(card, renderBody) {
  const n = card.drafts.length;
  const labels = n > 1 && card.drafts.every((d) => d.label)
    ? card.drafts.map((d) => d.label)
    : card.drafts.map((_, i) => `Version ${i + 1}`);
  const mails = card.drafts.map((d) => splitSubject(d.text));
  const email = mails.some((m) => m.subject);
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

export function draftCardsHtml(parts, renderBlock, renderBody) {
  const edges = (t) => String(t || '').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
  return _layout(parts).map((it) => {
    if (it.kind === 'card') return _cardHtml(it, renderBody);
    const t = edges(it.text);
    return t.trim() ? renderBlock(t) : '';
  }).join('');
}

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
  const info = card.querySelector('.qm-draft-done') ? _pasted.get(card.getAttribute('data-draft')) : null;
  card.classList.toggle('is-pasted', !!info);
  if (!info) return;
  const status = card.querySelector('.qm-draft-status-text');
  if (status) status.textContent = _statusText(info);
  const when = card.querySelector('.qm-draft-when');
  if (when) when.textContent = `· ${_when(info.at)}`;
}

export function setDraftTarget(label) { _target = String(label || '').trim(); }
export function draftTarget() { return _target; }

export function copyDraftText(text) {
  if (!text) return;
  try {
    if (window.stripAPI && window.stripAPI.copyToClipboard) return window.stripAPI.copyToClipboard(text);
    if (window.electronAPI && window.electronAPI.copyToClipboard) return window.electronAPI.copyToClipboard(text);
  } catch { }
  try { navigator.clipboard.writeText(text).catch(() => {}); } catch { }
}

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

function _openExternal(url) {
  try {
    if (window.stripAPI && window.stripAPI.openExternalUrl) return window.stripAPI.openExternalUrl(url);
    if (window.electronAPI && window.electronAPI.openExternalUrl) return window.electronAPI.openExternalUrl(url);
  } catch { }
  try { window.open(url, '_blank'); } catch { }
  return undefined;
}

function _activeBody(card) {
  const bodies = card.querySelectorAll('.qm-draft-body');
  return bodies[parseInt(card.getAttribute('data-active'), 10) || 0] || bodies[0] || null;
}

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

let _menu = null;
function _closeMenu() {
  if (!_menu) return;
  try { _menu.el.remove(); } catch { }
  try { _menu.btn.setAttribute('aria-expanded', 'false'); } catch { }
  _menu = null;
}
function _openMenu(card, btn) {
  if (_menu && _menu.btn === btn) { _closeMenu(); return; }
  _closeMenu();
  const el = document.createElement('div');
  el.className = 'qm-draft-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = `<button type="button" role="menuitem" class="qm-draft-menu-item" data-send="gmail">${ICON.gmail}<span>Open in Gmail</span></button>`
    + `<button type="button" role="menuitem" class="qm-draft-menu-item" data-send="mail">${ICON.plane}<span>Open in Mail</span></button>`;
  document.body.appendChild(el);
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

export function expectDraftPaste(text, label) {
  if (!text) return;
  if (_pending) clearTimeout(_pending.timer);
  const p = { text, label: String(label || '') };
  p.timer = setTimeout(() => { if (_pending === p) _pending = null; }, 8000);
  _pending = p;
}

export function draftPasteResult({ pasted } = {}) {
  const p = _pending;
  if (!p) return;
  _pending = null;
  clearTimeout(p.timer);
  if (!pasted) return;
  _pasted.set(p.text, { label: p.label, at: Date.now() });
  if (typeof document !== 'undefined') document.querySelectorAll('.qm-draft').forEach(_apply);
}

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
  document.addEventListener('keydown', (e) => {
    if (_menu && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _closeMenu(); }
  }, true);
  window.addEventListener('scroll', () => _closeMenu(), true);
  window.addEventListener('resize', () => _closeMenu());
  window.addEventListener('blur', () => _closeMenu());
}
