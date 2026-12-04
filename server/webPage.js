'use strict';


const { webPages, BlockedUrlError } = require('./safeFetch');
const { _htmlText } = require('./integrations/officeText');

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CHARS = 20_000;
const MAX_PAGES_PER_TURN = 3;
const USER_AGENT = 'Mozilla/5.0 (compatible; QuickMind/1.0)';
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const TEXT_TYPES = new Set(['text/plain']);

const MESSAGES = {
  not_from_user: 'That link is not in what the user gave (their message, an attached file or their screen), so it was not opened. Only links the user supplied can be read.',
  blocked: 'That address cannot be reached from QuickMind.',
  timeout: 'The page took too long to answer.',
  too_large: 'The page is too large to read.',
  not_text: 'That link is not a web page QuickMind can read (only HTML and plain text pages).',
  empty: 'The page has no readable text; it may need a browser to show its content.',
  failed: 'The page could not be read.',
};

class WebPageError extends Error {
  constructor(code, detail) {
    super(detail ? `${MESSAGES[code] || MESSAGES.failed} (${detail})` : (MESSAGES[code] || MESSAGES.failed));
    this.name = 'WebPageError';
    this.code = code;
  }
}

const LINK_RE = /https?:\/\/[^\s<>"'`\]\\{}|^]+/gi;

function _trimLink(raw) {
  let u = String(raw).replace(/[.,;:!?*]+$/, '');
  while (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) u = u.slice(0, -1).replace(/[.,;:!?*]+$/, '');
  return u;
}

function normalizeLink(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    u.hash = '';
    return u.href;
  } catch { return null; }
}

function linksIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(LINK_RE)) {
    const n = normalizeLink(_trimLink(m[0]));
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function userText({ command, screenText, fileText, history } = {}) {
  const parts = [command, screenText, fileText];
  for (const m of Array.isArray(history) ? history : []) {
    if (m && m.role === 'user' && typeof m.content === 'string') parts.push(m.content);
  }
  return parts.filter((p) => typeof p === 'string' && p.trim()).join('\n');
}

function isUserLink(url, allowedText) {
  const n = normalizeLink(url);
  return !!n && linksIn(allowedText).includes(n);
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', laquo: '«', raquo: '»', euro: '€' };

function _entities(s) {
  return String(s)
    .replace(/&#(\d{1,7});/g, (m, n) => { const c = Number(n); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => { const c = parseInt(h, 16); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m; })
    .replace(/&([a-z]+);/gi, (m, n) => (Object.prototype.hasOwnProperty.call(NAMED, n.toLowerCase()) ? NAMED[n.toLowerCase()] : m));
}

function htmlToText(html) {
  const src = String(html || '');
  const t = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(src);
  const title = t ? _entities(t[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const body = src
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|nav|footer|iframe|object|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/(section|article|header|main|aside|figure|figcaption|dt|dd|pre|tbody|thead)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t');
  const text = _entities(_htmlText(body)).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text };
}

function _mime(contentType) {
  return String(contentType || '').split(';')[0].trim().toLowerCase();
}

function _charset(contentType, head) {
  const m = /charset\s*=\s*["']?([\w.:-]+)/i.exec(String(contentType || ''))
    || /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head || '');
  return m ? m[1].toLowerCase() : 'utf-8';
}

function _decode(buf, contentType) {
  const head = Buffer.from(buf.subarray(0, 2048)).toString('latin1');
  try { return new TextDecoder(_charset(contentType, head)).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

async function _readCapped(res, maxBytes) {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new WebPageError('too_large');
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new WebPageError('too_large');
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { }
      throw new WebPageError('too_large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

function _cut(text, maxChars) {
  if (text.length <= maxChars) return { text, cut: false };
  return { text: `${text.slice(0, maxChars)}\n… (cut: the first ${maxChars.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters of the page)`, cut: true };
}

async function readWebPage(url, { allowedText = '', fetchImpl = webPages.safeFetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, maxChars = MAX_CHARS } = {}) {
  const link = normalizeLink(url);
  if (!link || !isUserLink(link, allowedText)) throw new WebPageError('not_from_user');
  const signal = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetchImpl(link, {
      method: 'GET',
      signal,
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9' },
    });
  } catch (e) {
    if (e instanceof WebPageError) throw e;
    if (e instanceof BlockedUrlError || (e && e.cause instanceof BlockedUrlError)) throw new WebPageError('blocked');
    if (signal.aborted || (e && (e.name === 'TimeoutError' || e.name === 'AbortError'))) throw new WebPageError('timeout');
    throw new WebPageError('failed');
  }
  try {
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { }
      throw new WebPageError('failed', `HTTP ${res.status}`);
    }
    const type = res.headers.get('content-type');
    const mime = _mime(type);
    const html = HTML_TYPES.has(mime);
    if (!html && !TEXT_TYPES.has(mime)) {
      try { await res.body?.cancel(); } catch { }
      throw new WebPageError('not_text', mime || 'no type');
    }
    const raw = _decode(await _readCapped(res, maxBytes), type);
    const page = html ? htmlToText(raw) : { title: '', text: raw.replace(/\r\n?/g, '\n').trim() };
    if (!page.text) throw new WebPageError('empty');
    const { text, cut } = _cut(page.text, maxChars);
    return { url: link, title: page.title, text, chars: page.text.length, cut };
  } catch (e) {
    if (e instanceof WebPageError) throw e;
    if (signal.aborted || (e && (e.name === 'TimeoutError' || e.name === 'AbortError'))) throw new WebPageError('timeout');
    throw new WebPageError('failed');
  }
}

function unreadNote(url, reason) {
  const link = String(normalizeLink(url) || '').replace(/[\r\n]+/g, ' ').slice(0, 500);
  const why = String(reason || MESSAGES.failed).replace(/[\r\n]+/g, ' ').trim().slice(0, 300).replace(/([^.!?)])$/, '$1.');
  return `Web page ${link}: the page could not be read: ${why} Its text is not available to you. `
    + 'Tell the user in one sentence that the page could not be opened (it may need a sign-in, or the site may refuse automated readers), '
    + 'then answer as well as you can from the link itself, the rest of your context and your general knowledge, saying which parts are not from the page.';
}

module.exports = {
  readWebPage, unreadNote, linksIn, isUserLink, userText, htmlToText, normalizeLink, WebPageError,
  TIMEOUT_MS, MAX_BYTES, MAX_CHARS, MAX_PAGES_PER_TURN,
};
