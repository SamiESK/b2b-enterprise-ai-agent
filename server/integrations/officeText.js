'use strict';


const zlib = require('zlib');

const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'log', 'yaml', 'yml', 'ini', 'html', 'htm']);

function fileKind(name, mime) {
  const ext = (/\.([a-z0-9]+)$/i.exec(String(name || '')) || [])[1];
  const e = ext ? ext.toLowerCase() : '';
  const m = String(mime || '').toLowerCase();
  if (e === 'docx' || m.includes('wordprocessingml')) return 'Word document';
  if (e === 'pptx' || m.includes('presentationml')) return 'PowerPoint deck';
  if (e === 'xlsx' || m.includes('spreadsheetml')) return 'Excel workbook';
  if (e === 'pdf' || m === 'application/pdf') return 'PDF';
  if (e === 'doc') return 'Word document (old format)';
  if (e === 'ppt') return 'PowerPoint deck (old format)';
  if (e === 'xls') return 'Excel workbook (old format)';
  if (TEXT_EXT.has(e) || m.startsWith('text/') || m === 'application/json') return 'text file';
  if (m.startsWith('image/')) return 'image';
  return e ? `.${e} file` : 'file';
}


function _zipEntries(buf) {
  const minEnd = Math.max(0, buf.length - 22 - 65535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEnd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('a damaged zip file');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    entries.set(name, { method, csize, usize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function _zipRead(buf, e) {
  if (e.csize === 0xffffffff || e.usize === 0xffffffff || e.offset === 0xffffffff) throw new Error('a zip64 file');
  if (e.usize > MAX_ENTRY_BYTES) throw new Error('a part of this file is too large to read');
  const p = e.offset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new Error('a damaged zip file');
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.slice(start, start + e.csize);
  if (e.method === 0) return data;
  if (e.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
  throw new Error(`a zip compression this cannot read (${e.method})`);
}


function _decodeXml(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } })
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch { return ' '; } })
    .replace(/&amp;/g, '&');
}

function _docxXmlText(xml) {
  const body = xml.replace(/<w:tab\/>/g, '\t').replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n').replace(/<\/w:tr>/g, '\n').replace(/<\/w:tc>/g, '\t');
  const out = [];
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|(\n)|(\t)/g;
  let m;
  while ((m = re.exec(body))) out.push(m[1] !== undefined ? _decodeXml(m[1]) : (m[2] || m[3]));
  return _tidy(out.join(''));
}

function _slideXmlText(xml) {
  const body = xml.replace(/<a:br\b[^>]*\/>/g, '\n').replace(/<\/a:p>/g, '\n');
  const out = [];
  const re = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|(\n)/g;
  let m;
  while ((m = re.exec(body))) out.push(m[1] !== undefined ? _decodeXml(m[1]) : m[2]);
  return _tidy(out.join(''));
}

function _tidy(s) {
  return String(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function _htmlText(html) {
  return _tidy(String(html)
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|tr|table|h[1-6]|li|ul|ol|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, '&')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n[ \t]+/g, '\n'));
}


function docxText(buf) {
  const z = _zipEntries(buf);
  const doc = z.get('word/document.xml');
  if (!doc) throw new Error('not a Word document');
  return _docxXmlText(_zipRead(buf, doc).toString('utf8'));
}

function docxSections(buf) {
  const z = _zipEntries(buf);
  const doc = z.get('word/document.xml');
  if (!doc) throw new Error('not a Word document');
  const xml = _zipRead(buf, doc).toString('utf8');
  const sections = [];
  let cur = { heading: null, paras: [] };
  const re = /<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const p = m[0];
    const text = _docxXmlText(p);
    const isHeading = /<w:pStyle\s+w:val="(?:heading|title)[^"]*"/i.test(p) || /<w:outlineLvl\b/.test(p);
    if (isHeading && text) {
      if (cur.heading || cur.paras.length) sections.push(cur);
      cur = { heading: text.replace(/\s+/g, ' ').slice(0, 200), paras: [] };
      continue;
    }
    if (text) cur.paras.push(text);
  }
  if (cur.heading || cur.paras.length) sections.push(cur);
  return sections.map((x) => ({ heading: x.heading, text: _tidy([x.heading, ...x.paras].filter(Boolean).join('\n')) }));
}

function pptxSlides(buf) {
  const z = _zipEntries(buf);
  const slides = [...z.keys()]
    .map((n) => [n, (/^ppt\/slides\/slide(\d+)\.xml$/.exec(n) || [])[1]])
    .filter(([, i]) => i)
    .sort((a, b) => +a[1] - +b[1]);
  if (!slides.length) throw new Error('not a PowerPoint deck');
  return slides.map(([n, i]) => ({ slide: +i, text: _slideXmlText(_zipRead(buf, z.get(n)).toString('utf8')) }));
}

function pptxText(buf) {
  return pptxSlides(buf).map((s) => `Slide ${s.slide}:\n${s.text}`).join('\n\n');
}

async function xlsxSheets(buf) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const cell = (c) => {
    const t = c && c.text != null ? String(c.text) : '';
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const sheets = [];
  wb.eachSheet((ws) => {
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const vals = [];
      for (let i = 1; i <= row.cellCount; i++) vals.push(cell(row.getCell(i)));
      rows.push(vals.join(',').replace(/,+$/, ''));
    });
    sheets.push({ sheet: ws.name, text: rows.join('\n') });
  });
  return sheets;
}

async function xlsxText(buf) {
  return (await xlsxSheets(buf)).map((s) => `Sheet "${s.sheet}":\n${s.text}`).join('\n\n');
}

async function extractText({ name, mime, buffer }) {
  const kind = fileKind(name, mime);
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (buf.length > MAX_FILE_BYTES) return { kind, text: '', note: 'This file is too large to read (over 15 MB).' };
  switch (kind) {
    case 'Word document': return { kind, text: docxText(buf) };
    case 'PowerPoint deck': return { kind, text: pptxText(buf) };
    case 'Excel workbook': return { kind, text: await xlsxText(buf) };
    case 'text file': {
      const raw = buf.toString('utf8');
      const isHtml = /\.html?$/i.test(String(name || '')) || /text\/html/i.test(String(mime || ''));
      return { kind, text: isHtml ? _htmlText(raw) : raw.replace(/\r\n/g, '\n').trim() };
    }
    case 'PDF': return { kind, text: '', note: 'The text of a PDF in OneDrive or SharePoint can\'t be read yet. If the user opens it on screen, it can be read from there.' };
    default: return { kind, text: '', note: `The text of a ${kind} can't be read yet: only Word, PowerPoint, Excel and text files.` };
  }
}

module.exports = { extractText, fileKind, docxText, docxSections, pptxText, pptxSlides, xlsxText, xlsxSheets, MAX_FILE_BYTES, MAX_ENTRY_BYTES, _zipEntries, _htmlText };
