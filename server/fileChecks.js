'use strict';


const zlib = require('zlib');

const ZIP_ENTRIES = 5000;
const EOCD_SPAN = 65_557;
const CONTENT_TYPES = '[Content_Types].xml';
const CONTENT_TYPES_BYTES = 1_000_000;
const OFFICE_READ_BYTES = 64_000_000;
const OFFICE_PART_BYTES = 32_000_000;
const OFFICE_DEPTH = 1;
const OFFICE_TYPES = [
  ['word/document.xml', 'wordprocessingml.document.main+xml', 'docx'],
  ['xl/workbook.xml', 'spreadsheetml.sheet.main+xml', 'xlsx'],
  ['ppt/presentation.xml', 'presentationml.presentation.main+xml', 'pptx'],
];
const OFFICE_PRINTER_RE = /(?:^|\/)printerSettings\/printerSettings\d+\.bin$/i;
const OFFICE_PACKAGE_RE = /(?:^|\/)embeddings\/[^/]+\.(?:docx|xlsx|pptx)$/i;
const OFFICE_ACTIVE_PART_RE = /(?:^|\/)(?:embeddings|activeX|externalLinks|queryTables|webextensions)\/|(?:^|\/)connections\.xml$|\.bin$/i;
const OFFICE_ACTIVE_TYPES = ['oleobject', 'activex', 'externallink', 'connections+xml', 'querytable', 'ms-office.control', 'webextension'];
const OFFICE_EXTERNAL_RELS = new Set(['attachedtemplate', 'subdocument', 'frame', 'externallink', 'externallinkpath', 'externalreference', 'connections', 'querytable']);
const OFFICE_ACTIVE_RELS = new Set(['oleobject', 'control', 'activexcontrol', 'activexcontrolbinary', 'afchunk', 'vbaproject', 'wordvbadata', 'webextension', 'webextensiontaskpanes']);
const OFFICE_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY)|<!\[CDATA\[/i;
const OFFICE_NOISE_RES = { both: /<!--|<\?/g, comment: /<!--/g, pi: /<\?/g };
const OFFICE_NOISE_ENDS = { '<!--': '-->', '<?': '?>' };
const OFFICE_REL_TYPE_RE = /\bType\s*=\s*["']([^"']*)/gi;
const OFFICE_REL_TARGET_RE = /\bTarget\s*=\s*["']([^"']*)/gi;
const OFFICE_REL_MODE_RE = /\bTargetMode\s*=\s*["']\s*External/i;
const OFFICE_INSTR_RE = /<(?:[\w.-]+:)?instrText\b[^<>]*>([^<]*)<|\binstr\s*=\s*"([^"]*)"|\binstr\s*=\s*'([^']*)'/gi;
const OFFICE_FIELD_ACTIVE_RE = /DDE/;
const OFFICE_FIELD_EXTERNAL_RE = /INCLUDE|IMPORT|LINK|DATABASE/;
const OFFICE_FORMULA_RE = /<(?:[\w.-]+:)?(?:f|definedName)\b[^<>]*>([^<]*)</gi;
const OFFICE_FORMULA_EXTERNAL_RE = /\b(?:WEBSERVICE|IMAGE|HYPERLINK|RTD|FILTERXML)\s*\(/i;
const OFFICE_FORMULA_ACTIVE_RE = /\||\b(?:CALL|REGISTER|REGISTER\.ID|EXEC|DDE)\s*\(/i;
const OFFICE_OBJECT_RE = /<(?:[\w.-]+:)?(?:OLEObject|oleObj|control|ddeLink|ddeItem)\b/i;
const OFFICE_MAILMERGE_RE = /<(?:[\w.-]+:)?mailMerge\b/i;
const OFFICE_ACTION_RE = /\baction\s*=\s*["']([^"']*)/gi;
const OFFICE_ACTIONS_OK = ['ppaction://hlinkshowjump', 'ppaction://hlinksldjump', 'ppaction://noaction'];
const PDF_DELIM = '(?=[\\x00\\s/<>\\[\\]()%{}]|$)';
const PDF_ESCAPE_RE = /#([0-9A-Fa-f]{2})/g;
const PDF_ACTIVE_RE = new RegExp('/(?:JavaScript|JS|Launch|URI|SubmitForm|ImportData|GoToR|GoToE|GoToDp|Thread|Sound|Movie|Rendition|RichMedia\\w*'
  + '|EmbeddedFiles?|FileAttachment|XFA|3D|AA|OpenAction(?![\\x00\\s]*\\[))' + PDF_DELIM);
const PDF_UNCHECKED_RE = new RegExp('/(?:Encrypt|ObjStm|XRef|XRefStm)' + PDF_DELIM);
const CSV_FORMULA_START = ['=', '+', '-', '@', '\uff1d', '\uff0b', '\uff0d', '\uff20'];
const PDF_SPACE = '[\\x00\\t\\n\\f\\r ]';
const PDF_REGULAR = '[^\\x00\\t\\n\\f\\r /<>\\[\\](){}%]';
const PDF_SKIP_RE = new RegExp(`(?:${PDF_SPACE}+|%[^\\r\\n]*)*`, 'y');
const PDF_TOKEN_RE = new RegExp(`${PDF_SPACE}+|%[^\\r\\n]*|<<|>>|<[^>]*>|\\(|/${PDF_REGULAR}*|[\\[\\]{})]|${PDF_REGULAR}+`, 'y');
const PDF_STRING_RE = /[()\\]/g;
const PDF_ANCHOR_RE = /obj|trailer/g;
const PDF_STARTXREF_RE = new RegExp(`startxref(?:${PDF_SPACE}+([0-9]{1,12})(?![0-9]))?`, 'g');
const PDF_PREV_RE = new RegExp(`/Prev${PDF_DELIM}(?:${PDF_SPACE}+([0-9]{1,12})(?![0-9])(${PDF_SPACE}+[0-9]+${PDF_SPACE}+R${PDF_DELIM})?)?`, 'g');
const PDF_PACKED_NAMES = [['N', 'First'], ['W', 'Size']];
const PDF_TABLE_END = ['\x00', '\t', '\n', '\f', '\r', ' '];
const PDF_SCAN_FACTOR = 8;
const PDF_SCAN_SPARE = 1_000_000;
const CSV_NUMBER_RE = /^[+-]?[.,]?[0-9][0-9.,]*(?:[eE][+-]?[0-9]+)?%?$/;
const CSV_DELIMITERS = [',', ';', '\t'];
const CSV_QUOTE = "'";
const CSV_SPLIT_RE = /[,;\t]/;
const CSV_CALL_RE = /[(|!#\uff08\uff5c\uff01\uff03]/;
const CSV_SEP_RE = /^\s*"?sep=([^\r\n]?)/i;
const CSV_SEP_BAD_RE = /^(?:["']|[\p{L}\p{N}]|[\ud800-\udfff])?$/u;
const CSV_PASSES = 3;
const SVG_ROOT_RE = /<\s*(?:[\w.-]+:)?svg[\s>/]/i;
const SVG_ACTIVE_RE = new RegExp(
  '<\\s*(?:/\\s*)?(?:[\\w.-]+:)?(?:script|foreignObject|iframe|embed|object|audio|video|handler|listener)\\b'
  + '|<!ENTITY|<\\?xml-stylesheet'
  + '|\\son[a-z]+\\s*=|javascript\\s*:|vbscript\\s*:|@import|xml:base|image-set\\s*\\('
  + '|attributeName\\s*=\\s*["\']\\s*(?:xlink:)?href|\\\\', 'i');
const SVG_LINK_RE = /(?:href|src)\s*=\s*(?:["']\s*)?/gi;
const SVG_URL_RE = /url\(\s*(?:["']\s*)?/gi;
const SVG_INLINE_IMAGES = ['data:image/png;base64,', 'data:image/jpeg;base64,', 'data:image/gif;base64,'];
const SVG_DOCTYPE = '<!doctype';
const SVG_ENCODING_RE = /<\?xml[^>]*encoding\s*=\s*["']([^"']*)/i;
const XML_NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const _unescape = (s) => String(s).replace(/&(?:#[xX]([0-9A-Fa-f]{1,6})|#([0-9]{1,7})|(amp|lt|gt|quot|apos));?/g, (m, hex, dec, named) => {
  if (named) return XML_NAMED[named];
  const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
});

function zipEntries(b) {
  const from = Math.max(0, b.length - EOCD_SPAN);
  let at = -1;
  for (let i = b.length - 22; i >= from; i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { at = i; break; }
  }
  if (at < 0) return null;
  const count = b.readUInt16LE(at + 10);
  let p = b.readUInt32LE(at + 16);
  if (count > ZIP_ENTRIES || count === 0xffff || p === 0xffffffff) return null;
  const out = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const nameLen = b.readUInt16LE(p + 28);
    out.push({
      name: b.toString('utf8', p + 46, p + 46 + nameLen),
      flags: b.readUInt16LE(p + 8),
      method: b.readUInt16LE(p + 10),
      size: b.readUInt32LE(p + 20),
      offset: b.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}

function zipRead(b, e, max) {
  const p = e.offset;
  if (e.flags & 1) return null;
  if (p + 30 > b.length || b.readUInt32LE(p) !== 0x04034b50) return null;
  const nameLen = b.readUInt16LE(p + 26);
  if (b.toString('utf8', p + 30, p + 30 + nameLen) !== e.name) return null;
  const start = p + 30 + nameLen + b.readUInt16LE(p + 28);
  if (e.size === 0xffffffff || start + e.size > b.length) return null;
  const raw = b.subarray(start, start + e.size);
  if (e.method === 0) return raw.length > max ? null : raw;
  if (e.method !== 8) return null;
  try { return zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, max) }); } catch { return null; }
}

const _utf32 = (raw) => raw.length >= 4 && ((raw[0] === 0xff && raw[1] === 0xfe && raw[2] === 0 && raw[3] === 0) || (raw[0] === 0 && raw[1] === 0 && raw[2] === 0xfe && raw[3] === 0xff));

function _officeText(raw) {
  if ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0x3c && raw[1] === 0x00)) return new TextDecoder('utf-16le').decode(raw);
  if ((raw[0] === 0xfe && raw[1] === 0xff) || (raw[0] === 0x00 && raw[1] === 0x3c)) return new TextDecoder('utf-16be').decode(raw);
  return raw.toString('utf8');
}

function _officeStrip(text) {
  const open = { '<!--': true, '<?': true };
  const out = [];
  let at = 0;
  while (open['<!--'] || open['<?']) {
    const re = open['<!--'] && open['<?'] ? OFFICE_NOISE_RES.both : (open['<!--'] ? OFFICE_NOISE_RES.comment : OFFICE_NOISE_RES.pi);
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) break;
    const close = OFFICE_NOISE_ENDS[m[0]];
    const end = text.indexOf(close, m.index + m[0].length);
    if (end < 0) {
      open[m[0]] = false;
      out.push(text.slice(at, m.index + m[0].length));
      at = m.index + m[0].length;
      continue;
    }
    out.push(text.slice(at, m.index));
    at = end + close.length;
  }
  out.push(text.slice(at));
  return out.join('');
}

function _officeRels(text) {
  if (OFFICE_REL_MODE_RE.test(text)) return 'office_external';
  for (const m of text.matchAll(OFFICE_REL_TYPE_RE)) {
    const kind = m[1].trim().replace(/\/+$/, '').split('/').pop().toLowerCase();
    if (OFFICE_ACTIVE_RELS.has(kind)) return 'office_active';
    if (OFFICE_EXTERNAL_RELS.has(kind)) return 'office_external';
  }
  for (const m of text.matchAll(OFFICE_REL_TARGET_RE)) {
    const t = m[1].trim();
    if (t.includes(':') || t.startsWith('//') || t.startsWith('\\\\')) return 'office_external';
  }
  return null;
}

function _officePart(text) {
  if (OFFICE_OBJECT_RE.test(text)) return 'office_active';
  if (OFFICE_MAILMERGE_RE.test(text)) return 'office_external';
  const instr = [...text.matchAll(OFFICE_INSTR_RE)].map((m) => _unescape((m[1] || '') + (m[2] || '') + (m[3] || ''))).join('').toUpperCase();
  if (OFFICE_FIELD_ACTIVE_RE.test(instr)) return 'office_active';
  if (OFFICE_FIELD_EXTERNAL_RE.test(instr)) return 'office_external';
  for (const m of text.matchAll(OFFICE_FORMULA_RE)) {
    const f = _unescape(m[1]);
    if (OFFICE_FORMULA_ACTIVE_RE.test(f)) return 'office_active';
    if (OFFICE_FORMULA_EXTERNAL_RE.test(f)) return 'office_external';
  }
  for (const m of text.matchAll(OFFICE_ACTION_RE)) {
    const a = _unescape(m[1]).trim().toLowerCase();
    if (a && !OFFICE_ACTIONS_OK.some((ok) => a.startsWith(ok))) return 'office_active';
  }
  return null;
}

function officeType(b, { deep = true, depth = 0, budget = { left: OFFICE_READ_BYTES } } = {}) {
  let entries = null;
  try { entries = zipEntries(b); } catch { entries = null; }
  if (!entries) return { reason: 'type' };
  if (new Set(entries.map((e) => e.name.toLowerCase())).size !== entries.length) return { reason: 'type' };
  if (entries.some((e) => e.name.toLowerCase().split('/').pop() === 'vbaproject.bin')) return { reason: 'macro' };
  const ct = entries.find((e) => e.name === CONTENT_TYPES);
  let types = null;
  try { types = ct ? zipRead(b, ct, CONTENT_TYPES_BYTES) : null; } catch { types = null; }
  if (!types) return { reason: 'type' };
  const text = types.toString('latin1');
  const low = text.toLowerCase();
  if (low.includes('macroenabled') || low.includes('vbaproject')) return { reason: 'macro' };
  const names = new Set(entries.map((e) => e.name));
  const found = OFFICE_TYPES.find(([part, main]) => names.has(part) && text.includes(main));
  if (!found) return { reason: 'type' };
  if (!deep) return { type: found[2] };
  if (OFFICE_ACTIVE_TYPES.some((t) => low.includes(t))) return { reason: 'office_active' };
  for (const e of entries) {
    if (e.name.endsWith('/')) continue;
    const pkg = OFFICE_PACKAGE_RE.test(e.name);
    const printer = OFFICE_PRINTER_RE.test(e.name);
    if (!pkg && !printer && OFFICE_ACTIVE_PART_RE.test(e.name)) return { reason: 'office_active' };
    if (pkg && depth >= OFFICE_DEPTH) return { reason: 'office_active' };
    if (budget.left <= 0) return { reason: 'unchecked' };
    let raw = null;
    try { raw = zipRead(b, e, Math.min(budget.left, OFFICE_PART_BYTES)); } catch { raw = null; }
    if (!raw) return { reason: e.size > 0 ? 'unchecked' : 'type' };
    budget.left -= raw.length;
    if (pkg) {
      const inner = officeType(raw, { depth: depth + 1, budget });
      if (!inner.type) return { reason: inner.reason === 'type' ? 'office_active' : inner.reason };
      continue;
    }
    if (printer) continue;
    if (_utf32(raw)) return { reason: 'unchecked' };
    const decoded = _officeText(raw);
    if (OFFICE_DTD_RE.test(decoded)) return { reason: 'unchecked' };
    const part = _officeStrip(decoded);
    const why = (e.name.toLowerCase().endsWith('.rels') ? _officeRels(_unescape(part)) : null) || _officePart(part);
    if (why) return { reason: why };
  }
  return { type: found[2] };
}

const _pdfPlain = (s) => s.replace(PDF_ESCAPE_RE, (m, h) => String.fromCharCode(parseInt(h, 16)));
const _at = (re, s, at) => { re.lastIndex = at; return re.exec(s); };
const _spend = (left, n) => { left.n -= n; if (left.n < 0) throw new RangeError('scan'); };

function _pdfSkip(s, from, left) {
  const n = _at(PDF_SKIP_RE, s, from)[0].length;
  _spend(left, n);
  return from + n;
}

function _pdfStringEnd(s, from, left) {
  let at = from;
  let depth = 1;
  while (depth) {
    const m = _at(PDF_STRING_RE, s, at);
    if (!m) return -1;
    _spend(left, m.index + 1 - at);
    at = m.index + 1;
    if (m[0] === '\\') at += 1; else if (m[0] === '(') depth += 1; else depth -= 1;
  }
  return at;
}

function _pdfDict(s, from, left) {
  let at = _pdfSkip(s, from, left);
  if (!s.startsWith('<<', at)) return null;
  const start = at;
  const names = new Set();
  let depth = 0;
  for (;;) {
    if (s[at] === '<' && s[at + 1] !== '<' && s.indexOf('>', at) < 0) {
      _spend(left, s.length - at);
      return null;
    }
    const m = _at(PDF_TOKEN_RE, s, at);
    if (!m) return null;
    _spend(left, m[0].length);
    const tok = m[0];
    at += tok.length;
    if (tok === '<<') depth += 1;
    else if (tok === '>>') {
      depth -= 1;
      if (depth === 0) return { names, start, end: at };
    } else if (tok === '(') {
      at = _pdfStringEnd(s, at, left);
      if (at < 0) return null;
    } else if (tok[0] === '/') names.add(_pdfPlain(tok.slice(1)));
  }
}

function _pdfAtTable(s, offset) {
  if (offset >= s.length) return false;
  const at = offset + _at(PDF_SKIP_RE, s, offset)[0].length;
  return s.startsWith('xref', at) && PDF_TABLE_END.includes(s[at + 4]);
}

function _pdfPlainLayout(s, plain) {
  let found = false;
  for (const m of s.matchAll(PDF_STARTXREF_RE)) {
    if (m[1] == null || !_pdfAtTable(s, Number(m[1]))) return false;
    found = true;
  }
  if (!found) return false;
  for (const m of plain.matchAll(PDF_PREV_RE)) {
    if (m[1] == null) return false;
    if (m[2] == null && !_pdfAtTable(s, Number(m[1]))) return false;
  }
  const left = { n: PDF_SCAN_FACTOR * s.length + PDF_SCAN_SPARE };
  try {
    for (const m of s.matchAll(PDF_ANCHOR_RE)) {
      const got = _pdfDict(s, m.index + m[0].length, left);
      if (!got) continue;
      if (m[0] === 'trailer') {
        for (const p of _pdfPlain(s.slice(got.start, got.end)).matchAll(PDF_PREV_RE)) if (p[2] != null) return false;
      } else if (s.startsWith('stream', _pdfSkip(s, got.end, left))
        && PDF_PACKED_NAMES.some((pair) => pair.every((n) => got.names.has(n)))) return false;
    }
  } catch (e) {
    if (e instanceof RangeError) return false;
    throw e;
  }
  return true;
}

function pdfCheck(b) {
  const s = b.toString('latin1');
  const plain = _pdfPlain(s);
  if (PDF_ACTIVE_RE.test(plain)) return 'pdf_active';
  if (PDF_UNCHECKED_RE.test(plain)) return 'unchecked';
  if (!_pdfPlainLayout(s, plain)) return 'unchecked';
  return null;
}

const _csvCell = (field) => {
  const c = field.trim();
  if (c.length < 2 || !CSV_FORMULA_START.includes(c[0]) || CSV_NUMBER_RE.test(c)) return false;
  const at = c.search(CSV_SPLIT_RE);
  return at < 0 || !CSV_NUMBER_RE.test(c.slice(0, at).trim()) || CSV_CALL_RE.test(c);
};

function _csvDelimiters(text) {
  const named = CSV_SEP_RE.exec(text);
  if (!named) return CSV_DELIMITERS;
  const sep = named[1];
  if (CSV_SEP_BAD_RE.test(sep) || CSV_FORMULA_START.includes(sep)) return null;
  return CSV_DELIMITERS.includes(sep) ? CSV_DELIMITERS : [...CSV_DELIMITERS, sep];
}

function _csvMarks(text, d, marks) {
  const sep = d.charCodeAt(0);
  let from = 0;
  let quoted = false;
  let open = false;
  let close = -1;
  const end = (to) => {
    const mark = quoted ? from + 1 : from;
    const first = text.charCodeAt(mark);
    if (first > 32 && first < 127 && !CSV_FORMULA_START.includes(text[mark])) return;
    const field = quoted
      ? text.slice(mark, close < 0 ? to : close).replace(/""/g, '"') + (close < 0 ? '' : text.slice(close + 1, to))
      : text.slice(from, to);
    if (_csvCell(field)) marks.add(mark);
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (open) {
      if (ch !== 34) continue;
      if (text.charCodeAt(i + 1) === 34) i++; else { open = false; close = i; }
      continue;
    }
    if (ch === 34 && i === from) { open = true; quoted = true; continue; }
    if (ch === sep || ch === 10 || ch === 13) {
      end(i);
      from = i + 1;
      quoted = false;
      close = -1;
    }
  }
  end(text.length);
}

function _csvAllMarks(text, delimiters) {
  const marks = new Set();
  for (const d of delimiters) _csvMarks(text, d, marks);
  return [...marks].sort((a, b) => a - b);
}

function csvFormula(text) {
  const delimiters = _csvDelimiters(text);
  return !delimiters || _csvAllMarks(text, delimiters).length > 0;
}

function csvClean(text) {
  const delimiters = _csvDelimiters(text);
  if (!delimiters) return null;
  let out = text;
  for (let pass = 0; pass < CSV_PASSES; pass++) {
    const marks = _csvAllMarks(out, delimiters);
    if (!marks.length) return out;
    const parts = [];
    let last = 0;
    for (const at of marks) {
      parts.push(out.slice(last, at), CSV_QUOTE);
      last = at;
    }
    parts.push(out.slice(last));
    out = parts.join('');
  }
  return csvFormula(out) ? null : out;
}

function _svgDoctypeOk(text) {
  const low = text.toLowerCase();
  const at = low.indexOf(SVG_DOCTYPE);
  if (at < 0) return true;
  const end = text.indexOf('>', at);
  return end >= 0 && !text.slice(at, end).includes('[') && low.indexOf(SVG_DOCTYPE, at + 1) < 0;
}

function svgSafe(text) {
  const enc = SVG_ENCODING_RE.exec(text.slice(0, 200));
  if (enc && !['utf-8', 'utf8'].includes(enc[1].trim().toLowerCase())) return false;
  for (const t of [text, _unescape(text)]) {
    if (SVG_ACTIVE_RE.test(t) || !_svgDoctypeOk(t)) return false;
    for (const m of t.matchAll(SVG_LINK_RE)) {
      const after = m.index + m[0].length;
      const head = t.slice(after, after + 24).toLowerCase();
      if (t[after] !== '#' && !SVG_INLINE_IMAGES.some((p) => head.startsWith(p))) return false;
    }
    for (const m of t.matchAll(SVG_URL_RE)) {
      if (t[m.index + m[0].length] !== '#') return false;
    }
  }
  return true;
}

const _text = (b) => {
  if (b.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(b); } catch { return null; }
};

function contentCheck(type, b) {
  if (type === 'pdf') return pdfCheck(b);
  if (type === 'docx' || type === 'xlsx' || type === 'pptx') {
    const r = officeType(b);
    if (r.type) return r.type === type ? null : 'type';
    return r.reason;
  }
  if (type === 'svg' || type === 'csv' || type === 'txt') {
    const text = _text(b);
    if (text == null) return 'type';
    if (type === 'svg') {
      if (!text.trimStart().startsWith('<') || !SVG_ROOT_RE.test(text)) return 'type';
      return svgSafe(text) ? null : 'svg_active';
    }
    if (type === 'csv') return csvFormula(text) ? 'csv_formula' : null;
  }
  return null;
}

function csvSafe(b) {
  const text = _text(b);
  if (text == null) return b;
  const clean = csvClean(text);
  if (clean == null) return null;
  if (clean === text) return b;
  const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  return Buffer.concat([bom ? b.subarray(0, 3) : Buffer.alloc(0), Buffer.from(clean, 'utf8')]);
}

module.exports = { contentCheck, officeType, pdfCheck, csvFormula, csvClean, csvSafe, svgSafe, zipEntries, zipRead };
