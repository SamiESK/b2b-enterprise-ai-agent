'use strict';


const { webPages, BlockedUrlError } = require('./safeFetch');
const { _htmlText, _zipEntries } = require('./integrations/officeText');

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CHARS = 20_000;
const MAX_PAGES_PER_TURN = 3;
const FILE_MAX_BYTES = 15 * 1024 * 1024;
const FILE_MAX_CHARS = 60_000;
const FILE_MAX_PAGES = 300;
const FILE_TIMEOUT_MS = 20_000;
const FILE_READ_MS = 30_000;
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_IMAGES_PER_TURN = 3;
const MIN_READ_MS = 1_000;
const FILE_READS_MAX = Math.max(1, parseInt(process.env.WEB_FILE_READS_MAX, 10) || 1);
const FILE_ACCEPT = 'text/html,application/xhtml+xml,text/plain;q=0.9,application/pdf;q=0.8,image/*;q=0.8,*/*;q=0.5';
const DOC_NAMES = { pdf: 'PDF', docx: 'Word document', pptx: 'PowerPoint deck', xlsx: 'Excel workbook' };
const IMAGE_NAMES = { png: 'PNG', jpeg: 'JPEG', gif: 'GIF', webp: 'WebP' };
const USER_AGENT = 'Mozilla/5.0 (compatible; QuickMind/1.0)';
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const TEXT_TYPES = new Set(['text/plain']);

const MESSAGES = {
  not_from_user: 'That link is not in what the user gave (their message, an attached file or their screen), so it was not opened. Only links the user supplied can be read.',
  blocked: 'That address cannot be reached from QuickMind.',
  timeout: 'The page took too long to answer.',
  too_large: 'The page is too large to read.',
  not_text: 'That link is not a web page QuickMind can read (only HTML and plain text pages).',
  not_readable: 'That link is not something QuickMind can read (web pages, PDF, Word, Excel and PowerPoint files, and PNG, JPEG, GIF and WebP images).',
  image_too_large: 'The image is too large to use (over 8 MB).',
  too_many_images: 'Only 3 linked images can be used in one answer.',
  file_unread: 'The file could not be read.',
  no_time: 'There was not enough time left in this answer to read the file.',
  busy: 'QuickMind is reading other linked files right now and could not start this one in time; the user can ask again in a moment.',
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

function _cut(text, maxChars, what = 'page') {
  if (text.length <= maxChars) return { text, cut: false };
  return { text: `${text.slice(0, maxChars)}\n… (cut: the first ${maxChars.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters of the ${what})`, cut: true };
}

function sniff(buf) {
  const b = buf || [];
  if (b.length < 12) return null;
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return { doc: 'pdf' };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { image: 'png', mime: 'image/png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { image: 'jpeg', mime: 'image/jpeg' };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { image: 'gif', mime: 'image/gif' };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { image: 'webp', mime: 'image/webp' };
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    let names;
    try { names = new Set(_zipEntries(Buffer.from(b.buffer, b.byteOffset, b.byteLength)).keys()); } catch { return null; }
    if ([...names].some((n) => /vbaProject\.bin$/i.test(n))) return null;
    if (names.has('word/document.xml')) return { doc: 'docx' };
    if (names.has('ppt/presentation.xml')) return { doc: 'pptx' };
    if (names.has('xl/workbook.xml')) return { doc: 'xlsx' };
  }
  return null;
}

function _locator(l) {
  if (!l) return '';
  if (l.page) return `Page ${l.page}`;
  if (l.slide) return `Slide ${l.slide}`;
  if (l.sheet) return `Sheet ${l.sheet}`;
  if (l.section) return String(l.section);
  return '';
}

const _reads = { running: 0, waiting: [] };

function _readSlot(untilMs) {
  if (_reads.running < FILE_READS_MAX) { _reads.running++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const w = { resolve };
    w.timer = setTimeout(() => {
      _reads.waiting.splice(_reads.waiting.indexOf(w), 1);
      reject(new WebPageError('busy'));
    }, Math.max(0, untilMs - Date.now()));
    _reads.waiting.push(w);
  });
}

function _freeSlot() {
  const next = _reads.waiting.shift();
  if (next) { clearTimeout(next.timer); next.resolve(); return; }
  _reads.running = Math.max(0, _reads.running - 1);
}

async function _docText(buf, doc, extract, endAt) {
  const run = extract || (async (job, { timeoutMs }) => {
    const { extractDocument } = require('./library/extract');
    const settings = require('./library/settings').librarySettings();
    return extractDocument(job, { settings: { ...settings, maxFileBytes: FILE_MAX_BYTES, maxPages: FILE_MAX_PAGES, extractTimeoutMs: timeoutMs } });
  });
  if (endAt - Date.now() < MIN_READ_MS) throw new WebPageError('no_time');
  await _readSlot(endAt - MIN_READ_MS);
  let r;
  try {
    const timeoutMs = Math.min(FILE_READ_MS, endAt - Date.now());
    if (timeoutMs < MIN_READ_MS) throw new WebPageError('no_time');
    r = await run({ buffer: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), name: `file.${doc}`, mime: '' }, { timeoutMs });
  } catch (e) {
    if (e instanceof WebPageError) throw e;
    throw new WebPageError('file_unread', String(e && e.message || '').slice(0, 160));
  } finally { _freeSlot(); }
  const text = (r.parts || []).map((p) => { const h = _locator(p.locator); return h ? `[${h}]\n${p.text}` : p.text; }).join('\n\n').trim();
  return { text, pages: r.pages || null };
}

async function readWebPage(url, { allowedText = '', fetchImpl = webPages.safeFetch, timeoutMs, maxBytes = MAX_BYTES, maxChars = MAX_CHARS, files = false, images = true, extract, deadline } = {}) {
  const link = normalizeLink(url);
  if (!link || !isUserLink(link, allowedText)) throw new WebPageError('not_from_user');
  const startedAt = Date.now();
  const endAt = Math.min(startedAt + (timeoutMs || (files ? FILE_TIMEOUT_MS : TIMEOUT_MS)), Number.isFinite(deadline) ? deadline : Infinity);
  const fetchMs = endAt - startedAt;
  if (Number.isFinite(deadline) && fetchMs < MIN_READ_MS) throw new WebPageError('no_time');
  const signal = AbortSignal.timeout(fetchMs);
  let res;
  try {
    res = await fetchImpl(link, {
      method: 'GET',
      signal,
      headers: { 'user-agent': USER_AGENT, accept: files ? FILE_ACCEPT : 'text/html,application/xhtml+xml,text/plain;q=0.9' },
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
      if (!files) {
        try { await res.body?.cancel(); } catch { }
        throw new WebPageError('not_text', mime || 'no type');
      }
      const buf = await _readCapped(res, FILE_MAX_BYTES);
      const what = sniff(buf);
      if (!what) throw new WebPageError('not_readable', mime || 'no type');
      if (what.image) {
        if (buf.byteLength > IMAGE_MAX_BYTES) throw new WebPageError('image_too_large');
        if (!images) throw new WebPageError('too_many_images');
        const kb = Math.max(1, Math.round(buf.byteLength / 1024)).toLocaleString('en-US');
        return {
          url: link, title: '', kind: 'image', chars: 0, cut: false,
          image: { buffer: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), mime: what.mime },
          text: `An image (${IMAGE_NAMES[what.image]}, ${kb} KB). You cannot see what it shows. It is kept for this answer: a file you make in this answer can include it, with the image index given under LINKED IMAGES.`,
        };
      }
      const d = await _docText(buf, what.doc, extract, endAt);
      if (!d.text) throw new WebPageError('empty');
      const c = _cut(d.text, Math.max(maxChars, FILE_MAX_CHARS), 'file');
      return { url: link, title: '', kind: DOC_NAMES[what.doc], pages: d.pages, text: c.text, chars: d.text.length, cut: c.cut };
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

function imageIndexNote(images, before = 0) {
  const list = Array.isArray(images) ? images : [];
  if (!list.length) return '';
  const base = Math.max(0, parseInt(before, 10) || 0);
  const rows = list.map((img, i) => `${String(normalizeLink(img && img.url) || 'a linked image').replace(/[\r\n]+/g, ' ').slice(0, 500)} is image index ${base + i}`);
  return `\n\nLINKED IMAGES: images fetched this turn from links the user gave. To put one in a PDF, Word or PowerPoint file you make in this answer, add "image":{"index":N} to its section or slide, with N as given here: ${rows.join('; ')}.\n`;
}

function unreadNote(url, reason) {
  const link = String(normalizeLink(url) || '').replace(/[\r\n]+/g, ' ').slice(0, 500);
  const why = String(reason || MESSAGES.failed).replace(/[\r\n]+/g, ' ').trim().slice(0, 300).replace(/([^.!?)])$/, '$1.');
  return `Web page ${link}: the page could not be read: ${why} Its text is not available to you. `
    + 'Tell the user in one sentence that the page could not be opened (it may need a sign-in, or the site may refuse automated readers), '
    + 'then answer as well as you can from the link itself, the rest of your context and your general knowledge, saying which parts are not from the page.';
}

module.exports = {
  readWebPage, unreadNote, imageIndexNote, linksIn, isUserLink, userText, htmlToText, normalizeLink, sniff, WebPageError,
  TIMEOUT_MS, MAX_BYTES, MAX_CHARS, MAX_PAGES_PER_TURN, FILE_MAX_BYTES, FILE_MAX_CHARS, IMAGE_MAX_BYTES, MAX_IMAGES_PER_TURN, FILE_READ_MS, FILE_READS_MAX,
};
