'use strict';


let logger;
try { logger = require('./logger'); } catch { logger = console; }
const zlib = require('zlib');


function _rgbaToRgbPng(rgba, width, height) {
  const _crcTable = _rgbaToRgbPng._crc || (_rgbaToRgbPng._crc = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; }
    return t;
  })());
  const crc32 = (b) => { let c = ~0; for (let i = 0; i < b.length; i++) c = _crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (~c) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const ro = y * (1 + stride);
    raw[ro] = 0;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4, d = ro + 1 + x * 3;
      const a = rgba[s + 3] / 255;
      raw[d]     = Math.round(rgba[s]     * a + 255 * (1 - a));
      raw[d + 1] = Math.round(rgba[s + 1] * a + 255 * (1 - a));
      raw[d + 2] = Math.round(rgba[s + 2] * a + 255 * (1 - a));
    }
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function _downscaleRgba(rgba, width, height, maxDim) {
  const longest = Math.max(width, height);
  if (longest <= maxDim) return { data: rgba, width, height };
  const scale = maxDim / longest;
  const dw = Math.max(1, Math.round(width * scale));
  const dh = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(dw * dh * 4);
  const sxScale = width / dw, syScale = height / dh;
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = Math.floor(dy * syScale), sy1 = Math.min(height, Math.floor((dy + 1) * syScale) || sy0 + 1);
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = Math.floor(dx * sxScale), sx1 = Math.min(width, Math.floor((dx + 1) * sxScale) || sx0 + 1);
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const s = (sy * width + sx) * 4;
          r += rgba[s]; g += rgba[s + 1]; b += rgba[s + 2]; a += rgba[s + 3]; n++;
        }
      }
      const d = (dy * dw + dx) * 4;
      out[d] = r / n; out[d + 1] = g / n; out[d + 2] = b / n; out[d + 3] = a / n;
    }
  }
  return { data: out, width: dw, height: dh };
}

async function _toEmbeddableImage(buf) {
  if (!buf || !buf.length) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    try {
      const jpeg = require('jpeg-js');
      const raw = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
      const scaled = _downscaleRgba(raw.data, raw.width, raw.height, 1600);
      const png = _rgbaToRgbPng(scaled.data, scaled.width, scaled.height);
      const note = (scaled.width !== raw.width) ? ` (downscaled from ${raw.width}x${raw.height})` : '';
      logger.info('filegen', `image → RGB PNG for pdfkit (${scaled.width}x${scaled.height}, ${png.length}B)${note}`);
      return png;
    } catch (e) {
      logger.warn('filegen', `jpeg→png normalize failed (embedding original jpeg): ${e.message}`);
      return null;
    }
  }
  if (buf[0] === 0x89 && buf[1] === 0x50) return buf;
  return null;
}

function _imageDims(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      off += 2 + buf.readUInt16BE(off + 2);
    }
  }
  return null;
}

function _fitDims(buf, maxW, maxH) {
  const d = _imageDims(buf);
  if (!d || !d.width || !d.height) return { w: maxW, h: Math.round(maxW * 0.66) };
  const scale = Math.min(maxW / d.width, maxH / d.height, 1);
  return { w: Math.max(1, Math.round(d.width * scale)), h: Math.max(1, Math.round(d.height * scale)) };
}

function _resolveImage(imageField, images) {
  if (imageField == null || !Array.isArray(images) || !images.length) return null;
  const idx = typeof imageField === 'number' ? imageField : (Number(imageField.index) || 0);
  const entry = images[idx];
  if (!entry || !entry.buffer) return null;
  const caption = typeof imageField === 'object' ? imageField.caption : '';
  return { buffer: entry.buffer, caption: caption || '', index: idx };
}

function _specHasExplicitImage(spec) {
  if (spec && spec.image != null) return true;
  return ['sections', 'slides'].some(k => Array.isArray(spec && spec[k]) && spec[k].some(s => s && s.image != null));
}

function _sectionRefsImage(section) {
  const t = `${(section && section.heading) || ''} ${(section && section.body) || ''}`.toLowerCase();
  return /\b(image|images|photo|photos|picture|pictures|figure|illustration|visual|diagram|screenshot|graphic)\b/.test(t)
      || /\b(shown below|below shows|see below|pictured below|as shown|depicted)\b/.test(t);
}

function _makeImageCursor(images, used) {
  let i = 0;
  return () => {
    while (i < images.length && (used.has(i) || !images[i] || !images[i].buffer)) i++;
    return i < images.length ? i : -1;
  };
}


function generateCsv(spec) {
  if (spec.content) return Buffer.from(spec.content, 'utf8');
  const headers = (spec.headers || []).join(',');
  const rows = (spec.rows || []).map(r => r.map(cell => {
    const s = String(cell ?? '');
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(','));
  return Buffer.from([headers, ...rows].join('\n'), 'utf8');
}



function _parseInline(text) {
  const src = String(text == null ? '' : text);
  const segs = [];
  const re = /(\*\*|__)([\s\S]+?)\1|(\*)(?!\s)([\s\S]+?)(?<!\s)\*|`([^`]+)`/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) segs.push({ text: src.slice(last, m.index), bold: false, italic: false });
    if (m[1]) segs.push({ text: m[2], bold: true, italic: false });
    else if (m[3]) segs.push({ text: m[4], bold: false, italic: true });
    else if (m[5] != null) segs.push({ text: m[5], bold: false, italic: false });
    last = re.lastIndex;
  }
  if (last < src.length) segs.push({ text: src.slice(last), bold: false, italic: false });
  return segs.length ? segs : [{ text: src, bold: false, italic: false }];
}
const _mdIsTableRow = (line) => (line || '').includes('|');
const _mdIsTableSep = (line) => {
  const t = (line || '').trim();
  return t.includes('-') && /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(t);
};
function _mdSplitRow(line) {
  let s = (line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map(c => c.trim());
}
function _mdTableAt(lines, i) {
  if (!_mdIsTableRow(lines[i])) return null;
  let j;
  if (i + 1 < lines.length && _mdIsTableSep(lines[i + 1])) {
    const rows = [];
    j = i + 2;
    while (j < lines.length && _mdIsTableRow(lines[j]) && !_mdIsTableSep(lines[j])) rows.push(_mdSplitRow(lines[j++]));
    return { headers: _mdSplitRow(lines[i]), rows, next: j };
  }
  const width = _mdSplitRow(lines[i]).length;
  if (width < 2 || _mdIsTableSep(lines[i])) return null;
  j = i;
  while (j < lines.length && _mdIsTableRow(lines[j]) && !_mdIsTableSep(lines[j]) && _mdSplitRow(lines[j]).length === width) j++;
  const fenced = lines.slice(i, j).every((l) => /^\s*\|.*\|\s*$/.test(l));
  if (j - i < (fenced ? 2 : 3)) return null;
  const all = lines.slice(i, j).map(_mdSplitRow);
  return { headers: all[0], rows: all.slice(1), next: j };
}
const _cellKey = (c) => _parseInline(String(c == null ? '' : c)).map((x) => x.text).join('').replace(/\s+/g, ' ').trim().toLowerCase();
const _rowKey = (r) => (Array.isArray(r) ? r : [r]).map(_cellKey).join('\u0001');
function _sameTable(t, table) {
  if (!t || !table || typeof table !== 'object') return false;
  const rows = new Set((Array.isArray(table.rows) ? table.rows : []).map(_rowKey));
  const head = _rowKey(Array.isArray(table.headers) ? table.headers : []);
  const body = _rowKey(t.headers) === head ? t.rows : [t.headers, ...t.rows];
  return body.every((r) => rows.has(_rowKey(r)));
}
function _echoesTable(line, table) {
  if (!table || typeof table !== 'object' || !_mdIsTableRow(line) || _mdIsTableSep(line)) return false;
  const key = _rowKey(_mdSplitRow(line));
  return key === _rowKey(Array.isArray(table.headers) ? table.headers : []) || (Array.isArray(table.rows) ? table.rows : []).some((r) => _rowKey(r) === key);
}
function _splitBodyTables(body) {
  const lines = String(body == null ? '' : body).replace(/\r\n?/g, '\n').split('\n');
  const text = [];
  const tables = [];
  for (let i = 0; i < lines.length;) {
    const t = _mdTableAt(lines, i);
    if (t) { tables.push({ headers: t.headers, rows: t.rows }); i = t.next; } else text.push(lines[i++]);
  }
  return { text: text.join('\n'), tables };
}
function _listItems(v) {
  const list = Array.isArray(v) ? v : (typeof v === 'string' ? v.split('\n') : []);
  return list.map((b) => {
    const o = b && typeof b === 'object';
    const text = String(o ? (b.text == null ? '' : b.text) : (b == null ? '' : b)).trim();
    return { text, level: o ? Math.min(2, Math.max(0, Math.round(Number(b.level)) || 0)) : 0 };
  }).filter((b) => b.text);
}
function _noteBlock(v, second) {
  if (v == null) return null;
  const o = typeof v === 'object' && !Array.isArray(v);
  const text = String(o ? (v.text == null ? '' : v.text) : v).trim();
  const extra = o && v[second] != null ? String(v[second]).trim() : '';
  return text || extra ? { text, [second]: extra } : null;
}
function _figureItems(v) {
  return (Array.isArray(v) ? v : []).map((f) => (f && typeof f === 'object'
    ? { value: String(f.value == null ? '' : f.value).trim(), label: String(f.label == null ? '' : f.label).trim() }
    : { value: String(f == null ? '' : f).trim(), label: '' })).filter((f) => f.value);
}
const _headingLevel = (v) => Math.min(3, Math.max(1, Math.round(Number(v)) || 1));
const _hexColor = (v, fallback) => { const m = typeof v === 'string' && v.trim().match(/^#?([0-9a-f]{6})$/i); return m ? m[1].toUpperCase() : fallback; };
function _colWidths(widths, n) {
  const w = Array.isArray(widths) ? widths.map(Number) : [];
  if (w.length !== n || !w.every((x) => Number.isFinite(x) && x > 0)) return null;
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}
function _contrastText(hex) {
  const n = parseInt(hex, 16);
  return (((n >> 16) & 255) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 140 ? 'FFFFFF' : '000000';
}
const _PDF_FAMILIES = {
  sans: { regular: 'Helvetica', bold: 'Helvetica-Bold', italic: 'Helvetica-Oblique', boldItalic: 'Helvetica-BoldOblique' },
  serif: { regular: 'Times-Roman', bold: 'Times-Bold', italic: 'Times-Italic', boldItalic: 'Times-BoldItalic' },
  mono: { regular: 'Courier', bold: 'Courier-Bold', italic: 'Courier-Oblique', boldItalic: 'Courier-BoldOblique' },
};
const _PDF_STYLE = { Helvetica: 'regular', 'Helvetica-Bold': 'bold', 'Helvetica-Oblique': 'italic', 'Helvetica-BoldOblique': 'boldItalic' };

function _brandOf(kit) {
  if (!kit || typeof kit !== 'object') return null;
  const font = (v) => (typeof v === 'string' && /^[A-Za-z0-9 .'-]{1,40}$/.test(v.trim()) ? v.trim() : null);
  const headingFont = font(kit.headingFont), bodyFont = font(kit.bodyFont);
  const logo = kit.logo && Buffer.isBuffer(kit.logo.buffer) && _imageDims(kit.logo.buffer) ? kit.logo.buffer : null;
  const b = {
    primary: _hexColor(kit.primary, null),
    accent: _hexColor(kit.accent, null),
    headingFont,
    bodyFont,
    headingFamily: headingFont && _PDF_FAMILIES[kit.headingFamily] ? kit.headingFamily : null,
    bodyFamily: bodyFont && _PDF_FAMILIES[kit.bodyFamily] ? kit.bodyFamily : null,
    footer: typeof kit.footer === 'string' ? kit.footer.replace(/\s+/g, ' ').trim() : '',
    logo,
    logoOnEverySlide: kit.logoOnEverySlide === true,
  };
  return b.primary || b.accent || b.headingFont || b.bodyFont || b.footer || b.logo ? b : null;
}

function _pdfBrand(doc, brand) {
  const raw = doc.font.bind(doc);
  const body = brand.bodyFamily ? _PDF_FAMILIES[brand.bodyFamily] : null;
  const head = _PDF_FAMILIES[brand.headingFamily || brand.bodyFamily || 'sans'];
  if (body) doc.font = (name, ...rest) => raw(_PDF_STYLE[name] ? body[_PDF_STYLE[name]] : name, ...rest);
  doc._brand = {
    heading: (size) => { raw(head.bold); return doc.fontSize(size).fillColor(`#${brand.primary || '000000'}`); },
    primary: `#${brand.primary || '000000'}`,
    accent: brand.accent ? `#${brand.accent}` : null,
    footer: brand.footer,
  };
  if (body) doc.font('Helvetica');
}

function _pdfHead(doc, size) {
  return doc._brand ? doc._brand.heading(size) : doc.fontSize(size).font('Helvetica-Bold');
}

function _pdfHeadEnd(doc) {
  if (doc._brand) doc.fillColor('#000');
}

function _pdfLogo(doc, logo) {
  try {
    const { w, h } = _fitDims(logo, 150, 50);
    const x = doc.page.margins.left, y = doc.page.margins.top - 14;
    doc.image(logo, x, y, { width: w, height: h });
    doc.x = x;
    doc.y = y + h + 18;
  } catch (e) {
    logger.warn('filegen', `PDF logo not drawn: ${e.message}`);
  }
}

const _pdfFontFor = (s) => s.bold
  ? (s.italic ? 'Helvetica-BoldOblique' : 'Helvetica-Bold')
  : (s.italic ? 'Helvetica-Oblique' : 'Helvetica');

const _AR_CHAR = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const _AR_DIGIT = /[\u0660-\u0669\u06F0-\u06F9]/;
const _MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«' };

function arabicShare(text) {
  let ar = 0, all = 0;
  for (const ch of String(text == null ? '' : text)) {
    if (!/\p{L}/u.test(ch)) continue;
    all++;
    if (_AR_CHAR.test(ch)) ar++;
  }
  return all ? ar / all : 0;
}

const _hasArabic = (t) => _AR_CHAR.test(String(t == null ? '' : t));

function _direction(spec) {
  const d = spec && typeof spec.direction === 'string' ? spec.direction.trim().toLowerCase() : '';
  return d === 'auto' || d === 'rtl' ? d : null;
}

const _isRtl = (dir, text) => dir === 'rtl' || (dir === 'auto' && arabicShare(text) > 0.5);

const _AR_PDF_FONTS = { regular: 'NotoNaskhArabic-Regular.ttf', bold: 'NotoNaskhArabic-Bold.ttf' };
const _arPdfFeatures = () => ({ ccmp: false });

const _AR_FORMS = (() => {
  const m = new Map();
  const dual = [[0x0626, 0xFE89], [0x0628, 0xFE8F], [0x062A, 0xFE95], [0x062B, 0xFE99], [0x062C, 0xFE9D], [0x062D, 0xFEA1], [0x062E, 0xFEA5],
    [0x0633, 0xFEB1], [0x0634, 0xFEB5], [0x0635, 0xFEB9], [0x0636, 0xFEBD], [0x0637, 0xFEC1], [0x0638, 0xFEC5], [0x0639, 0xFEC9], [0x063A, 0xFECD],
    [0x0641, 0xFED1], [0x0642, 0xFED5], [0x0643, 0xFED9], [0x0644, 0xFEDD], [0x0645, 0xFEE1], [0x0646, 0xFEE5], [0x0647, 0xFEE9], [0x064A, 0xFEF1],
    [0x067E, 0xFB56], [0x0686, 0xFB7A], [0x06A9, 0xFB8E], [0x06AF, 0xFB92], [0x06CC, 0xFBFC]];
  const right = [[0x0622, 0xFE81], [0x0623, 0xFE83], [0x0624, 0xFE85], [0x0625, 0xFE87], [0x0627, 0xFE8D], [0x0629, 0xFE93], [0x062F, 0xFEA9],
    [0x0630, 0xFEAB], [0x0631, 0xFEAD], [0x0632, 0xFEAF], [0x0648, 0xFEED], [0x0649, 0xFEEF], [0x0671, 0xFB50], [0x0698, 0xFB8A]];
  for (const [c, b] of dual) m.set(c, { dual: true, iso: b, fina: b + 1, init: b + 2, medi: b + 3 });
  for (const [c, b] of right) m.set(c, { dual: false, iso: b, fina: b + 1 });
  m.set(0x0621, { dual: false, iso: 0xFE80, fina: 0xFE80, none: true });
  return m;
})();
const _LAM_ALEF = new Map([[0x0622, 0xFEF5], [0x0623, 0xFEF7], [0x0625, 0xFEF9], [0x0627, 0xFEFB]]);
const _isMark = (c) => (c >= 0x064B && c <= 0x065F) || c === 0x0670 || (c >= 0x06D6 && c <= 0x06ED);

function shapeArabic(text) {
  const cps = [...String(text)].map((c) => c.codePointAt(0));
  const joinsNext = (c) => c === 0x0640 || (_AR_FORMS.get(c) || {}).dual === true;
  const joinsPrev = (c) => c === 0x0640 || (_AR_FORMS.has(c) && !_AR_FORMS.get(c).none);
  const near = (i, step) => { let j = i + step; while (j >= 0 && j < cps.length && _isMark(cps[j])) j += step; return j >= 0 && j < cps.length ? j : -1; };
  const out = [];
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i];
    const f = _AR_FORMS.get(c);
    if (!f) { out.push(c); continue; }
    const p = near(i, -1), n = near(i, 1);
    const fromPrev = p >= 0 && joinsNext(cps[p]) && joinsPrev(c);
    if (c === 0x0644 && n === i + 1 && _LAM_ALEF.has(cps[n])) {
      out.push(_LAM_ALEF.get(cps[n]) + (fromPrev ? 1 : 0));
      i = n;
      continue;
    }
    const toNext = f.dual && n >= 0 && joinsPrev(cps[n]);
    out.push(fromPrev && toNext ? f.medi : fromPrev ? f.fina : toNext ? f.init : f.iso);
  }
  return String.fromCodePoint(...out);
}

function _pdfBidi(doc, dir) {
  if (!dir) return null;
  try {
    const fs = require('fs');
    const path = require('path');
    const files = Object.values(_AR_PDF_FONTS).map((f) => path.join(__dirname, 'assets', 'fonts', f));
    if (!files.every((f) => fs.existsSync(f))) {
      logger.warn('filegen', 'the Arabic PDF font is not here: Arabic text in this PDF is left as before');
      return null;
    }
    doc.registerFont('QM-Arabic', files[0]);
    doc.registerFont('QM-Arabic-Bold', files[1]);
    return { dir, regular: 'QM-Arabic', bold: 'QM-Arabic-Bold', used: new Set() };
  } catch (e) {
    logger.warn('filegen', `the Arabic PDF font could not be loaded: ${e.message}`);
    return null;
  }
}

const _usesBidi = (bx, text) => !!bx && (bx.dir === 'rtl' || _hasArabic(text));

function _bidiClass(ch) {
  if (/\s/.test(ch)) return 'S';
  if (/[0-9]/.test(ch) || _AR_DIGIT.test(ch)) return 'N';
  if (_AR_CHAR.test(ch)) return 'R';
  if (/[\p{L}\p{M}]/u.test(ch)) return 'L';
  return 'W';
}

function _bidiAtoms(segs) {
  const chars = [];
  for (const s of segs) for (const ch of String(s.text || '')) chars.push({ ch, cls: _bidiClass(ch), bold: !!s.bold, italic: !!s.italic });
  chars.forEach((c, i) => {
    if (c.cls !== 'W') return;
    const prev = chars[i - 1], next = chars[i + 1];
    if (prev && prev.cls === 'N' && ((next && next.cls === 'N' && /[.,:/\u066B\u066C]/.test(c.ch)) || /[%\u066A]/.test(c.ch))) c.cls = 'N';
  });
  const atoms = [];
  for (const c of chars) {
    const last = atoms[atoms.length - 1];
    const solo = c.cls === 'N' && _AR_DIGIT.test(c.ch);
    if (last && !solo && !last.solo && last.cls === c.cls && last.bold === c.bold && last.italic === c.italic) last.text += c.ch;
    else atoms.push({ text: c.ch, cls: c.cls, bold: c.bold, italic: c.italic, solo });
  }
  return atoms;
}

function _bidiLevels(atoms, rtl) {
  const edge = rtl ? 'R' : 'L';
  let prev = edge;
  const ctx = atoms.map((a) => {
    if (a.cls === 'R' || a.cls === 'L') { prev = a.cls; return a.cls; }
    if (a.cls === 'N') return prev === 'R' ? 'R' : 'L';
    return null;
  });
  return atoms.map((a, i) => {
    if (a.cls === 'R') return 1;
    if (a.cls === 'L') return rtl ? 2 : 0;
    if (a.cls === 'N') return rtl || ctx[i] === 'R' ? 2 : 0;
    let b = i - 1; while (b >= 0 && !ctx[b]) b--;
    let f = i + 1; while (f < atoms.length && !ctx[f]) f++;
    const before = b >= 0 ? ctx[b] : edge, after = f < atoms.length ? ctx[f] : edge;
    const side = before === after ? before : edge;
    return side === 'R' ? 1 : (rtl ? 2 : 0);
  });
}

function _visualOrder(levels) {
  const order = levels.map((_, i) => i);
  const odd = levels.filter((l) => l % 2);
  if (!odd.length) return order;
  const low = Math.min(...odd);
  for (let lv = Math.max(...levels); lv >= low; lv--) {
    for (let i = 0; i < order.length;) {
      if (levels[order[i]] < lv) { i++; continue; }
      let j = i;
      while (j < order.length && levels[order[j]] >= lv) j++;
      const part = order.slice(i, j).reverse();
      order.splice(i, part.length, ...part);
      i = j;
    }
  }
  return order;
}

const _isArabicAtom = (a) => a.cls === 'R' || (a.cls === 'N' && _AR_DIGIT.test(a.text));

function _bidiFont(a, bx) {
  return _isArabicAtom(a) ? (a.bold ? bx.bold : bx.regular) : _pdfFontFor(a);
}

function _pdfBidiFinish(bx) {
  if (!bx) return;
  for (const font of bx.used) {
    if (!font || !Array.isArray(font.unicode)) continue;
    font.unicode = font.unicode.map((cps) => {
      if (!Array.isArray(cps)) return cps;
      const base = [...String.fromCodePoint(...cps).normalize('NFKC')].map((c) => c.codePointAt(0));
      return base.length > 1 && base.every((c) => _AR_CHAR.test(String.fromCodePoint(c))) ? base.reverse() : base;
    });
  }
}

function _pdfBidiLayout(doc, segs, bx, { rtl, width, size, lineGap = 3 }) {
  const atoms = _bidiAtoms(segs);
  const levels = _bidiLevels(atoms, rtl);
  const measure = (a, i) => {
    const font = _bidiFont(a, bx);
    doc.font(font).fontSize(size);
    const arabic = _isArabicAtom(a);
    if (arabic) bx.used.add(doc._font);
    const odd = levels[i] % 2 === 1;
    const text = arabic ? shapeArabic(a.text) : a.cls === 'W' && odd ? [...a.text].map((c) => _MIRROR[c] || c).join('') : a.text;
    return { ...a, text, font, size, arabic, level: levels[i], w: doc.widthOfString(text, arabic ? { features: _arPdfFeatures() } : {}), asc: doc._font.ascender / 1000 * size, h: doc.currentLineHeight(true) };
  };
  const items = atoms.map(measure);
  const words = [];
  let cur = null;
  items.forEach((it) => {
    if (it.cls === 'S') { if (cur) { words.push(cur); cur = null; } words.push({ space: true, items: [it], w: it.w }); return; }
    if (!cur) cur = { space: false, items: [], w: 0 };
    cur.items.push(it); cur.w += it.w;
  });
  if (cur) words.push(cur);
  const widthOf = (it, text) => { doc.font(it.font).fontSize(size); return doc.widthOfString(text, it.arabic ? { features: _arPdfFeatures() } : {}); };
  const split = (wd) => {
    const out = [];
    let part = { space: false, items: [], w: 0 };
    for (const it of wd.items) {
      const clusters = [];
      for (const ch of it.text) {
        if (clusters.length && _isMark(ch.codePointAt(0))) clusters[clusters.length - 1] += ch;
        else clusters.push(ch);
      }
      let piece = '', pw = 0;
      const put = () => {
        if (piece) { const w = widthOf(it, piece); part.items.push({ ...it, text: piece, w }); part.w += w; }
        piece = ''; pw = 0;
      };
      for (const c of clusters) {
        const cw = widthOf(it, c);
        if (part.w + pw + cw > width && (part.items.length || piece)) { put(); out.push(part); part = { space: false, items: [], w: 0 }; }
        piece += c; pw += cw;
      }
      put();
    }
    if (part.items.length) out.push(part);
    return out;
  };
  const fitted = words.flatMap((wd) => (!wd.space && wd.w > width ? split(wd) : [wd]));
  const lines = [];
  let line = [], lw = 0;
  const flush = () => {
    while (line.length && line[line.length - 1].cls === 'S') line.pop();
    while (line.length && line[0].cls === 'S') line.shift();
    if (line.length) lines.push(line);
    line = []; lw = 0;
  };
  for (const wd of fitted) {
    if (wd.space) { if (line.length) { line.push(...wd.items); lw += wd.w; } continue; }
    if (line.length && lw + wd.w > width) flush();
    line.push(...wd.items); lw += wd.w;
  }
  flush();
  const fallbackH = (() => { doc.font('Helvetica').fontSize(size); return { h: doc.currentLineHeight(true), asc: doc._font.ascender / 1000 * size }; })();
  return lines.map((ln) => {
    const order = _visualOrder(ln.map((a) => a.level));
    let x = 0;
    const placed = new Array(ln.length);
    for (const i of order) { placed[i] = x; x += ln[i].w; }
    const asc = Math.max(fallbackH.asc, ...ln.map((a) => a.asc));
    const h = Math.max(fallbackH.h, ...ln.map((a) => a.h)) + lineGap;
    return { atoms: ln.map((a, i) => ({ ...a, x: placed[i] })), w: x, asc, h };
  });
}

function _pdfBidiDraw(doc, lines, { x, y, width, align, color = '#000', pageBreak = false }) {
  let top = y;
  for (const ln of lines) {
    if (pageBreak && top + ln.h > doc.page.height - doc.page.margins.bottom) { doc.addPage(); top = doc.page.margins.top; }
    const start = align === 'right' ? x + width - ln.w : align === 'center' ? x + (width - ln.w) / 2 : x;
    for (const a of ln.atoms) {
      if (a.cls === 'S') continue;
      doc.font(a.font).fontSize(a.size).fillColor(color);
      doc.text(a.text, start + a.x, top + ln.asc, { lineBreak: false, baseline: 'alphabetic', ...(a.arabic ? { features: _arPdfFeatures() } : {}) });
    }
    top += ln.h;
  }
  doc.x = doc.page.margins.left;
  doc.y = top;
  return top;
}

function _pdfBidiText(doc, text, bx, { size = 11, bold = false, indent = 0, prefix = null, align = null, lineGap = 3, color = '#000' } = {}) {
  const rtl = _isRtl(bx.dir, text);
  const segs = [];
  if (prefix) segs.push({ text: prefix, bold: false, italic: false });
  for (const s of _parseInline(text)) if (s.text) segs.push(bold ? { ...s, bold: true } : s);
  const left = doc.page.margins.left + (rtl ? 0 : indent);
  const width = doc.page.width - doc.page.margins.right - doc.page.margins.left - indent;
  const lines = _pdfBidiLayout(doc, segs, bx, { rtl, width, size, lineGap });
  return _pdfBidiDraw(doc, lines, { x: left, y: doc.y, width, align: align || (rtl ? 'right' : 'left'), color, pageBreak: true });
}

function _pdfBidiAt(doc, text, bx, { x, y, width, size, bold = false, align = null, color = '#000' }) {
  const rtl = _isRtl(bx.dir, text);
  const segs = _parseInline(String(text)).filter((s) => s.text).map((s) => (bold ? { ...s, bold: true } : s));
  const lines = _pdfBidiLayout(doc, segs, bx, { rtl, width, size, lineGap: 0 });
  return _pdfBidiDraw(doc, lines, { x, y, width, align: align || (rtl ? 'right' : 'left'), color });
}

const _pdfHeadColor = (doc) => (doc._brand && doc._brand.primary) || '#000';

function _pdfParagraph(doc, text, opts = {}, bx = null) {
  const { indent = 0, prefix = null } = opts;
  if (_usesBidi(bx, text)) { _pdfBidiText(doc, text, bx, { indent, prefix }); doc.moveDown(0.35); return; }
  const left = doc.page.margins.left + indent;
  const width = doc.page.width - doc.page.margins.right - left;
  const segs = [];
  if (prefix) segs.push({ text: prefix, font: 'Helvetica' });
  for (const s of _parseInline(text)) {
    if (s.text) segs.push({ text: s.text, font: _pdfFontFor(s) });
  }
  if (!segs.length) { doc.moveDown(0.35); return; }
  segs.forEach((seg, idx) => {
    const isLast = idx === segs.length - 1;
    doc.font(seg.font).fontSize(11).fillColor('#000');
    const o = { width, lineGap: 3, continued: !isLast };
    if (idx === 0) doc.text(seg.text, left, doc.y, o);
    else doc.text(seg.text, o);
  });
  doc.moveDown(0.35);
}

function _renderPdfBody(doc, body, opts = {}) {
  const bx = opts.bx || null;
  const lines = String(body || '').split('\n');
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const t = _mdTableAt(lines, i);
    if (t) {
      i = t.next;
      if (_sameTable(t, opts.table)) continue;
      _pdfTable(doc, t.headers, t.rows, {}, bx);
      doc.moveDown(0.4);
      continue;
    }
    if (_echoesTable(line, opts.table)) { i++; continue; }
    if (!line.trim()) { doc.moveDown(0.3); i++; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const b = line.match(/^\s*[*\-+]\s+(.*)$/);
    const n = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (h && _usesBidi(bx, h[2])) { _pdfBidiText(doc, h[2], bx, { size: 12, bold: true, color: _pdfHeadColor(doc) }); doc.moveDown(0.3); }
    else if (h) {
      if (doc._brand) doc._brand.heading(12); else doc.font('Helvetica-Bold').fontSize(12).fillColor('#000');
      doc.text(h[2], doc.page.margins.left, doc.y);
      _pdfHeadEnd(doc);
      doc.moveDown(0.3);
    }
    else if (b) _pdfParagraph(doc, b[1], { indent: 12, prefix: '•  ' }, bx);
    else if (n) _pdfParagraph(doc, n[2], { indent: 12, prefix: `${n[1]}.  ` }, bx);
    else _pdfParagraph(doc, line, {}, bx);
    i++;
  }
}

function _pdfSectionExtras(doc, section, bx = null) {
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.right - left;
  for (const b of _listItems(section.bullets)) _pdfParagraph(doc, b.text, { indent: 12 + b.level * 14, prefix: '•  ' }, bx);
  const counters = [0, 0, 0];
  for (const b of _listItems(section.numbered)) {
    counters[b.level] += 1;
    counters.fill(0, b.level + 1);
    _pdfParagraph(doc, b.text, { indent: 12 + b.level * 14, prefix: `${counters[b.level]}.  ` }, bx);
  }
  const callout = _noteBlock(section.callout, 'title');
  if (callout) {
    const text = [callout.title ? `**${callout.title}**` : '', callout.text].filter(Boolean).join('\n');
    doc.font('Helvetica').fontSize(11);
    const h = doc.heightOfString(_parseInline(text).map((x) => x.text).join(''), { width: width - 28, lineGap: 3 }) + 22;
    if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage();
    const y = doc.y;
    doc.rect(left, y, width, h).fillColor('#eef3f8').fill();
    doc.rect(left, y, 3, h).fillColor((doc._brand && doc._brand.accent) || '#2f5d8a').fill();
    doc.y = y + 9;
    for (const line of text.split('\n')) _pdfParagraph(doc, line, { indent: 14 }, bx);
    doc.y = Math.max(doc.y, y + h) + 8;
    doc.x = left;
  }
  const quote = _noteBlock(section.quote, 'by');
  if (quote) {
    if (quote.text) _pdfParagraph(doc, `*${quote.text.replace(/\*/g, '')}*`, { indent: 24 }, bx);
    if (quote.by && _usesBidi(bx, quote.by)) { _pdfBidiAt(doc, quote.by, bx, { x: left + 24, y: doc.y, width: width - 24, size: 9, color: '#666666' }); doc.moveDown(0.5); }
    else if (quote.by) { doc.font('Helvetica').fontSize(9).fillColor('#666666').text(quote.by, left + 24, doc.y, { width: width - 24 }); doc.fillColor('#000'); doc.moveDown(0.5); }
  }
  const figures = _figureItems(section.figures);
  for (let at = 0; at < figures.length; at += 4) {
    const row = figures.slice(at, at + 4);
    const w = width / row.length;
    if (doc.y + 70 > doc.page.height - doc.page.margins.bottom) doc.addPage();
    const y = doc.y + 6;
    let bottom = y;
    row.forEach((f, i) => {
      if (_usesBidi(bx, `${f.value} ${f.label}`)) {
        const v = _pdfBidiAt(doc, f.value, bx, { x: left + i * w, y, width: w - 8, size: 22, bold: true, align: 'center', color: (doc._brand && doc._brand.accent) || '#2f5d8a' });
        if (f.label) _pdfBidiAt(doc, f.label, bx, { x: left + i * w, y: v + 2, width: w - 8, size: 9, align: 'center', color: '#666666' });
        bottom = Math.max(bottom, doc.y);
        return;
      }
      doc.font('Helvetica-Bold').fontSize(22).fillColor((doc._brand && doc._brand.accent) || '#2f5d8a').text(f.value, left + i * w, y, { width: w - 8, align: 'center' });
      if (f.label) doc.font('Helvetica').fontSize(9).fillColor('#666666').text(f.label, left + i * w, doc.y + 2, { width: w - 8, align: 'center' });
      bottom = Math.max(bottom, doc.y);
    });
    doc.fillColor('#000');
    doc.x = left;
    doc.y = bottom + 12;
  }
}

function _pdfFurniture(doc, spec, bx = null) {
  const header = typeof spec.header === 'string' ? spec.header.trim() : '';
  const footer = typeof spec.footer === 'string' ? spec.footer.trim() : '';
  const line = doc._brand ? doc._brand.footer : '';
  if (!header && !footer && spec.pageNumbers !== true && !line) return;
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    if (spec.titlePage === true && i === 0 && range.count > 1) continue;
    doc.switchToPage(range.start + i);
    const m = doc.page.margins;
    const keep = { top: m.top, bottom: m.bottom };
    m.top = 0; m.bottom = 0;
    const width = doc.page.width - m.left - m.right;
    doc.font('Helvetica').fontSize(8).fillColor('#666666');
    const right = (t, y) => doc.text(t, m.left + width - doc.widthOfString(t), y, { lineBreak: false });
    const bidi = (t, y, align) => { _pdfBidiAt(doc, t, bx, { x: m.left, y, width, size: 8, align, color: '#666666' }); doc.font('Helvetica').fontSize(8).fillColor('#666666'); };
    if (header && _usesBidi(bx, header)) bidi(header, 24, 'right');
    else if (header) right(header, 24);
    const y = doc.page.height - 34;
    if (footer && _usesBidi(bx, footer)) bidi(footer, y, 'left');
    else if (footer) doc.text(footer, m.left, y, { lineBreak: false });
    if (spec.pageNumbers === true) right(`Page ${i + 1} of ${range.count}`, y);
    if (line && _usesBidi(bx, line)) bidi(line, footer || spec.pageNumbers === true ? y + 11 : y, 'left');
    else if (line) {
      const low = footer || spec.pageNumbers === true ? y + 11 : y;
      doc.fontSize(8);
      doc.fontSize(8 * Math.min(1, width / doc.widthOfString(line)));
      doc.text(line, m.left, low, { lineBreak: false });
    }
    doc.fillColor('#000');
    m.top = keep.top; m.bottom = keep.bottom;
  }
}

const _PDF_SCALES = [1, 0.92, 0.85, 0.78];

async function generatePdf(spec, images = [], brand = null) {
  const asked = Number.isInteger(spec.pages) && spec.pages > 0 ? spec.pages : null;
  let made;
  for (const scale of asked ? _PDF_SCALES : [1]) {
    made = await _buildPdf(spec, images, scale, brand);
    if (!asked || made.pages <= asked) break;
  }
  require('./fileSpecGuard').recordMade(made.buffer, { type: 'pdf', pages: made.pages, asked, titlePage: made.titlePage });
  return made.buffer;
}

function _buildPdf(spec, images, scale, brand) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const furniture = !!(spec.header || spec.footer || spec.pageNumbers === true || (brand && brand.footer));
    const doc = new PDFDocument({ margin: 50, size: 'A4', ...(furniture ? { bufferPages: true } : {}) });
    const chunks = [];
    let pages = 1;
    let titlePage = false;
    doc.on('pageAdded', () => { pages++; });
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), pages, titlePage }));
    doc.on('error', reject);
    if (scale !== 1) {
      const setSize = doc.fontSize.bind(doc);
      doc.fontSize = (n) => setSize(n * scale);
    }
    if (brand) _pdfBrand(doc, brand);
    if (brand && brand.logo) _pdfLogo(doc, brand.logo);

    const usedImages = new Set();
    const explicit = _specHasExplicitImage(spec);
    const nextImage = _makeImageCursor(images, usedImages);
    const bx = _pdfBidi(doc, _direction(spec));
    const sections = Array.isArray(spec.sections) ? spec.sections.filter((x) => x && typeof x === 'object') : [];
    const subtitle = typeof spec.subtitle === 'string' ? spec.subtitle.trim() : '';
    titlePage = spec.titlePage === true && !!spec.title && (sections.length > 0 || !!spec.content || images.length > 0);

    if (spec.title) {
      if (titlePage) doc.y = doc.page.height * 0.36;
      if (_usesBidi(bx, spec.title)) _pdfBidiText(doc, String(spec.title), bx, { size: titlePage ? 28 : 20, bold: true, align: 'center', color: _pdfHeadColor(doc) });
      else {
        _pdfHead(doc, titlePage ? 28 : 20).text(spec.title, { align: 'center' });
        _pdfHeadEnd(doc);
      }
      if (subtitle && _usesBidi(bx, subtitle)) { doc.moveDown(0.4); _pdfBidiText(doc, subtitle, bx, { size: titlePage ? 14 : 12, align: 'center', color: '#555555' }); }
      else if (subtitle) { doc.moveDown(0.4); doc.fontSize(titlePage ? 14 : 12).font('Helvetica').fillColor('#555555').text(subtitle, { align: 'center' }); doc.fillColor('#000'); }
      if (titlePage) doc.addPage(); else doc.moveDown(1);
    }

    let _firstSection = true;
    for (const section of sections) {
      if (section.heading) {
        if (!_firstSection) doc.moveDown(1.1);
        const hSize = [14, 12.5, 11.5][_headingLevel(section.level) - 1];
        if (_usesBidi(bx, section.heading)) _pdfBidiText(doc, String(section.heading), bx, { size: hSize, bold: true, color: _pdfHeadColor(doc) });
        else {
          _pdfHead(doc, hSize).text(section.heading);
          _pdfHeadEnd(doc);
        }
        doc.moveDown(0.45);
      }
      _firstSection = false;
      if (section.body) {
        _renderPdfBody(doc, section.body, { table: section.table, bx });
        doc.moveDown(0.3);
      }
      _pdfSectionExtras(doc, section, bx);
      if (section.table) {
        _pdfTable(doc, section.table.headers || [], section.table.rows || [], section.table, bx);
        doc.moveDown(0.6);
      }
      const secImg = _resolveImage(section.image, images);
      if (secImg) {
        _pdfImage(doc, secImg.buffer, secImg.caption); usedImages.add(secImg.index);
      } else if (!explicit && _sectionRefsImage(section)) {
        const i = nextImage();
        if (i >= 0) { _pdfImage(doc, images[i].buffer, ''); usedImages.add(i); }
      }
    }

    if (spec.content && !spec.sections) {
      _renderPdfBody(doc, spec.content, { bx });
    }

    const topImg = _resolveImage(spec.image, images);
    if (topImg) { _pdfImage(doc, topImg.buffer, topImg.caption); usedImages.add(topImg.index); }

    images.forEach((img, i) => {
      if (img && img.buffer && !usedImages.has(i)) _pdfImage(doc, img.buffer, '');
    });

    if (furniture) _pdfFurniture(doc, spec, bx);
    _pdfBidiFinish(bx);
    doc.end();
  });
}

function _imageFormat(buf) {
  if (!buf || buf.length < 4) return 'empty';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46) return 'webp';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'gif';
  return 'unknown';
}

function _pdfImage(doc, buffer, caption) {
  const fmt = _imageFormat(buffer);
  const d = _imageDims(buffer);
  try {
    const contentW = doc.page.width - 100;
    const bottom = doc.page.height - doc.page.margins.bottom;
    let remaining = bottom - doc.y;
    if (remaining < 140) { doc.addPage(); remaining = bottom - doc.y; }
    const maxH = Math.max(120, Math.min(360, remaining - 24));
    doc.image(buffer, { fit: [contentW, maxH], align: 'center' });
    doc.moveDown(0.4);
    if (caption) {
      doc.fontSize(9).font('Helvetica-Oblique').fillColor('#666666')
         .text(caption, { align: 'center' });
      doc.fillColor('#000000');
    }
    doc.moveDown(0.8);
    logger.info('filegen', `PDF image embedded OK — ${fmt} ${d ? d.width + 'x' + d.height : 'dims?'} ${buffer.length}B`);
  } catch (e) {
    logger.warn('filegen', `PDF image embed FAILED (${fmt} ${d ? d.width + 'x' + d.height : 'dims?'} ${buffer && buffer.length}B): ${e.message}`);
    try {
      doc.fontSize(9).font('Helvetica-Oblique').fillColor('#b00')
         .text(`[image could not be embedded — unsupported format: ${fmt}]`, { align: 'center' })
         .fillColor('#000000');
      doc.moveDown(0.4);
    } catch {}
  }
}

function _pdfTable(doc, headers, rows, opts = {}, bx = null) {
  const left = doc.page.margins.left;
  const tableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const nCols = Math.max(headers.length || 0, ...rows.map(r => r.length), 1);
  const share = _colWidths(opts.widths, nCols) || Array(nCols).fill(1 / nCols);
  const colWs = share.map((x) => x * tableW);
  const colXs = colWs.map((_, i) => left + colWs.slice(0, i).reduce((a, b) => a + b, 0));
  const headFill = `#${_hexColor(opts.headerFill, 'EEF0F4')}`;
  const headText = opts.headerFill && _hexColor(opts.headerFill, null) ? _contrastText(_hexColor(opts.headerFill, null)) : '000000';
  const pad = 4, fs = 9;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const plain = (c) => _parseInline(c).map(s => s.text).join('');
  const allText = [...headers, ...rows.flat()].map((c) => String(c ?? '')).join(' ');
  if (_usesBidi(bx, allText)) return _pdfBidiTable(doc, headers, rows, bx, { left, tableW, nCols, colWs, colXs, headFill, headText, pad, fs, bottom, flip: _isRtl(bx.dir, allText) });

  const rowHeight = (cells, header) => {
    doc.fontSize(fs).font(header ? 'Helvetica-Bold' : 'Helvetica');
    let mh = 0;
    for (let i = 0; i < nCols; i++) {
      const h = doc.heightOfString(plain(cells[i] ?? ''), { width: colWs[i] - pad * 2 });
      if (h > mh) mh = h;
    }
    return Math.max(mh + pad * 2, 16);
  };
  const drawRow = (cells, y, header) => {
    const h = rowHeight(cells, header);
    if (header) doc.rect(left, y, tableW, h).fillColor(headFill).fill();
    for (let i = 0; i < nCols; i++) {
      const x = colXs[i];
      const colW = colWs[i];
      doc.lineWidth(0.5).strokeColor('#c8ccd4').rect(x, y, colW, h).stroke();
      const segs = _parseInline(String(cells[i] ?? ''));
      let started = false;
      for (const s of segs) {
        const seg = header ? { ...s, bold: true } : s;
        doc.font(_pdfFontFor(seg)).fontSize(fs).fillColor(header ? `#${headText}` : '#000');
        if (!started) { doc.text(seg.text, x + pad, y + pad, { width: colW - pad * 2, continued: true }); started = true; }
        else doc.text(seg.text, { width: colW - pad * 2, continued: true });
      }
      if (started) doc.text('', { continued: false });
    }
    return y + h;
  };

  let y = doc.y;
  if (y + 28 > bottom()) { doc.addPage(); y = doc.y; }
  y = drawRow(headers, y, true);
  for (const row of rows) {
    if (y + rowHeight(row, false) > bottom()) { doc.addPage(); y = doc.y; y = drawRow(headers, y, true); }
    y = drawRow(row, y, false);
  }
  doc.y = y + 2;
  doc.x = left;
  doc.fillColor('#000').strokeColor('#000').lineWidth(1);
}


function _pdfBidiTable(doc, headers, rows, bx, { left, tableW, nCols, colWs, colXs, headFill, headText, pad, fs, bottom, flip }) {
  const layout = (cells, header) => {
    const laid = Array.from({ length: nCols }, (_, i) => String(cells[i] ?? '')).map((t, i) => {
      const rtl = _isRtl(bx.dir, t);
      const segs = _parseInline(t).filter((s) => s.text).map((s) => (header ? { ...s, bold: true } : s));
      return { rtl, lines: _pdfBidiLayout(doc, segs, bx, { rtl, width: colWs[i] - pad * 2, size: fs, lineGap: 0 }) };
    });
    const h = Math.max(16, ...laid.map((c) => c.lines.reduce((n, l) => n + l.h, 0) + pad * 2));
    return { laid, h };
  };
  const drawRow = (cells, y, header) => {
    const { laid, h } = layout(cells, header);
    if (header) doc.rect(left, y, tableW, h).fillColor(headFill).fill();
    laid.forEach((c, i) => {
      const colW = colWs[i];
      const x = flip ? left + tableW - (colXs[i] - left) - colW : colXs[i];
      doc.lineWidth(0.5).strokeColor('#c8ccd4').rect(x, y, colW, h).stroke();
      _pdfBidiDraw(doc, c.lines, { x: x + pad, y: y + pad, width: colW - pad * 2, align: c.rtl ? 'right' : 'left', color: header ? `#${headText}` : '#000' });
    });
    return y + h;
  };
  let y = doc.y;
  if (y + 28 > bottom()) { doc.addPage(); y = doc.y; }
  y = drawRow(headers, y, true);
  for (const row of rows) {
    if (y + layout(row, false).h > bottom()) { doc.addPage(); y = doc.y; y = drawRow(headers, y, true); }
    y = drawRow(row, y, false);
  }
  doc.y = y + 2;
  doc.x = left;
  doc.fillColor('#000').strokeColor('#000').lineWidth(1);
}


const _DOCX_ACCENT = '2F5D8A';

function _docxList(docx, items, numbering, dir = null) {
  const { Paragraph, TextRun } = docx;
  return items.map((b) => new Paragraph({
    ..._docxParaProps(dir, b.text),
    ...(numbering ? { numbering: { ...numbering, level: b.level } } : { bullet: { level: b.level } }),
    children: _docxInlineRuns(TextRun, b.text, false, 24, null, dir),
    spacing: { after: 60 },
  }));
}

function _docxCallout(docx, callout, accent = _DOCX_ACCENT, dir = null) {
  const { Paragraph, TextRun, BorderStyle, ShadingType } = docx;
  const box = {
    shading: { type: ShadingType.CLEAR, fill: 'EEF3F8', color: 'auto' },
    border: { left: { style: BorderStyle.SINGLE, size: 18, color: accent, space: 8 } },
    indent: { left: 240, right: 240 },
  };
  const lines = callout.text.split('\n').filter((l) => l.trim());
  const out = [];
  if (callout.title) out.push(new Paragraph({ ...box, ..._docxParaProps(dir, callout.title), keepNext: lines.length > 0, spacing: { before: 120, after: lines.length ? 40 : 120 }, children: _docxInlineRuns(TextRun, callout.title, true, 24, null, dir) }));
  lines.forEach((l, i) => out.push(new Paragraph({ ...box, ..._docxParaProps(dir, l), spacing: { before: i === 0 && !callout.title ? 120 : 0, after: i === lines.length - 1 ? 120 : 40 }, children: _docxInlineRuns(TextRun, l, false, 24, null, dir) })));
  return out;
}

function _docxQuote(docx, quote, dir = null) {
  const { Paragraph, TextRun, BorderStyle } = docx;
  const box = { border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'BBBBBB', space: 10 } }, indent: { left: 480, right: 480 } };
  const out = quote.text.split('\n').filter((l) => l.trim()).map((l) => new Paragraph({
    ...box, ..._docxParaProps(dir, l), spacing: { before: 60, after: 60 },
    children: _parseInline(l).map((x) => new TextRun({ text: x.text, bold: x.bold, italics: true, size: 24, ..._docxRunProps(dir, x.text) })),
  }));
  if (quote.by) out.push(new Paragraph({ ...box, ..._docxParaProps(dir, quote.by), spacing: { after: 120 }, children: [new TextRun({ text: quote.by, size: 20, color: '666666', ..._docxRunProps(dir, quote.by) })] }));
  return out;
}

function _docxFigures(docx, figures, accent = _DOCX_ACCENT, dir = null) {
  const { Table, TableRow, TableCell, Paragraph, TextRun, WidthType, BorderStyle, AlignmentType } = docx;
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const borders = { top: none, bottom: none, left: none, right: none };
  const out = [];
  for (let at = 0; at < figures.length; at += 4) {
    const row = figures.slice(at, at + 4);
    out.push(new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: { ...borders, insideHorizontal: none, insideVertical: none },
      columnWidths: row.map(() => Math.floor(9000 / row.length)),
      rows: [new TableRow({
        children: row.map((f) => new TableCell({
          borders,
          width: { size: Math.floor(100 / row.length), type: WidthType.PERCENTAGE },
          children: [
            new Paragraph({ ..._docxParaProps(dir, f.value), alignment: AlignmentType.CENTER, spacing: { before: 120, after: 20 }, children: [new TextRun({ text: f.value, bold: true, size: 44, color: accent, ..._docxRunProps(dir, f.value) })] }),
            new Paragraph({ ..._docxParaProps(dir, f.label), alignment: AlignmentType.CENTER, spacing: { after: 120 }, children: [new TextRun({ text: f.label, size: 18, color: '666666', ..._docxRunProps(dir, f.label) })] }),
          ],
        })),
      })],
    }));
    out.push(new Paragraph({ children: [new TextRun({ text: '', size: 8 })] }));
  }
  return out;
}

function _docxFurniture(docx, spec, brand) {
  const { Header, Footer, Paragraph, TextRun, PageNumber, AlignmentType, TabStopType, TabStopPosition, Tab } = docx;
  const header = typeof spec.header === 'string' ? spec.header.trim() : '';
  const footer = typeof spec.footer === 'string' ? spec.footer.trim() : '';
  const dir = _direction(spec);
  const out = {};
  if (header) out.headers = { default: new Header({ children: [new Paragraph({ ..._docxParaProps(dir, header), alignment: AlignmentType.RIGHT, children: [new TextRun({ text: header, size: 18, color: '666666', ..._docxRunProps(dir, header) })] })] }) };
  const line = brand ? brand.footer : '';
  if (footer || spec.pageNumbers === true || line) {
    const runs = [];
    if (footer) runs.push(new TextRun({ text: footer, size: 18, color: '666666', ..._docxRunProps(dir, footer) }));
    if (spec.pageNumbers === true) runs.push(new TextRun({ children: [new Tab(), 'Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], size: 18, color: '666666' }));
    const paras = [];
    if (runs.length) paras.push(new Paragraph({ tabStops: [{ type: TabStopType.RIGHT, position: TabStopPosition.MAX }], children: runs }));
    if (line) paras.push(new Paragraph({ ..._docxParaProps(dir, line), children: [new TextRun({ text: line, size: 16, color: '666666', ..._docxRunProps(dir, line) })] }));
    out.footers = { default: new Footer({ children: paras }) };
  }
  return out;
}

function _docxBrandStyles(brand) {
  const head = (size, color) => ({ run: { size, color: brand.primary || color, ...(brand.headingFont || brand.bodyFont ? { font: brand.headingFont || brand.bodyFont } : {}) } });
  return {
    default: {
      ...(brand.bodyFont ? { document: { run: { font: brand.bodyFont } } } : {}),
      title: { run: { size: 56, ...(brand.primary ? { color: brand.primary } : {}), ...(brand.headingFont || brand.bodyFont ? { font: brand.headingFont || brand.bodyFont } : {}) } },
      heading1: head(32, '2E74B5'),
      heading2: head(26, '2E74B5'),
      heading3: head(24, '1F4D78'),
    },
  };
}

function _docxLogo(docx, logo) {
  const { Paragraph, ImageRun } = docx;
  try {
    const { w, h } = _fitDims(logo, 180, 60);
    return [new Paragraph({ spacing: { after: 240 }, children: [new ImageRun({ data: logo, transformation: { width: w, height: h } })] })];
  } catch (e) {
    logger.warn('filegen', `DOCX logo not placed: ${e.message}`);
    return [];
  }
}

async function generateDocx(spec, images = [], brand = null) {
  const docx = require('docx');
  const { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType, PageBreak, PageOrientation, TableOfContents, LevelFormat } = docx;

  const children = [];
  const groups = [{ landscape: false, children }];
  let target = children;
  let lists = 0;
  const usedImages = new Set();
  const explicit = _specHasExplicitImage(spec);
  const nextImage = _makeImageCursor(images, usedImages);
  const dir = _direction(spec);
  const sections = Array.isArray(spec.sections) ? spec.sections.filter((x) => x && typeof x === 'object') : [];
  const subtitle = typeof spec.subtitle === 'string' ? spec.subtitle.trim() : '';
  const titlePage = spec.titlePage === true && !!spec.title && (sections.length > 0 || !!spec.content || images.length > 0);
  const toc = spec.toc === true && sections.some((x) => x.heading);
  const accent = (brand && brand.accent) || undefined;
  const bodyOpts = { dir, ...(brand ? { heading: { ...(brand.primary ? { color: brand.primary } : {}), ...(brand.headingFont ? { font: brand.headingFont } : {}) } } : {}) };

  if (brand && brand.logo) children.push(..._docxLogo(docx, brand.logo));
  if (spec.title) {
    children.push(new Paragraph({
      ..._docxText(TextRun, dir, spec.title),
      heading: HeadingLevel.TITLE,
      ...(titlePage ? { alignment: AlignmentType.CENTER, spacing: { before: 3600, after: 300 } } : { spacing: { after: 300 } }),
    }));
    if (subtitle) children.push(new Paragraph({ ..._docxParaProps(dir, subtitle), ...(titlePage ? { alignment: AlignmentType.CENTER } : {}), spacing: { after: 300 }, children: [new TextRun({ text: subtitle, size: 28, color: '555555', ..._docxRunProps(dir, subtitle) })] }));
    if (titlePage) children.push(new Paragraph({ children: [new PageBreak()] }));
  }
  if (toc) {
    children.push(new Paragraph({ spacing: { after: 160 }, children: [new TextRun({ text: 'Contents', bold: true, size: 32 })] }));
    const entries = sections.filter((x) => x.heading).map((x) => ({ title: String(x.heading), level: _headingLevel(x.level) }));
    children.push(new TableOfContents('Contents', { hyperlink: true, headingStyleRange: '1-3', cachedEntries: entries, beginDirty: false }));
    children.push(new Paragraph({ children: [new PageBreak()] }));
  }

  for (const section of sections) {
    const landscape = section.landscape === true;
    const group = groups[groups.length - 1];
    if (landscape !== group.landscape) {
      if (group.children.length) groups.push({ landscape, children: [] }); else group.landscape = landscape;
      target = groups[groups.length - 1].children;
    }
    if (section.heading) {
      target.push(new Paragraph({
        ..._docxText(TextRun, dir, section.heading),
        heading: HeadingLevel[`HEADING_${_headingLevel(section.level)}`],
        spacing: { before: 200, after: 100 },
      }));
    }
    if (section.body) {
      target.push(..._renderDocxBody(docx, section.body, { table: section.table, ...bodyOpts }));
    }
    target.push(..._docxList(docx, _listItems(section.bullets), null, dir));
    const numbered = _listItems(section.numbered);
    if (numbered.length) target.push(..._docxList(docx, numbered, { reference: 'numbered', instance: lists++ }, dir));
    const callout = _noteBlock(section.callout, 'title');
    if (callout) target.push(..._docxCallout(docx, callout, accent, dir));
    const quote = _noteBlock(section.quote, 'by');
    if (quote) target.push(..._docxQuote(docx, quote, dir));
    target.push(..._docxFigures(docx, _figureItems(section.figures), accent, dir));
    if (section.table) {
      target.push(_docxTable(section.table.headers || [], section.table.rows || [], section.table, dir));
    }
    if (section.diagram) target.push(...require('./diagramLayout').docxDiagram(docx, section.diagram, accent ? { ...((spec.theme && spec.theme.colors) || {}), accent } : (spec.theme && spec.theme.colors)), new Paragraph({ text: '' }));
    const secImg = _resolveImage(section.image, images);
    if (secImg) {
      target.push(..._docxImage(docx, secImg.buffer, secImg.caption)); usedImages.add(secImg.index);
    } else if (!explicit && _sectionRefsImage(section)) {
      const i = nextImage();
      if (i >= 0) { target.push(..._docxImage(docx, images[i].buffer, '')); usedImages.add(i); }
    }
  }

  if (spec.content && !spec.sections) {
    target.push(..._renderDocxBody(docx, spec.content, bodyOpts));
  }

  const topImg = _resolveImage(spec.image, images);
  if (topImg) { target.push(..._docxImage(docx, topImg.buffer, topImg.caption)); usedImages.add(topImg.index); }

  images.forEach((img, i) => {
    if (img && img.buffer && !usedImages.has(i)) target.push(..._docxImage(docx, img.buffer, ''));
  });

  const furniture = _docxFurniture(docx, spec, brand);
  const numbering = lists ? {
    numbering: {
      config: [{
        reference: 'numbered',
        levels: [0, 1, 2].map((level) => ({
          level, format: [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN][level], text: `%${level + 1}.`, alignment: AlignmentType.START,
          style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
        })),
      }],
    },
  } : {};
  const doc = new Document({
    ...(brand ? { styles: _docxBrandStyles(brand) } : {}),
    ...numbering,
    sections: groups.map((g, i) => {
      const page = g.landscape ? { page: { size: { orientation: PageOrientation.LANDSCAPE } } } : {};
      const first = titlePage && i === 0 && (furniture.headers || furniture.footers) ? { titlePage: true } : {};
      const properties = { ...page, ...first };
      return { ...(Object.keys(properties).length ? { properties } : {}), ...furniture, children: g.children };
    }),
  });
  const buffer = await Packer.toBuffer(doc);
  if (Number.isInteger(spec.pages) && spec.pages > 0) require('./fileSpecGuard').recordMade(buffer, { type: 'docx', asked: spec.pages });
  return buffer;
}

function _docxImage(docx, buffer, caption) {
  const { Paragraph, TextRun, ImageRun, AlignmentType } = docx;
  try {
    const { w, h } = _fitDims(buffer, 450, 340);
    const out = [new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: 60 },
      children: [new ImageRun({ data: buffer, transformation: { width: w, height: h } })],
    })];
    if (caption) {
      out.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 120 },
        children: [new TextRun({ text: caption, italics: true, size: 18, color: '666666' })],
      }));
    }
    return out;
  } catch (e) {
    logger.warn('filegen', `DOCX image embed failed: ${e.message}`);
    return [];
  }
}

const _DOCX_CS_FONT = 'Arial';

function _docxRunProps(dir, text, font = null) {
  if (!dir || !_hasArabic(text)) return {};
  const f = typeof font === 'string' && font ? { ascii: font, hAnsi: font, eastAsia: font } : {};
  return { rightToLeft: true, font: { ...f, cs: _DOCX_CS_FONT }, language: { bidirectional: 'ar-SA' } };
}

const _docxParaProps = (dir, text) => (dir && _isRtl(dir, text) ? { bidirectional: true } : {});

function _docxText(TextRun, dir, text) {
  if (!dir) return { text };
  const t = String(text);
  return { ..._docxParaProps(dir, t), children: [new TextRun({ text: t, ..._docxRunProps(dir, t) })] };
}

function _docxInlineRuns(TextRun, text, forceBold = false, size = 24, extra = null, dir = null) {
  return _parseInline(text).map(s => new TextRun({
    text: s.text, bold: forceBold || s.bold, italics: s.italic, size, ...(extra || {}), ..._docxRunProps(dir, s.text, extra && extra.font),
  }));
}

function _renderDocxBody(docx, body, opts = {}) {
  const dir = opts.dir || null;
  const { Paragraph, TextRun } = docx;
  const out = [];
  const lines = String(body || '').split('\n');
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const t = _mdTableAt(lines, i);
    if (t) {
      i = t.next;
      if (_sameTable(t, opts.table)) continue;
      out.push(_docxTable(t.headers, t.rows, {}, dir));
      out.push(new Paragraph({ children: [new TextRun({ text: '', size: 8 })] }));
      continue;
    }
    if (_echoesTable(line, opts.table)) { i++; continue; }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const b = line.match(/^\s*[*\-+]\s+(.*)$/);
    const n = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (h) out.push(new Paragraph({ ..._docxParaProps(dir, h[2]), children: _docxInlineRuns(TextRun, h[2], true, 26, opts.heading, dir), spacing: { before: 120, after: 60 } }));
    else if (b) out.push(new Paragraph({ ..._docxParaProps(dir, b[1]), bullet: { level: 0 }, children: _docxInlineRuns(TextRun, b[1], false, 24, null, dir), spacing: { after: 60 } }));
    else if (n) out.push(new Paragraph({ ..._docxParaProps(dir, n[2]), children: [new TextRun({ text: `${n[1]}.  `, size: 24 }), ..._docxInlineRuns(TextRun, n[2], false, 24, null, dir)], spacing: { after: 60 } }));
    else out.push(new Paragraph({ ..._docxParaProps(dir, line), children: _docxInlineRuns(TextRun, line, false, 24, null, dir), spacing: { after: 80 } }));
    i++;
  }
  return out;
}

function _docxTable(headers, rows, opts = {}, dir = null) {
  const docx = require('docx');
  const { Table, TableRow, TableCell, Paragraph, TextRun, WidthType, BorderStyle } = docx;
  const border = { style: BorderStyle.SINGLE, size: 1, color: 'CCCCCC' };
  const fill = _hexColor(opts.headerFill, null);
  const shading = { fill: fill || 'EEF0F4' };
  const headColor = fill ? _contrastText(fill) : null;
  const widths = _colWidths(opts.widths, Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 0));
  const runs = (text, header) => (header && headColor
    ? _parseInline(text).map((s) => new TextRun({ text: s.text, bold: true, italics: s.italic, size: 20, color: headColor, ..._docxRunProps(dir, s.text) }))
    : _docxInlineRuns(TextRun, text, header, 20, null, dir));
  const mkCell = (text, header = false, i = 0) => new TableCell({
    children: [new Paragraph({ ..._docxParaProps(dir, String(text ?? '')), children: runs(String(text ?? ''), header) })],
    borders: { top: border, bottom: border, left: border, right: border },
    ...(header ? { shading } : {}),
    ...(widths ? { width: { size: Math.round(widths[i] * 100), type: WidthType.PERCENTAGE } } : {}),
  });
  const allText = [...headers, ...rows.flat()].map((c) => String(c ?? '')).join(' ');

  return new Table({
    ...(dir && _isRtl(dir, allText) ? { visuallyRightToLeft: true } : {}),
    width: { size: 100, type: WidthType.PERCENTAGE },
    ...(widths ? { columnWidths: widths.map((w) => Math.round(w * 9000)) } : {}),
    rows: [
      new TableRow({ children: headers.map((h, i) => mkCell(h, true, i)), tableHeader: true }),
      ...rows.map(row => new TableRow({ children: row.map((c, i) => mkCell(c, false, i)) })),
    ],
  });
}


async function generateXlsx(spec, brand = null) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'QuickMind';
  wb.created = new Date();

  const sheets = spec.sheets || [{ name: 'Sheet1', headers: spec.headers, rows: spec.rows }];
  const dir = _direction(spec);

  for (const sh of sheets) {
    const sheetText = dir ? [...(sh.headers || []), ...(sh.rows || []).flat()].filter((v) => typeof v === 'string').join(' ') : '';
    const ws = wb.addWorksheet(sh.name || 'Sheet1', dir && _isRtl(dir, sheetText) ? { views: [{ rightToLeft: true }] } : undefined);
    if (sh.headers && sh.headers.length) {
      ws.addRow(sh.headers);
      const headerRow = ws.getRow(1);
      headerRow.font = { bold: true };
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: brand && brand.primary ? `FF${brand.primary}` : 'FF1E1E2E' } };
      headerRow.font = { bold: true, color: { argb: brand && brand.primary ? `FF${_contrastText(brand.primary)}` : 'FFFFFFFF' } };
      headerRow.commit();
    }
    for (const row of (sh.rows || [])) {
      ws.addRow(row);
    }
    ws.columns.forEach(col => {
      let max = 10;
      col.eachCell({ includeEmpty: false }, cell => {
        const len = String(cell.value ?? '').length;
        if (len > max) max = len;
      });
      col.width = Math.min(max + 2, 50);
    });
    if (dir) {
      ws.eachRow((row) => row.eachCell((cell) => {
        if (typeof cell.value === 'string' && _hasArabic(cell.value)) cell.alignment = { ...(cell.alignment || {}), readingOrder: 'rtl' };
      }));
    }
  }

  return wb.xlsx.writeBuffer();
}


const _mdLines = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n');
const _mdCell = (c) => _mdLines(c).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim();

function _mdTable(headers, rows) {
  const head = (Array.isArray(headers) ? headers : []).map(_mdCell);
  const body = (Array.isArray(rows) ? rows : []).map((r) => (Array.isArray(r) ? r : [r]).map(_mdCell));
  const width = Math.max(head.length, ...body.map((r) => r.length), 0);
  if (!width) return '';
  const pad = (cells) => cells.concat(Array(Math.max(0, width - cells.length)).fill('')).slice(0, width);
  const line = (cells) => `| ${pad(cells).join(' | ')} |`;
  return [line(head), line(Array(width).fill('---')), ...body.map(line)].join('\n');
}

function generateMarkdown(spec) {
  let text;
  if (typeof spec.content === 'string' && spec.content.trim()) {
    text = _mdLines(spec.content);
  } else {
    const parts = [];
    if (spec.title) parts.push(`# ${_mdLines(spec.title).trim()}`);
    for (const sec of Array.isArray(spec.sections) ? spec.sections : []) {
      if (!sec || typeof sec !== 'object') continue;
      if (sec.heading) parts.push(`## ${_mdLines(sec.heading).trim()}`);
      if (sec.body) parts.push(_mdLines(sec.body).trim());
      const bullets = _listItems(sec.bullets);
      if (bullets.length) parts.push(bullets.map((b) => `${'  '.repeat(b.level)}- ${b.text}`).join('\n'));
      const numbered = _listItems(sec.numbered);
      if (numbered.length) parts.push(numbered.map((b) => `${'   '.repeat(b.level)}1. ${b.text}`).join('\n'));
      for (const note of [_noteBlock(sec.callout, 'title'), _noteBlock(sec.quote, 'by')]) {
        if (note) parts.push([note.title ? `**${note.title}**` : '', ...note.text.split('\n'), note.by || ''].filter(Boolean).map((l) => `> ${l}`).join('\n'));
      }
      const figures = _figureItems(sec.figures);
      if (figures.length) parts.push(figures.map((f) => `- **${f.value}**${f.label ? ` ${f.label}` : ''}`).join('\n'));
      if (sec.table) parts.push(_mdTable(sec.table.headers, sec.table.rows));
    }
    if (spec.headers || spec.rows) parts.push(_mdTable(spec.headers, spec.rows));
    for (const sh of Array.isArray(spec.sheets) ? spec.sheets : []) {
      if (!sh) continue;
      if (sh.name) parts.push(`## ${_mdLines(sh.name).trim()}`);
      parts.push(_mdTable(sh.headers, sh.rows));
    }
    text = parts.filter(Boolean).join('\n\n');
  }
  return Buffer.from(`${text.replace(/\s+$/, '')}\n`, 'utf8');
}


const PPTX_LIMITS = { slides: 60, bullets: 14, text: 1500, tableRows: 12, tableCols: 10, cell: 300, series: 8, points: 60 };
const _PPT_CHARTS = { bar: 'bar', column: 'bar', col: 'bar', hbar: 'bar', line: 'line', area: 'area', pie: 'pie', doughnut: 'doughnut', donut: 'doughnut' };

function _pptText(v, max = PPTX_LIMITS.text) {
  if (v == null) return '';
  return String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function _pptRuns(line, opts) {
  const out = [];
  const parts = String(line).split(/\*\*(.+?)\*\*/);
  parts.forEach((p, i) => { if (p) out.push({ text: p, options: { ...opts, ...(i % 2 ? { bold: true } : {}) } }); });
  if (!out.length) out.push({ text: '', options: { ...opts } });
  return out;
}

function _pptParagraphs(slide) {
  const paras = [];
  const bullets = Array.isArray(slide.bullets) ? slide.bullets : (typeof slide.bullets === 'string' ? slide.bullets.split('\n') : []);
  for (const b of bullets.slice(0, PPTX_LIMITS.bullets)) {
    const text = _pptText(b && typeof b === 'object' ? b.text : b, 400).replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
    if (!text) continue;
    const level = b && typeof b === 'object' ? Math.min(3, Math.max(0, Number(b.level) || 0)) : 0;
    paras.push({ text, bullet: true, level });
  }
  for (const raw of _pptText(slide.body).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(\s*)(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (m) paras.push({ text: m[2], bullet: true, level: raw.match(/^\s{2,}/) ? 1 : 0 });
    else paras.push({ text: line.replace(/^#+\s*/, ''), bullet: false, level: 0 });
  }
  return paras.slice(0, PPTX_LIMITS.bullets + 6);
}

function _pptFitSize(paras, w, h, base) {
  let size = base;
  while (size > 11) {
    const perLine = Math.max(8, Math.floor((w * 72) / (size * 0.52)));
    const lines = paras.reduce((n, p) => n + Math.max(1, Math.ceil((p.text.length + (p.bullet ? 3 : 0)) / perLine)), 0);
    if (lines * size * 1.35 <= h * 72) break;
    size -= 1;
  }
  return size;
}

const _PPT_SCALE = { thousand: 1e3, k: 1e3, million: 1e6, mn: 1e6, billion: 1e9, bn: 1e9, trillion: 1e12, tn: 1e12 };
const _PPT_NUMBER_RE = /(-|\u2212)?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?:e([+-]?\d+)(?![\d.]))?(?:\s*(thousand|million|billion|trillion|mn|bn|tn|k)(?![a-z]))?/i;

function _pptNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v && typeof v === 'object' && !Array.isArray(v)) return _pptNumber(v.value != null ? v.value : v.y);
  const m = _PPT_NUMBER_RE.exec(String(v == null ? '' : v));
  if (!m) return null;
  const n = Number(`${m[2].replace(/,/g, '')}${m[3] || ''}${m[4] ? `e${m[4]}` : ''}`) * (m[5] ? _PPT_SCALE[m[5].toLowerCase()] : 1);
  return Number.isFinite(n) ? (m[1] ? -n : n) : null;
}

function _pptChartData(chart) {
  if (!chart || typeof chart !== 'object') return null;
  const kind = _PPT_CHARTS[String(chart.type || 'bar').toLowerCase()] ? String(chart.type || 'bar').toLowerCase() : 'bar';
  let labels = Array.isArray(chart.labels) ? chart.labels.slice(0, PPTX_LIMITS.points).map((l) => _pptText(l, 60)) : [];
  let series = Array.isArray(chart.series) ? chart.series : [];
  if (!series.length && Array.isArray(chart.values)) series = [{ name: chart.title || 'Series 1', values: chart.values }];
  series = series
    .map((s) => (s && !Array.isArray(s.values) && Array.isArray(s.data) ? { ...s, values: s.data } : s))
    .filter((s) => s && Array.isArray(s.values) && s.values.length).slice(0, PPTX_LIMITS.series);
  if (!series.length) return null;
  const n = Math.min(PPTX_LIMITS.points, Math.max(labels.length, ...series.map((s) => s.values.length)));
  if (labels.length < n) labels = labels.concat(Array.from({ length: n - labels.length }, (_, i) => String(labels.length + i + 1)));
  const round = kind === 'pie' || kind === 'doughnut';
  const data = (round ? series.slice(0, 1) : series).map((s, i) => ({
    name: _pptText(s.name, 60) || `Series ${i + 1}`,
    labels,
    values: Array.from({ length: n }, (_, j) => _pptNumber(s.values[j])),
  }));
  if (!data.some((d) => d.values.some((v) => v != null && v !== 0))) return null;
  for (const d of data) d.values = d.values.map((v) => (v == null ? 0 : v));
  return { kind, type: _PPT_CHARTS[kind], horizontal: kind === 'hbar' || chart.horizontal === true, round, data, title: _pptText(chart.title, 120) };
}

function _pptTableRows(table) {
  if (!table || typeof table !== 'object') return null;
  const headers = (Array.isArray(table.headers) ? table.headers : []).slice(0, PPTX_LIMITS.tableCols).map((c) => _pptText(c, PPTX_LIMITS.cell));
  const rows = (Array.isArray(table.rows) ? table.rows : []).map((r) => (Array.isArray(r) ? r : [r]).slice(0, PPTX_LIMITS.tableCols).map((c) => _pptText(c, PPTX_LIMITS.cell)));
  const width = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  if (!width) return null;
  const pad = (r) => r.concat(Array(Math.max(0, width - r.length)).fill(''));
  return { headers: headers.length ? pad(headers) : null, rows: rows.map(pad), width };
}

function _pptSlidesOf(spec) {
  if (Array.isArray(spec.slides) && spec.slides.length) return spec.slides.filter((s) => s && typeof s === 'object');
  if (Array.isArray(spec.sections) && spec.sections.length) {
    return spec.sections.filter((s) => s && typeof s === 'object').map((s) => {
      const notes = [_noteBlock(s.callout, 'title'), _noteBlock(s.quote, 'by')].filter(Boolean).map((n) => [n.title, n.text, n.by].filter(Boolean).join('\n'));
      const figures = _figureItems(s.figures).map((f) => `- ${f.value}${f.label ? ` ${f.label}` : ''}`);
      const body = [s.body, ...notes, ...figures].filter(Boolean).join('\n');
      const numbered = _listItems(s.numbered);
      const bullets = numbered.length ? [..._listItems(s.bullets), ...numbered] : s.bullets;
      return { title: s.heading, body: body || s.body, bullets, table: s.table, chart: s.chart, image: s.image, notes: s.notes, ...(s.diagram ? { layout: 'diagram', diagram: s.diagram } : {}) };
    });
  }
  if (typeof spec.content === 'string' && spec.content.trim()) return [{ title: '', body: spec.content }];
  return [];
}

function _pptBox(theme) {
  const L = require('./pptxTheme').LAYOUTS[theme.layout];
  const m = L.w > 11 ? 0.6 : 0.45;
  return { W: L.w, H: L.h, m, top: 1.45, bottom: L.h - 0.65 };
}

function _pptLogoSize(lg, kind) {
  return lg.small && kind === 'content' ? lg.small : lg;
}

function _pptLogoObject(theme, box, kind) {
  const lg = theme.logo;
  if (!lg || !lg.on.includes(kind)) return [];
  const { w, h } = _pptLogoSize(lg, kind);
  const x = lg.place.endsWith('left') ? box.m : box.W - box.m - w;
  const y = lg.place.startsWith('top') ? 0.3 : box.H - 0.3 - h;
  return [{ image: { x, y, w, h, data: lg.data } }];
}

function _pptBrandTheme(base, brand) {
  const colors = { ...base.colors, chart: base.colors.chart.slice() };
  if (brand.accent) {
    colors.accent = brand.accent;
    colors.sectionBackground = brand.accent;
    colors.sectionText = _contrastText(brand.accent);
    colors.chart[0] = brand.accent;
  }
  if (brand.primary) {
    colors.tableHeader = brand.primary;
    colors.tableHeaderText = _contrastText(brand.primary);
    colors.titleBackground = brand.primary;
    colors.titleText = _contrastText(brand.primary);
  }
  let logo = base.logo;
  if (brand.logo) {
    const d = _imageDims(brand.logo);
    const fit = (maxW, maxH) => { const k = Math.min(maxW / d.width, maxH / d.height); return { w: Math.round(d.width * k * 1000) / 1000, h: Math.round(d.height * k * 1000) / 1000 }; };
    colors.titleBackground = 'FFFFFF';
    colors.titleText = brand.primary || colors.text;
    logo = {
      data: `${_imageFormat(brand.logo) === 'jpeg' ? 'image/jpeg' : 'image/png'};base64,${brand.logo.toString('base64')}`,
      ...fit(2.4, 0.9),
      small: fit(1.3, 0.5),
      place: 'top-right',
      on: brand.logoOnEverySlide ? ['title', 'closing', 'content'] : ['title'],
    };
  }
  return {
    ...base,
    colors,
    fonts: { heading: brand.headingFont || brand.bodyFont || base.fonts.heading, body: brand.bodyFont || base.fonts.body },
    footer: { ...base.footer, text: brand.footer || base.footer.text },
    logo,
  };
}

function _pptMasters(pptx, theme, box, dir = null) {
  const C = theme.colors, F = theme.fonts, S = theme.sizes;
  const footer = [];
  const ft = theme.footer.text;
  if (ft) footer.push({ text: { text: ft, options: { x: box.m, y: box.H - 0.5, w: box.W * 0.6, h: 0.3, fontFace: F.body, fontSize: S.footer, color: C.muted, ...(dir && _isRtl(dir, ft) ? { align: 'right' } : {}), ...(dir && _hasArabic(ft) ? { fontFace: _PPT_AR_FONT, lang: 'ar-SA' } : {}) } } });
  const num = theme.footer.slideNumber ? { x: box.W - box.m - 0.8, y: box.H - 0.5, w: 0.8, h: 0.3, fontFace: F.body, fontSize: S.footer, color: C.muted, align: 'right' } : undefined;
  pptx.defineSlideMaster({ title: 'QM_TITLE', background: { color: C.titleBackground }, objects: _pptLogoObject(theme, box, 'title') });
  pptx.defineSlideMaster({ title: 'QM_SECTION', background: { color: C.sectionBackground }, objects: [..._pptLogoObject(theme, box, 'section'), ...footer.map((o) => ({ text: { ...o.text, options: { ...o.text.options, color: C.sectionText } } }))], ...(num ? { slideNumber: { ...num, color: C.sectionText } } : {}) });
  pptx.defineSlideMaster({
    title: 'QM_CONTENT',
    background: { color: C.background },
    objects: [
      { rect: { x: box.m, y: 1.22, w: 1.2, h: 0.06, fill: { color: C.accent }, line: { color: C.accent, width: 0 } } },
      ..._pptLogoObject(theme, box, 'content'),
      ...footer,
    ],
    ...(num ? { slideNumber: num } : {}),
  });
  pptx.defineSlideMaster({ title: 'QM_CLOSING', background: { color: C.titleBackground }, objects: _pptLogoObject(theme, box, 'closing') });
}

function _pptDir(dir, text) {
  return dir && _isRtl(dir, text) ? { rtlMode: true, align: 'right' } : {};
}

const _PPT_AR_FONT = 'Arial';

function _pptScript(text, opts, dir) {
  const t = String(text == null ? '' : text);
  if (!dir || !_hasArabic(t)) return [{ text: t, options: { ...opts } }];
  const re = new RegExp(`${_AR_CHAR.source}(?:[^\\p{L}]*${_AR_CHAR.source})*`, 'gu');
  const out = [];
  let last = 0;
  for (const m of t.matchAll(re)) {
    if (m.index > last) out.push({ text: t.slice(last, m.index), options: { ...opts } });
    out.push({ text: m[0], options: { ...opts, fontFace: _PPT_AR_FONT, lang: 'ar-SA' } });
    last = m.index + m[0].length;
  }
  if (last < t.length) out.push({ text: t.slice(last), options: { ...opts } });
  return out;
}

const _pptTextOf = (dir, text) => (dir && _hasArabic(text) ? _pptScript(text, _pptDir(dir, text), dir) : text);

function _pptCoverSlide(pptx, theme, box, master, title, subtitle, dir = null) {
  const C = theme.colors, F = theme.fonts, S = theme.sizes;
  const s = pptx.addSlide({ masterName: master });
  const color = master === 'QM_SECTION' ? C.sectionText : C.titleText;
  const size = master === 'QM_SECTION' ? S.heading + 4 : S.title;
  s.addText(_pptTextOf(dir, title || ' '), { x: box.m, y: box.H * 0.3, w: box.W - box.m * 2, h: box.H * 0.25, fontFace: F.heading, fontSize: title && title.length > 60 ? Math.round(size * 0.75) : size, bold: true, color, valign: 'bottom', fit: 'shrink', ..._pptDir(dir, title) });
  if (subtitle) s.addText(_pptTextOf(dir, subtitle), { x: box.m, y: box.H * 0.57, w: box.W - box.m * 2, h: box.H * 0.18, fontFace: F.body, fontSize: S.subtitle, color, valign: 'top', fit: 'shrink', ..._pptDir(dir, subtitle) });
  return s;
}

function _pptAddText(slide, paras, theme, area, dir = null) {
  if (!paras.length) return;
  const C = theme.colors, F = theme.fonts;
  const size = _pptFitSize(paras, area.w, area.h, theme.sizes.body);
  const runs = [];
  paras.forEach((p, i) => {
    const opts = { breakLine: i < paras.length - 1, ...(p.bullet ? { bullet: { indent: Math.round(size * 0.9) }, indentLevel: p.level } : {}), paraSpaceAfter: Math.round(size * 0.35), ..._pptDir(dir, p.text) };
    const r = _pptRuns(p.text, opts).flatMap((x) => _pptScript(x.text, x.options, dir));
    r.forEach((x, j) => { if (j < r.length - 1) x.options = { ...x.options, breakLine: false }; });
    runs.push(...r);
  });
  slide.addText(runs, { x: area.x, y: area.y, w: area.w, h: area.h, fontFace: F.body, fontSize: size, color: C.text, valign: 'top', fit: 'shrink' });
}

function _pptAddTable(slide, t, theme, area, dir = null) {
  const C = theme.colors, F = theme.fonts;
  const rows = [];
  const cell = (text, head) => ({ text: _pptTextOf(dir, text), options: { ...(head ? { bold: true, color: C.tableHeaderText, fill: { color: C.tableHeader } } : {}), ..._pptDir(dir, text) } });
  if (t.headers) rows.push(t.headers.map((h) => cell(h, true)));
  t.rows.forEach((r, i) => rows.push(r.map((v) => ({ text: _pptTextOf(dir, v), options: { ...(i % 2 ? { fill: { color: C.tableStripe } } : {}), ..._pptDir(dir, v) } }))));
  const fontSize = Math.max(9, Math.min(theme.sizes.body - 4, Math.floor((area.h * 72) / (rows.length * 2.1))));
  slide.addTable(rows, { x: area.x, y: area.y, w: area.w, colW: Array(t.width).fill(area.w / t.width), fontFace: F.body, fontSize, color: C.text, border: { type: 'solid', pt: 0.75, color: C.tableBorder }, valign: 'middle', margin: 0.05 });
}

function _pptAddChart(pptx, slide, ch, theme, area) {
  const C = theme.colors, F = theme.fonts;
  const opts = {
    x: area.x, y: area.y, w: area.w, h: area.h,
    chartColors: Array.from({ length: ch.round ? ch.data[0].values.length : ch.data.length }, (_, i) => C.chart[i % C.chart.length]),
    showLegend: ch.round || ch.data.length > 1,
    legendPos: 'b',
    legendFontFace: F.body,
    legendColor: C.text,
    showTitle: !!ch.title,
    title: ch.title || undefined,
    titleFontFace: F.heading,
    titleColor: C.text,
    titleFontSize: 14,
  };
  if (ch.round) {
    Object.assign(opts, { showPercent: true, showValue: false, dataLabelColor: 'FFFFFF', dataLabelFontFace: F.body });
    if (ch.type === 'doughnut') opts.holeSize = 55;
  } else {
    Object.assign(opts, {
      catAxisLabelColor: C.muted, valAxisLabelColor: C.muted, catAxisLabelFontFace: F.body, valAxisLabelFontFace: F.body,
      valGridLine: { color: C.tableBorder, size: 0.5 }, catGridLine: { style: 'none' },
    });
    if (ch.type === 'bar') opts.barDir = ch.horizontal ? 'bar' : 'col';
    if (ch.type === 'line') opts.lineSize = 2;
  }
  slide.addChart(pptx.ChartType[ch.type], ch.data, opts);
}

function _pptAddImage(slide, img, theme, area) {
  const fmt = _imageFormat(img.buffer);
  if (fmt !== 'png' && fmt !== 'jpeg') return;
  const d = _imageDims(img.buffer);
  const capH = img.caption ? 0.4 : 0;
  const boxH = Math.max(0.5, area.h - capH);
  const ratio = d && d.width && d.height ? d.width / d.height : 1.5;
  let w = area.w, h = w / ratio;
  if (h > boxH) { h = boxH; w = h * ratio; }
  const x = area.x + (area.w - w) / 2;
  const mime = fmt === 'jpeg' ? 'image/jpeg' : 'image/png';
  slide.addImage({ data: `${mime};base64,${img.buffer.toString('base64')}`, x, y: area.y, w, h });
  if (img.caption) slide.addText(_pptText(img.caption, 200), { x: area.x, y: area.y + h + 0.05, w: area.w, h: 0.35, fontFace: theme.fonts.body, fontSize: 12, italic: true, color: theme.colors.muted, align: 'center' });
}

const _PPT_LAYOUTS = new Set(['title', 'section', 'closing', 'bullets', 'twocolumns', 'picture', 'bignumber', 'table', 'chart', 'diagram']);
const _pptLayout = (v) => { const k = String(v == null ? '' : v).toLowerCase().replace(/[^a-z]/g, ''); return _PPT_LAYOUTS.has(k) ? k : ''; };

function _pptColumn(v) {
  const list = Array.isArray(v) ? v : (typeof v === 'string' ? v.split('\n') : []);
  const bullet = Array.isArray(v);
  return list.slice(0, PPTX_LIMITS.bullets).map((b) => {
    const o = b && typeof b === 'object';
    const text = _pptText(o ? b.text : b, 400).replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
    return { text, bullet, level: o ? Math.min(3, Math.max(0, Number(b.level) || 0)) : 0 };
  }).filter((p) => p.text);
}

function _pptThemeWith(base, over) {
  if (!over || typeof over !== 'object') return base;
  const c = over.colors && typeof over.colors === 'object' ? over.colors : {};
  const f = over.fonts && typeof over.fonts === 'object' ? over.fonts : {};
  const colors = { ...base.colors, chart: base.colors.chart.slice() };
  for (const k of Object.keys(base.colors)) {
    if (k !== 'chart') colors[k] = _hexColor(c[k], base.colors[k]);
  }
  if (colors.accent !== base.colors.accent) {
    for (const k of ['sectionBackground', 'tableHeader']) {
      if (!_hexColor(c[k], null) && base.colors[k] === base.colors.accent) colors[k] = colors.accent;
    }
    if (colors.chart[0] === base.colors.accent) colors.chart[0] = colors.accent;
  }
  const chart = Array.isArray(c.chart) ? c.chart.map((x) => _hexColor(x, null)).filter(Boolean).slice(0, 12) : [];
  if (chart.length) colors.chart = chart;
  const font = (v, fallback) => (typeof v === 'string' && /^[A-Za-z0-9 .'-]{1,40}$/.test(v.trim()) ? v.trim() : fallback);
  return { ...base, colors, fonts: { heading: font(f.heading, base.fonts.heading), body: font(f.body, base.fonts.body) } };
}

function _pptHeadline(slide, text, theme, area, opts = {}) {
  const size = _pptFitSize([{ text, bullet: false }], area.w, area.h, opts.size || theme.sizes.body);
  const rtl = _pptDir(opts.dir, text);
  slide.addText(_pptTextOf(opts.dir, text), { x: area.x, y: area.y, w: area.w, h: area.h, fontFace: opts.heading ? theme.fonts.heading : theme.fonts.body, fontSize: size, bold: !!opts.bold, color: opts.color || theme.colors.text, ...rtl, align: opts.align || rtl.align || 'left', valign: opts.valign || 'middle', fit: 'shrink' });
}

function _pptSpecial(slide, s, theme, area) {
  const gap = 0.3;
  const rest = s.paras.length || s.chart || s.table || s.image;
  if (s.layout === 'bignumber' && s.number) {
    const h = rest ? area.h * 0.5 : area.h;
    const labelH = s.label ? Math.min(0.9, h * 0.3) : 0;
    const numH = h - labelH;
    _pptHeadline(slide, s.number, theme, { x: area.x, y: area.y, w: area.w, h: numH }, { size: Math.min(96, Math.floor(numH * 72 / 1.4)), bold: true, heading: true, color: theme.colors.accent, align: 'center', valign: rest ? 'middle' : 'bottom', dir: s.dir });
    if (s.label) _pptHeadline(slide, s.label, theme, { x: area.x, y: area.y + numH, w: area.w, h: labelH }, { size: theme.sizes.subtitle, color: theme.colors.muted, align: 'center', valign: 'top', dir: s.dir });
    return rest ? { x: area.x, y: area.y + h + gap, w: area.w, h: area.h - h - gap } : null;
  }
  if (s.layout === 'twocolumns' && (s.left.length || s.right.length)) {
    const h = rest ? area.h * 0.58 : area.h;
    const w = (area.w - gap) / 2;
    const headH = s.leftTitle || s.rightTitle ? 0.5 : 0;
    [[s.leftTitle, s.left, area.x], [s.rightTitle, s.right, area.x + w + gap]].forEach(([title, paras, x]) => {
      if (title) _pptHeadline(slide, title, theme, { x, y: area.y, w, h: headH }, { size: theme.sizes.body + 2, bold: true, heading: true, color: theme.colors.accent, valign: 'bottom', dir: s.dir });
      _pptAddText(slide, paras, theme, { x, y: area.y + headH + (headH ? 0.1 : 0), w, h: h - headH - (headH ? 0.1 : 0) }, s.dir);
    });
    return rest ? { x: area.x, y: area.y + h + gap, w: area.w, h: area.h - h - gap } : null;
  }
  return area;
}

function _pptContentSlide(pptx, theme, box, s) {
  const C = theme.colors, F = theme.fonts, S = theme.sizes;
  const slide = pptx.addSlide({ masterName: 'QM_CONTENT' });
  const titleW = box.W - box.m * 2 - (theme.logo && theme.logo.on.includes('content') && theme.logo.place === 'top-right' ? _pptLogoSize(theme.logo, 'content').w + 0.2 : 0);
  if (s.title) slide.addText(_pptTextOf(s.dir, s.title), { x: box.m, y: 0.3, w: titleW, h: 0.85, fontFace: F.heading, fontSize: s.title.length > 55 ? Math.round(S.heading * 0.78) : S.heading, bold: true, color: C.text, valign: 'bottom', fit: 'shrink', ..._pptDir(s.dir, s.title) });
  const area = s.layout ? _pptSpecial(slide, s, theme, { x: box.m, y: box.top, w: box.W - box.m * 2, h: box.bottom - box.top }) : { x: box.m, y: box.top, w: box.W - box.m * 2, h: box.bottom - box.top };
  if (!area) { if (s.notes) slide.addNotes(s.notes); return slide; }
  const visuals = [];
  if (s.chart) visuals.push((a) => _pptAddChart(pptx, slide, s.chart, theme, a));
  if (s.table) visuals.push((a) => _pptAddTable(slide, s.table, theme, a, s.dir));
  if (s.image) visuals.push((a) => _pptAddImage(slide, s.image, theme, a));
  if (s.diagram) visuals.push((a) => require('./diagramLayout').drawPptDiagram(slide, s.diagram, theme, a));
  const gap = 0.3;
  let vArea = area;
  const stacked = s.layout === 'picture' || s.layout === 'table' || s.layout === 'chart' || s.layout === 'bignumber' || s.layout === 'twocolumns' || s.layout === 'diagram';
  if (s.paras.length && visuals.length && stacked) {
    const size = _pptFitSize(s.paras, area.w, area.h * 0.3, theme.sizes.body - 2);
    const th = Math.min(area.h * 0.3, Math.max(0.5, (s.paras.length * size * 1.6) / 72));
    vArea = { x: area.x, y: area.y, w: area.w, h: area.h - th - gap };
    _pptAddText(slide, s.paras, theme, { x: area.x, y: area.y + vArea.h + gap, w: area.w, h: th }, s.dir);
  } else if (s.paras.length && visuals.length) {
    const tw = area.w * 0.42;
    _pptAddText(slide, s.paras, theme, { x: area.x, y: area.y, w: tw, h: area.h }, s.dir);
    vArea = { x: area.x + tw + gap, y: area.y, w: area.w - tw - gap, h: area.h };
  } else if (s.paras.length) {
    _pptAddText(slide, s.paras, theme, area, s.dir);
  }
  if (visuals.length) {
    const each = (vArea.h - gap * (visuals.length - 1)) / visuals.length;
    visuals.forEach((draw, i) => draw({ x: vArea.x, y: vArea.y + i * (each + gap), w: vArea.w, h: each }));
  }
  if (s.notes) slide.addNotes(s.notes);
  return slide;
}

async function generatePptx(spec, images = [], { theme } = {}) {
  const PptxGenJS = require('pptxgenjs');
  const th = _pptThemeWith(theme || require('./pptxTheme').loadTheme(), spec.theme);
  const pptx = new PptxGenJS();
  pptx.layout = th.layout;
  pptx.author = 'QuickMind';
  pptx.title = _pptText(spec.title, 200) || 'Presentation';
  pptx.theme = { headFontFace: th.fonts.heading, bodyFontFace: th.fonts.body };
  const box = _pptBox(th);
  const dir = _direction(spec);
  _pptMasters(pptx, th, box, dir);
  const texts = [];

  const usedImages = new Set();
  const explicit = _specHasExplicitImage(spec);
  const nextImage = _makeImageCursor(images, usedImages);
  let count = 0;
  const room = () => count < PPTX_LIMITS.slides;

  const title = _pptText(spec.title, 200);
  if (title) { texts.push(title, _pptText(spec.subtitle, 300)); _pptCoverSlide(pptx, th, box, 'QM_TITLE', title, _pptText(spec.subtitle, 300), dir); count++; }

  for (const raw of _pptSlidesOf(spec)) {
    if (!room()) break;
    const layout = _pptLayout(raw.layout);
    const sTitle = _pptText(raw.title || raw.heading, 200);
    if (layout === 'title' || layout === 'section' || layout === 'closing') {
      texts.push(sTitle, _pptText(raw.subtitle || raw.body, 300));
      const s = _pptCoverSlide(pptx, th, box, layout === 'section' ? 'QM_SECTION' : layout === 'closing' ? 'QM_CLOSING' : 'QM_TITLE', sTitle, _pptText(raw.subtitle || raw.body, 300), dir);
      if (raw.notes) s.addNotes(_pptText(raw.notes, 4000));
      count++;
      continue;
    }
    let img = _resolveImage(raw.image, images);
    if (img) usedImages.add(img.index);
    else if (!explicit && _sectionRefsImage({ heading: sTitle, body: raw.body })) {
      const i = nextImage();
      if (i >= 0) { img = { buffer: images[i].buffer, caption: '', index: i }; usedImages.add(i); }
    }
    const inBody = _splitBodyTables(raw.body);
    const bodyTables = inBody.tables.filter((t) => !_sameTable(t, raw.table)).map(_pptTableRows).filter(Boolean);
    const table = _pptTableRows(raw.table) || bodyTables.shift() || null;
    const base = {
      title: sTitle, paras: _pptParagraphs(inBody.tables.length ? { ...raw, body: inBody.text } : raw), chart: _pptChartData(raw.chart), image: img, notes: _pptText(raw.notes, 4000), diagram: raw.diagram || null, dir,
      ...(layout && layout !== 'bullets' ? { layout, number: _pptText(raw.number, 40), label: _pptText(raw.label, 200), left: _pptColumn(raw.left), right: _pptColumn(raw.right), leftTitle: _pptText(raw.leftTitle, 120), rightTitle: _pptText(raw.rightTitle, 120) } : {}),
    };
    texts.push(sTitle, ...base.paras.map((p) => p.text), ...(table ? [...(table.headers || []), ...table.rows.flat()] : []), ...bodyTables.flatMap((t) => [...(t.headers || []), ...t.rows.flat()]));
    if (base.layout) texts.push(base.number, base.label, base.leftTitle, base.rightTitle, ...base.left.map((p) => p.text), ...base.right.map((p) => p.text));
    if (table && table.rows.length > PPTX_LIMITS.tableRows) {
      for (let at = 0; at < table.rows.length && room(); at += PPTX_LIMITS.tableRows) {
        const part = { ...table, rows: table.rows.slice(at, at + PPTX_LIMITS.tableRows) };
        const first = at === 0;
        _pptContentSlide(pptx, th, box, first ? { ...base, table: part } : { title: sTitle ? `${sTitle} (continued)` : '', paras: [], table: part, dir });
        count++;
      }
    } else {
      _pptContentSlide(pptx, th, box, { ...base, table });
      count++;
    }
    for (const extra of bodyTables) {
      for (let at = 0; at < extra.rows.length && room(); at += PPTX_LIMITS.tableRows) {
        _pptContentSlide(pptx, th, box, { title: sTitle ? `${sTitle} (continued)` : '', paras: [], table: { ...extra, rows: extra.rows.slice(at, at + PPTX_LIMITS.tableRows) }, dir });
        count++;
      }
    }
  }

  images.forEach((img, i) => {
    if (img && img.buffer && !usedImages.has(i) && room()) {
      _pptContentSlide(pptx, th, box, { title: '', paras: [], image: { buffer: img.buffer, caption: '' } });
      count++;
    }
  });

  if (!count) _pptCoverSlide(pptx, th, box, 'QM_TITLE', 'Presentation', '');
  const out = await pptx.write({ outputType: 'nodebuffer', compression: true });
  return dir && texts.some((t) => _hasArabic(t) || _isRtl(dir, t)) ? _pptOneParagraphProps(out) : out;
}

async function _pptOneParagraphProps(buffer) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(buffer);
  let changed = false;
  for (const n of Object.keys(zip.files).filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x))) {
    const xml = await zip.file(n).async('string');
    const fixed = xml.replace(/<a:p>([\s\S]*?)<\/a:p>/g, (m, inner) => {
      let seen = false;
      return `<a:p>${inner.replace(/<a:pPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:pPr>)/g, (pp) => (seen ? '' : ((seen = true), pp)))}</a:p>`;
    });
    if (fixed !== xml) { zip.file(n, fixed); changed = true; }
  }
  return changed ? zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : buffer;
}


const MIME = {
  csv:  'text/csv',
  pdf:  'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  md:   'text/markdown',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const EXTS = { csv: ['csv'], pdf: ['pdf'], docx: ['docx'], xlsx: ['xlsx'], md: ['md', 'markdown'], pptx: ['pptx'] };
const _KNOWN_EXT = new Set(['csv', 'pdf', 'docx', 'doc', 'xlsx', 'xls', 'md', 'markdown', 'txt', 'pptx', 'ppt']);
const _TYPE_ALIAS = { markdown: 'md', ppt: 'pptx', powerpoint: 'pptx', slides: 'pptx', deck: 'pptx', presentation: 'pptx' };

function _typeOf(spec) {
  const t = String((spec && spec.type) || 'txt').trim().toLowerCase().replace(/^\./, '');
  return _TYPE_ALIAS[t] || t;
}

function _filenameFor(spec, type) {
  const exts = EXTS[type];
  const name = String((spec && spec.filename) || '').trim();
  if (!name) return `file.${exts ? exts[0] : type}`;
  if (!exts) return name;
  const m = name.match(/\.([a-z0-9]+)$/i);
  const ext = m ? m[1].toLowerCase() : '';
  if (exts.includes(ext)) return name;
  const base = _KNOWN_EXT.has(ext) ? name.slice(0, -m[0].length) : name;
  return `${base || 'file'}.${exts[0]}`;
}

async function generateFile(spec, images = [], opts = {}) {
  spec = require('./fileSpecGuard').cleanSpec(spec);
  const type = _typeOf(spec);
  if (Array.isArray(images) && images.length) {
    let _normOk = 0;
    images = await Promise.all(images.map(async (im) => {
      if (!im || !im.buffer) return im;
      const norm = await _toEmbeddableImage(im.buffer);
      if (norm) { _normOk++; return { ...im, buffer: norm, mime: 'image/png' }; }
      return im;
    }));
    logger.info('filegen', `normalized ${_normOk}/${images.length} image(s) to RGB PNG for embedding`);
  }
  const imgFmts = (images || []).map(im => _imageFormat(im && im.buffer)).join(',');
  logger.info('filegen', `generateFile[img-embed-v2] type=${type} attachedImages=${(images || []).length} fmts=[${imgFmts}] hasImageField=${_specHasExplicitImage(spec)}`);
  const brand = ['pdf', 'docx', 'xlsx', 'pptx'].includes(type) ? _brandOf(opts.brandKit) : null;
  if (brand && brand.logo) brand.logo = (await _toEmbeddableImage(brand.logo)) || brand.logo;
  if (brand) logger.info('filegen', `brand kit applied to ${type}`);
  let buffer;
  switch (type) {
    case 'csv':  buffer = generateCsv(spec);               break;
    case 'pdf':  buffer = await generatePdf(spec, images, brand); break;
    case 'docx': buffer = await generateDocx(spec, images, brand); break;
    case 'xlsx': buffer = await generateXlsx(spec, brand); break;
    case 'md':   buffer = generateMarkdown(spec);          break;
    case 'pptx': {
      const theme = opts.theme || require('./pptxTheme').loadTheme({ companyId: opts.companyId });
      buffer = await generatePptx(spec, images || [], { theme: brand ? _pptBrandTheme(theme, brand) : theme });
      break;
    }
    default:     buffer = Buffer.from(spec.content || '', 'utf8'); break;
  }
  const notes = require('./fileSpecGuard').specNotes(spec);
  if (notes.length) require('./fileSpecGuard').recordMade(buffer, { notes });
  const filename = _filenameFor(spec, type);
  return { buffer, mime: MIME[type] || 'application/octet-stream', filename };
}

module.exports = { generateFile, generateMarkdown, generatePptx, PPTX_LIMITS, arabicShare, shapeArabic, __docx: { renderBody: _renderDocxBody, table: _docxTable, image: _docxImage, runProps: _docxRunProps, paraProps: _docxParaProps, direction: _direction, isRtl: _isRtl, hasArabic: _hasArabic } };
