'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const logger = require('./logger');

const FILE_MAX_BYTES = 5 * 1024 * 1024;
const UNZIPPED_MAX_BYTES = 60 * 1024 * 1024;
const ENTRIES_MAX = 1000;
const MARKERS_MAX = 50;
const TEXT_MAX = 20000;
const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const MARKER_RE = /\{\{([A-Za-z][A-Za-z0-9_]{0,39})\}\}/g;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_.]{0,39}$/;

const KINDS = Object.freeze({
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', main: 'wordprocessingml.document.main+xml', label: 'Word' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', main: 'spreadsheetml.sheet.main+xml', label: 'Excel' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', main: 'presentationml.presentation.main+xml', label: 'PowerPoint' },
});

const REFUSALS = {
  bad_type: 'Only Word (.docx), Excel (.xlsx) and PowerPoint (.pptx) files can be templates.',
  too_big: `A template can be up to ${FILE_MAX_BYTES / 1024 / 1024} MB.`,
  empty: 'The file is empty.',
  not_office: 'This is not a Word, Excel or PowerPoint file, or it is damaged.',
  zip_bomb: 'The file unpacks to far more than its size, so it is refused.',
  macros: 'The file contains macros. Save it as a normal .docx, .xlsx or .pptx without macros and upload it again.',
  external: 'The file links to something outside itself (a linked image or media, a remote template, a linked object, a data connection, or a link to a file or network path). Remove the link and upload it again.',
  embedded: 'The file contains an embedded object (another file, an OLE object or an ActiveX control inside it). Remove it and upload it again.',
  fields: 'The file has a Word field that loads or links to something outside the file when it is opened or updated (such as INCLUDETEXT, INCLUDEPICTURE, LINK, DDE or a HYPERLINK to a file or network path). Remove the field, or select it and press Ctrl+Shift+F9 to turn it into plain text, and upload it again.',
  formulas: 'The workbook has a formula that reaches outside the file (DDE, WEBSERVICE, RTD, IMAGE, CALL or REGISTER, or a reference to another workbook). Replace it with its value and upload it again.',
  excel_extras: 'The workbook has charts, pivot tables or slicers, which would be lost when it is filled. Remove them, or keep them in a separate workbook.',
  too_many_markers: `A template can have up to ${MARKERS_MAX} placeholders.`,
};

function refuse(code, found) {
  const msg = found ? `${REFUSALS[code]} Found: ${found}.` : REFUSALS[code];
  return Object.assign(new Error(msg), { status: 400, code: 'template_refused', reason: code, ...(found ? { found } : {}) });
}

function kindOf(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  const ext = m ? m[1].toLowerCase() : '';
  return KINDS[ext] ? ext : null;
}

function _entries(buf) {
  const minEnd = Math.max(0, buf.length - 22 - 65535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEnd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw refuse('not_office');
  const count = buf.readUInt16LE(eocd + 10);
  if (count === 0xffff || count > ENTRIES_MAX) throw refuse('zip_bomb');
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw refuse('not_office');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    if (csize === 0xffffffff || usize === 0xffffffff || offset === 0xffffffff) throw refuse('zip_bomb');
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    out.set(name, { method, csize, usize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function _read(buf, e, left) {
  const p = e.offset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw refuse('not_office');
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.slice(start, start + e.csize);
  if (e.method === 0) return data;
  if (e.method !== 8) throw refuse('not_office');
  try {
    return zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, left) });
  } catch (err) {
    if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large/i.test(String(err.message)))) throw refuse('zip_bomb');
    throw refuse('not_office');
  }
}

function unpack(buf) {
  const entries = _entries(buf);
  const parts = new Map();
  let total = 0;
  for (const [name, e] of entries) {
    if (name.endsWith('/')) continue;
    const data = _read(buf, e, UNZIPPED_MAX_BYTES - total + 1);
    total += data.length;
    if (total > UNZIPPED_MAX_BYTES) throw refuse('zip_bomb');
    parts.set(name, data);
  }
  return parts;
}

const _xml = (parts, name) => (parts.has(name) ? parts.get(name).toString('utf8') : '');

function _decode(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } })
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch { return ' '; } })
    .replace(/&amp;/g, '&');
}

function _rels(parts) {
  const out = [];
  for (const [name, data] of parts) {
    if (!/(^|\/)_rels\/[^/]*\.rels$/i.test(name)) continue;
    const xml = data.toString('utf8');
    for (const m of xml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
      const a = m[1];
      const attr = (k) => { const r = new RegExp(`\\b${k}="([^"]*)"`).exec(a); return r ? _decode(r[1]) : ''; };
      out.push({ file: name, type: attr('Type'), target: attr('Target'), mode: attr('TargetMode') });
    }
  }
  return out;
}

const EMBED_TYPES = /\/(oleObject|package|activeXControl|activeXControlBinary|control|aFChunk|subDocument|externalLink|attachedTemplate|frame|externalLinkPath|oleObjectLink)$/i;
const WEB_TARGET_RE = /^(https?:\/\/|mailto:)/i;
const FIELDS_OUT = new Set(['INCLUDETEXT', 'INCLUDEPICTURE', 'INCLUDE', 'LINK', 'DDE', 'DDEAUTO', 'IMPORT', 'DATABASE', 'RD', 'EMBED']);
const FORMULA_OUT_RE = /(?:^|[^A-Za-z0-9_.])(?:_xl(?:fn|ws)\.)?(WEBSERVICE|RTD|IMAGE|CALL|REGISTER(?:\.ID)?)\s*\(/i;
const LINK_ARG_SWITCHES = new Set(['l', 'o', 't', 'm']);

const _typeName = (t) => String(t).split('/').pop();

function _nonWebPath(target) {
  const t = String(target || '').trim();
  if (WEB_TARGET_RE.test(t)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(t) || /^[\\/]{2}/.test(t) || /^[a-z]:[\\/]/i.test(t);
}

function _fieldInstructions(xml) {
  const out = [];
  const stack = [];
  const re = /<[\w.-]+:fldChar\b[^>]*?\b(?:[\w.-]+:)?fldCharType="(begin|separate|end)"[^>]*>|<([\w.-]+):((?:del)?instrText)\b[^>]*>([\s\S]*?)<\/\2:\3>|<[\w.-]+:fldSimple\b[^>]*?\b(?:[\w.-]+:)?instr=(?:"([^"]*)"|'([^']*)')/g;
  for (const m of xml.matchAll(re)) {
    if (m[1] === 'begin') {
      const top = stack[stack.length - 1];
      if (top && top.open && !top.text.trim()) top.built = true;
      stack.push({ text: '', open: true, built: false });
    } else if (m[1] === 'separate') {
      if (stack.length) stack[stack.length - 1].open = false;
    } else if (m[1] === 'end') {
      if (stack.length) out.push(stack.pop());
    } else if (m[3]) {
      const top = stack[stack.length - 1];
      if (top && top.open) top.text += _decode(m[4]);
      else if (!top) out.push({ text: _decode(m[4]), built: false });
    } else {
      out.push({ text: _decode(m[5] != null ? m[5] : m[6] || ''), built: false });
    }
  }
  return out.concat(stack);
}

function _fieldProblem(f) {
  const text = String(f.text || '').trim();
  const name = (/^([A-Za-z]+)/.exec(text) || [])[1];
  if (!name) return f.built ? 'a field whose name comes from another field' : null;
  const up = name.toUpperCase();
  if (FIELDS_OUT.has(up)) return `${up} field`;
  if (up === 'HYPERLINK') {
    const args = [...text.slice(name.length).matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] != null ? { v: m[1] } : { v: m[2], bare: true }));
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.bare && a.v.startsWith('\\')) {
        if (LINK_ARG_SWITCHES.has(a.v.slice(1).toLowerCase())) i++;
        continue;
      }
      if (!WEB_TARGET_RE.test(a.v.trim())) return 'HYPERLINK field to a file or network path';
    }
  }
  return null;
}

function _outsideStrings(f) {
  return String(f).replace(/"(?:[^"]|"")*"/g, '""');
}

function _formulaProblem(f) {
  const s = _outsideStrings(f);
  if (s.includes('|')) return 'a DDE formula';
  const fn = FORMULA_OUT_RE.exec(s);
  if (fn) return `a ${fn[1].toUpperCase()} formula`;
  if (/\[[^[\]]+\][^!\s(),;+\-*/&=<>^]*!/.test(s)) return 'a reference to another workbook';
  return null;
}

function _checkSafety(kind, parts) {
  const types = _xml(parts, '[Content_Types].xml');
  if (!types) throw refuse('not_office');
  if (/macroEnabled/i.test(types) || /vbaProject|vbaData/i.test(types)) throw refuse('macros', 'a macro-enabled file type');
  if (/macrosheet|dialogsheet/i.test(types)) throw refuse('macros', 'an Excel 4 macro sheet');
  for (const name of parts.keys()) {
    if (/(^|\/)vba(Project|Data)\.(bin|xml)$/i.test(name)) throw refuse('macros', name);
    if (/^xl\/(macrosheets|dialogsheets)\//i.test(name)) throw refuse('macros', `an Excel 4 macro sheet (${name})`);
    if (/(^|\/)(embeddings|activeX)\//i.test(name)) throw refuse('embedded', name);
    if (/^xl\/externalLinks\//i.test(name)) throw refuse('external', `a link to another workbook (${name})`);
    if (/^xl\/(connections\.xml$|queryTables\/)/i.test(name)) throw refuse('external', `a data connection (${name})`);
  }
  if (!types.includes(KINDS[kind].main)) throw refuse('not_office');
  for (const r of _rels(parts)) {
    const isLink = /\/hyperlink$/i.test(r.type);
    if (EMBED_TYPES.test(r.type)) {
      const what = `${_typeName(r.type)} in ${r.file}`;
      throw /externalLink|attachedTemplate|frame|Link$/i.test(r.type) ? refuse('external', what) : refuse('embedded', what);
    }
    if (/^external$/i.test(r.mode) && !isLink) throw refuse('external', `a linked ${_typeName(r.type)} in ${r.file}`);
    if (isLink && _nonWebPath(r.target)) throw refuse('external', `a link to a file or network path in ${r.file}`);
  }
  for (const [name, data] of parts) {
    if (!/\.(xml|vml)$/i.test(name)) continue;
    const xml = data.toString('utf8');
    const obj = /<(?:[\w.-]+:)?(OLEObject|oleObj|control)\b/i.exec(xml);
    if (obj) throw refuse('embedded', `${obj[1]} in ${name}`);
    if (kind === 'docx' && /^word\//i.test(name)) {
      if (/<[\w.-]+:attachedTemplate\b/.test(xml)) throw refuse('external', `attachedTemplate in ${name}`);
      for (const f of _fieldInstructions(xml)) {
        const p = _fieldProblem(f);
        if (p) throw refuse('fields', `${p} in ${name}`);
      }
    }
    if (kind === 'xlsx') {
      const formulas = /^xl\/worksheets\/[^/]+\.xml$/i.test(name) ? [...xml.matchAll(/<(?:[\w.-]+:)?f\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?f>/g)].map((m) => m[1])
        : /^xl\/workbook\.xml$/i.test(name) ? [...xml.matchAll(/<(?:[\w.-]+:)?definedName\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?definedName>/g)].map((m) => m[1]) : [];
      for (const f of formulas) {
        const p = _formulaProblem(_decode(f));
        if (p) throw refuse('formulas', `${p} in ${name}`);
      }
    }
  }
  if (kind === 'xlsx') {
    for (const name of parts.keys()) {
      if (/^xl\/(charts|chartsheets|pivotTables|pivotCache|slicers|slicerCaches|timelines|timelineCaches)\//i.test(name)) throw refuse('excel_extras', name);
    }
  }
}

function _safeParts(kind, bytes) {
  const parts = unpack(Buffer.from(bytes));
  _checkSafety(kind, parts);
  return parts;
}

function _paraText(xml) {
  return xml.split(/<\/w:p>/).map((p) => [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => _decode(m[1])).join(''));
}

function _docxXmlParts(parts) {
  return [...parts.keys()].filter((n) => /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i.test(n));
}

function docxMarkers(parts) {
  const found = [];
  for (const n of _docxXmlParts(parts)) {
    for (const t of _paraText(_xml(parts, n))) {
      for (const m of t.matchAll(MARKER_RE)) if (!found.includes(m[1])) found.push(m[1]);
    }
  }
  return found;
}

function _workbookNames(parts) {
  const xml = _xml(parts, 'xl/workbook.xml');
  const out = [];
  for (const m of xml.matchAll(/<definedName\b([^>]*)>([\s\S]*?)<\/definedName>/g)) {
    const name = (/\bname="([^"]*)"/.exec(m[1]) || [])[1];
    if (!name || /^_xlnm\./i.test(name) || !NAME_RE.test(name)) continue;
    const ref = _decode(m[2]).trim();
    if (!/^(?:'[^']+'|[^!'\s]+)!\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/i.test(ref)) continue;
    if (!out.some((x) => x.name === name)) out.push({ name, ref });
  }
  return out;
}

function _text(kind, buf) {
  try {
    const T = require('./integrations/officeText');
    if (kind === 'docx') return Promise.resolve(T.docxText(buf));
    if (kind === 'pptx') return Promise.resolve(T.pptxText(buf));
    return T.xlsxText(buf);
  } catch {
    return Promise.resolve('');
  }
}

async function inspect(filename, buffer) {
  const kind = kindOf(filename);
  if (!kind) throw refuse('bad_type');
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (!buf.length) throw refuse('empty');
  if (buf.length > FILE_MAX_BYTES) throw refuse('too_big');
  const parts = unpack(buf);
  _checkSafety(kind, parts);
  let markers = [];
  if (kind === 'docx') markers = docxMarkers(parts);
  if (kind === 'xlsx') markers = _workbookNames(parts).map((x) => x.name);
  if (markers.length > MARKERS_MAX) throw refuse('too_many_markers');
  let theme = null;
  if (kind === 'pptx') {
    const t = pptxTheme(parts);
    theme = { fonts: t.fonts, colors: { accent: t.colors.accent, text: t.colors.text, background: t.colors.background }, layout: t.layout, logo: !!t.logo };
  }
  let text = '';
  try { text = String(await _text(kind, buf) || ''); } catch { text = ''; }
  return {
    kind,
    mime: KINDS[kind].mime,
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    markers,
    text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text,
    checks: { macros: false, external: false, embedded: false, ...(theme ? { theme } : {}) },
  };
}

function _color(xml, slot) {
  const m = new RegExp(`<a:${slot}>([\\s\\S]*?)</a:${slot}>`).exec(xml);
  if (!m) return null;
  const s = /<a:srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(m[1]) || /<a:sysClr\b[^>]*\blastClr="([0-9A-Fa-f]{6})"/.exec(m[1]);
  return s ? s[1].toUpperCase() : null;
}

function _themePart(parts) {
  const rels = _xml(parts, 'ppt/slideMasters/_rels/slideMaster1.xml.rels');
  const t = (/Target="\.\.\/theme\/(theme\d+\.xml)"/.exec(rels) || [])[1];
  return t ? `ppt/theme/${t}` : 'ppt/theme/theme1.xml';
}

function _layout(parts) {
  const m = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(_xml(parts, 'ppt/presentation.xml'));
  if (!m) return null;
  const r = Number(m[1]) / Number(m[2]);
  if (Math.abs(r - 4 / 3) < 0.05) return 'LAYOUT_4x3';
  if (Number(m[1]) >= 12000000) return 'LAYOUT_WIDE';
  return 'LAYOUT_16x9';
}

function _logo(parts) {
  const rels = _xml(parts, 'ppt/slideMasters/_rels/slideMaster1.xml.rels');
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    if (!/\/image"/.test(m[1])) continue;
    const target = (/Target="\.\.\/media\/([^"/]+)"/.exec(m[1]) || [])[1];
    if (!target) continue;
    const ext = (/\.([a-z]+)$/i.exec(target) || [])[1];
    const mime = /^png$/i.test(ext || '') ? 'image/png' : /^jpe?g$/i.test(ext || '') ? 'image/jpeg' : null;
    const data = parts.get(`ppt/media/${target}`);
    if (!mime || !data || !data.length || data.length > LOGO_MAX_BYTES) continue;
    return { data: `${mime};base64,${data.toString('base64')}`, w: 1.4, h: 0.6, place: 'top-right', on: ['title', 'section', 'content', 'closing'] };
  }
  return null;
}

function pptxTheme(parts) {
  const P = require('./pptxTheme');
  const xml = _xml(parts, _themePart(parts));
  const c = (k) => _color(xml, k);
  const accents = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'].map(c).filter(Boolean);
  const font = (k) => (new RegExp(`<a:${k}>[\\s\\S]*?<a:latin\\b[^>]*\\btypeface="([^"]+)"`).exec(xml) || [])[1];
  const raw = {
    id: 'template',
    layout: _layout(parts) || undefined,
    fonts: { heading: font('majorFont'), body: font('minorFont') },
    colors: {
      background: c('lt1'), text: c('dk1'), accent: accents[0],
      titleBackground: c('dk2') || c('dk1'), titleText: c('lt1'),
      sectionBackground: accents[0], sectionText: c('lt1'),
      tableHeader: accents[0], tableHeaderText: c('lt1'),
      chart: accents.length ? accents : undefined,
    },
  };
  const theme = P.normalize(raw, null);
  theme.logo = _logo(parts);
  return theme;
}

function themeFromPptx(buffer) {
  return pptxTheme(_safeParts('pptx', buffer));
}

function _cleanFields(fields) {
  return fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {};
}

function _isTable(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.rows);
}

function _docxPatch(docx, value, images) {
  const { PatchType, Paragraph, TextRun } = docx;
  const G = require('./fileGenerator').__docx;
  if (value == null || value === '') return { type: PatchType.PARAGRAPH, children: [new TextRun('')] };
  if (_isTable(value)) {
    const headers = Array.isArray(value.headers) ? value.headers.map((h) => String(h ?? '')) : [];
    const rows = value.rows.filter(Array.isArray).map((r) => r.map((x) => String(x ?? '')));
    return { type: PatchType.DOCUMENT, children: [G.table(headers.length ? headers : (rows[0] || []).map(() => ''), rows)] };
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && value.image != null) {
    const i = Number(value.image);
    const img = Number.isInteger(i) && images[i] && images[i].buffer ? images[i] : null;
    if (!img) return { type: PatchType.PARAGRAPH, children: [new TextRun('')] };
    const paras = G.image(docx, img.buffer, typeof value.caption === 'string' ? value.caption : '');
    return paras.length ? { type: PatchType.DOCUMENT, children: paras } : { type: PatchType.PARAGRAPH, children: [new TextRun('')] };
  }
  if (Array.isArray(value)) {
    const items = value.map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '')).filter((x) => x.trim());
    return { type: PatchType.DOCUMENT, children: items.length ? items.map((t) => new Paragraph({ bullet: { level: 0 }, children: [new TextRun(t)] })) : [new Paragraph('')] };
  }
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (!/\n/.test(text) && !/^\s*(#{1,6}\s|[*\-+]\s|\d+[.)]\s|\|)/.test(text)) {
    return { type: PatchType.PARAGRAPH, children: [new TextRun(text)] };
  }
  return { type: PatchType.DOCUMENT, children: G.renderBody(docx, text) };
}

async function fillDocx(buffer, fields, images = []) {
  const docx = require('docx');
  const f = _cleanFields(fields);
  const parts = _safeParts('docx', buffer);
  const markers = docxMarkers(parts);
  const patches = {};
  for (const name of markers) patches[name] = _docxPatch(docx, f[name], Array.isArray(images) ? images : []);
  const out = await docx.patchDocument({ outputType: 'nodebuffer', data: Buffer.from(buffer), patches, keepOriginalStyles: true });
  return Buffer.from(out);
}

function _cellsOf(ref) {
  const m = /^(?:'([^']+)'|([^!]+))!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/i.exec(ref);
  if (!m) return null;
  return { sheet: m[1] || m[2], col: m[3].toUpperCase(), row: Number(m[4]) };
}

function _colNum(col) {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

function _cellValue(v) {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = String(v);
  if (/^-?\d+(\.\d+)?$/.test(s.trim()) && s.trim().length < 16) return Number(s.trim());
  return s.length > 32767 ? s.slice(0, 32767) : s;
}

async function fillXlsx(buffer, fields) {
  const ExcelJS = require('exceljs');
  const f = _cleanFields(fields);
  const names = _workbookNames(_safeParts('xlsx', buffer));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(buffer));
  for (const { name, ref } of names) {
    if (!(name in f)) continue;
    const at = _cellsOf(ref);
    const ws = at && wb.getWorksheet(at.sheet);
    if (!ws) continue;
    const v = f[name];
    const rows = _isTable(v) ? v.rows : (Array.isArray(v) && v.every(Array.isArray) ? v : null);
    if (rows) {
      const c0 = _colNum(at.col);
      rows.slice(0, 5000).forEach((r, i) => {
        r.slice(0, 200).forEach((x, j) => { ws.getRow(at.row + i).getCell(c0 + j).value = _cellValue(x); });
      });
    } else if (Array.isArray(v)) {
      v.slice(0, 5000).forEach((x, i) => { ws.getRow(at.row + i).getCell(_colNum(at.col)).value = _cellValue(x); });
    } else {
      ws.getCell(`${at.col}${at.row}`).value = _cellValue(v);
    }
  }
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function plainSpec(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const { template, fields, ...rest } = spec;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return rest;
  if (rest.type === 'pptx' || (Array.isArray(rest.sections) && rest.sections.length) || (Array.isArray(rest.sheets) && rest.sheets.length)) return rest;
  const label = (k) => k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  if (rest.type === 'xlsx') {
    return { ...rest, sheets: [{ name: 'Sheet1', headers: ['Field', 'Value'], rows: Object.entries(fields).map(([k, v]) => [label(k), typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')]) }] };
  }
  const sections = Object.entries(fields).map(([k, v]) => (_isTable(v)
    ? { heading: label(k), table: { headers: v.headers || [], rows: v.rows } }
    : { heading: label(k), body: Array.isArray(v) ? v.map((x) => `- ${x}`).join('\n') : (typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')) }));
  return { ...rest, sections };
}

async function generate(spec, template, images = []) {
  const kind = kindOf(template.filename);
  if (!kind) throw refuse('bad_type');
  const want = String((spec && spec.type) || kind).toLowerCase().replace(/^\./, '');
  const G = require('./fileGenerator');
  if (kind === 'pptx') {
    const theme = themeFromPptx(template.bytes);
    const { template: _t, fields: _f, ...rest } = spec;
    return G.generateFile({ ...rest, type: 'pptx' }, images, { theme });
  }
  if (want !== kind) logger.info('filegen', `a ${want} was asked for with a ${kind} template: the template decides`);
  const base = String((spec && spec.filename) || template.filename).replace(/\.[a-z0-9]+$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 120) || 'document';
  const buffer = kind === 'docx' ? await fillDocx(template.bytes, spec.fields, images) : await fillXlsx(template.bytes, spec.fields);
  return { buffer, mime: KINDS[kind].mime, filename: `${base}.${kind}` };
}

module.exports = {
  FILE_MAX_BYTES, UNZIPPED_MAX_BYTES, ENTRIES_MAX, MARKERS_MAX, KINDS, REFUSALS,
  kindOf, unpack, inspect, docxMarkers, fillDocx, fillXlsx, themeFromPptx, plainSpec, generate,
};
