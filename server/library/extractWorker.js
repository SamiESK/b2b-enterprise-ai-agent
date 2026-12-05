'use strict';

const { parentPort, workerData } = require('worker_threads');
const OT = require('../integrations/officeText');

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function _stubDomGlobals() {
  if (typeof globalThis.DOMMatrix === 'undefined') globalThis.DOMMatrix = class DOMMatrix { };
  if (typeof globalThis.ImageData === 'undefined') globalThis.ImageData = class ImageData { };
  if (typeof globalThis.Path2D === 'undefined') globalThis.Path2D = class Path2D { };
}

function _pageText(items) {
  let out = '';
  let line = '';
  let lastY = null;
  for (const it of items) {
    if (!it || typeof it.str !== 'string') continue;
    const y = Array.isArray(it.transform) ? it.transform[5] : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) { out += line.replace(/\s+$/, '') + '\n'; line = ''; }
    line += it.str + (it.hasEOL ? '\n' : (it.str.endsWith(' ') ? '' : ' '));
    lastY = y;
  }
  out += line.replace(/\s+$/, '');
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function pdfPages(buf, { maxPages, maxChars }) {
  _stubDomGlobals();
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.mjs');
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      verbosity: 0,
    }).promise;
  } catch (e) {
    if (e && e.name === 'PasswordException') throw new Refused('failed', 'the PDF is protected by a password');
    throw new Refused('failed', `the PDF could not be read (${String(e && e.message || e).slice(0, 120)})`);
  }
  try {
    if (doc.numPages > maxPages) throw new Refused('too_large', `the PDF has ${doc.numPages} pages; the limit is ${maxPages}`);
    const parts = [];
    let chars = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const text = _pageText(tc.items);
      page.cleanup();
      chars += text.length;
      if (chars > maxChars) throw new Refused('too_large', `the PDF has more than ${maxChars} characters of text`);
      parts.push({ locator: { page: i }, text });
    }
    return { parts, pages: doc.numPages };
  } finally {
    try { await doc.destroy(); } catch { }
  }
}

function _markdownParts(text) {
  const parts = [];
  let cur = { heading: null, lines: [] };
  for (const line of text.split('\n')) {
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      if (cur.heading || cur.lines.some((l) => l.trim())) parts.push(cur);
      cur = { heading: h[1].slice(0, 200), lines: [line] };
      continue;
    }
    cur.lines.push(line);
  }
  if (cur.heading || cur.lines.some((l) => l.trim())) parts.push(cur);
  return parts.map((p) => ({ locator: p.heading ? { section: p.heading } : {}, text: p.lines.join('\n').trim() }));
}

async function extract({ buffer, name, mime }, limits) {
  const buf = Buffer.from(buffer);
  const kind = OT.fileKind(name, mime);
  switch (kind) {
    case 'PDF': return { kind, ...(await pdfPages(buf, limits)) };
    case 'Word document': return { kind, parts: OT.docxSections(buf).map((s) => ({ locator: s.heading ? { section: s.heading } : {}, text: s.text })) };
    case 'PowerPoint deck': return { kind, parts: OT.pptxSlides(buf).map((s) => ({ locator: { slide: s.slide }, text: s.text })) };
    case 'Excel workbook': return { kind, parts: (await OT.xlsxSheets(buf)).map((s) => ({ locator: { sheet: s.sheet }, text: s.text })) };
    case 'text file': {
      const raw = buf.toString('utf8').replace(/\r\n?/g, '\n');
      if (/\.html?$/i.test(String(name || '')) || /text\/html/i.test(String(mime || ''))) return { kind, parts: [{ locator: {}, text: OT._htmlText(raw) }] };
      if (/\.(md|markdown)$/i.test(String(name || '')) || /markdown/i.test(String(mime || ''))) return { kind, parts: _markdownParts(raw) };
      return { kind, parts: [{ locator: {}, text: raw.trim() }] };
    }
    default: throw new Refused('failed', `a ${kind} cannot be read: only PDF, Word, PowerPoint, Excel, Markdown and text files`);
  }
}

if (parentPort && workerData && workerData.job) {
  extract(workerData.job, workerData.limits).then(
    (r) => parentPort.postMessage({ ok: true, result: r }),
    (e) => parentPort.postMessage({ ok: false, status: e instanceof Refused ? e.status : 'failed', error: String(e && e.message || e).slice(0, 300) }),
  );
}

module.exports = { extract, pdfPages, _pageText, _markdownParts, Refused };
