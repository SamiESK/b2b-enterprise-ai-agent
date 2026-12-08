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
  const lines = [];
  let line = [], lw = 0;
  const flush = () => {
    while (line.length && line[line.length - 1].cls === 'S') line.pop();
    while (line.length && line[0].cls === 'S') line.shift();
    if (line.length) lines.push(line);
    line = []; lw = 0;
  };
  for (const wd of words) {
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

function _renderPdfBody(doc, body, bx = null) {
  const lines = String(body || '').split('\n');
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (_mdIsTableRow(line) && i + 1 < lines.length && _mdIsTableSep(lines[i + 1])) {
      const headers = _mdSplitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && _mdIsTableRow(lines[i]) && !_mdIsTableSep(lines[i])) { rows.push(_mdSplitRow(lines[i])); i++; }
      _pdfTable(doc, headers, rows, bx);
      doc.moveDown(0.4);
      continue;
    }
    if (!line.trim()) { doc.moveDown(0.3); i++; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const b = line.match(/^\s*[*\-+]\s+(.*)$/);
    const n = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (h && _usesBidi(bx, h[2])) { _pdfBidiText(doc, h[2], bx, { size: 12, bold: true }); doc.moveDown(0.3); }
    else if (h) { doc.font('Helvetica-Bold').fontSize(12).fillColor('#000').text(h[2], doc.page.margins.left, doc.y); doc.moveDown(0.3); }
    else if (b) _pdfParagraph(doc, b[1], { indent: 12, prefix: '•  ' }, bx);
    else if (n) _pdfParagraph(doc, n[2], { indent: 12, prefix: `${n[1]}.  ` }, bx);
    else _pdfParagraph(doc, line, {}, bx);
    i++;
  }
}

async function generatePdf(spec, images = []) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const usedImages = new Set();
    const explicit = _specHasExplicitImage(spec);
    const nextImage = _makeImageCursor(images, usedImages);
    const bx = _pdfBidi(doc, _direction(spec));

    if (spec.title && _usesBidi(bx, spec.title)) {
      _pdfBidiText(doc, String(spec.title), bx, { size: 20, bold: true, align: 'center' });
      doc.moveDown(1);
    } else if (spec.title) {
      doc.fontSize(20).font('Helvetica-Bold').text(spec.title, { align: 'center' });
      doc.moveDown(1);
    }

    let _firstSection = true;
    for (const section of (spec.sections || [])) {
      if (section.heading) {
        if (!_firstSection) doc.moveDown(1.1);
        if (_usesBidi(bx, section.heading)) _pdfBidiText(doc, String(section.heading), bx, { size: 14, bold: true });
        else doc.fontSize(14).font('Helvetica-Bold').text(section.heading);
        doc.moveDown(0.45);
      }
      _firstSection = false;
      if (section.body) {
        _renderPdfBody(doc, section.body, bx);
        doc.moveDown(0.3);
      }
      if (section.table) {
        _pdfTable(doc, section.table.headers || [], section.table.rows || [], bx);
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
      _renderPdfBody(doc, spec.content, bx);
    }

    const topImg = _resolveImage(spec.image, images);
    if (topImg) { _pdfImage(doc, topImg.buffer, topImg.caption); usedImages.add(topImg.index); }

    images.forEach((img, i) => {
      if (img && img.buffer && !usedImages.has(i)) _pdfImage(doc, img.buffer, '');
    });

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

function _pdfTable(doc, headers, rows, bx = null) {
  const left = doc.page.margins.left;
  const tableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const nCols = Math.max(headers.length || 0, ...rows.map(r => r.length), 1);
  const colW = tableW / nCols;
  const pad = 4, fs = 9;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const plain = (c) => _parseInline(c).map(s => s.text).join('');
  const allText = [...headers, ...rows.flat()].map((c) => String(c ?? '')).join(' ');
  if (_usesBidi(bx, allText)) return _pdfBidiTable(doc, headers, rows, bx, { left, tableW, nCols, colW, pad, fs, bottom, flip: _isRtl(bx.dir, allText) });

  const rowHeight = (cells, header) => {
    doc.fontSize(fs).font(header ? 'Helvetica-Bold' : 'Helvetica');
    let mh = 0;
    for (let i = 0; i < nCols; i++) {
      const h = doc.heightOfString(plain(cells[i] ?? ''), { width: colW - pad * 2 });
      if (h > mh) mh = h;
    }
    return Math.max(mh + pad * 2, 16);
  };
  const drawRow = (cells, y, header) => {
    const h = rowHeight(cells, header);
    if (header) doc.rect(left, y, tableW, h).fillColor('#eef0f4').fill();
    for (let i = 0; i < nCols; i++) {
      const x = left + i * colW;
      doc.lineWidth(0.5).strokeColor('#c8ccd4').rect(x, y, colW, h).stroke();
      const segs = _parseInline(String(cells[i] ?? ''));
      let started = false;
      for (const s of segs) {
        const seg = header ? { ...s, bold: true } : s;
        doc.font(_pdfFontFor(seg)).fontSize(fs).fillColor('#000');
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


function _pdfBidiTable(doc, headers, rows, bx, { left, tableW, nCols, colW, pad, fs, bottom, flip }) {
  const layout = (cells, header) => {
    const laid = Array.from({ length: nCols }, (_, i) => String(cells[i] ?? '')).map((t) => {
      const rtl = _isRtl(bx.dir, t);
      const segs = _parseInline(t).filter((s) => s.text).map((s) => (header ? { ...s, bold: true } : s));
      return { rtl, lines: _pdfBidiLayout(doc, segs, bx, { rtl, width: colW - pad * 2, size: fs, lineGap: 0 }) };
    });
    const h = Math.max(16, ...laid.map((c) => c.lines.reduce((n, l) => n + l.h, 0) + pad * 2));
    return { laid, h };
  };
  const drawRow = (cells, y, header) => {
    const { laid, h } = layout(cells, header);
    if (header) doc.rect(left, y, tableW, h).fillColor('#eef0f4').fill();
    laid.forEach((c, i) => {
      const x = left + (flip ? nCols - 1 - i : i) * colW;
      doc.lineWidth(0.5).strokeColor('#c8ccd4').rect(x, y, colW, h).stroke();
      _pdfBidiDraw(doc, c.lines, { x: x + pad, y: y + pad, width: colW - pad * 2, align: c.rtl ? 'right' : 'left' });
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

async function generateDocx(spec, images = []) {
  const docx = require('docx');
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = docx;

  const children = [];
  const usedImages = new Set();
  const explicit = _specHasExplicitImage(spec);
  const nextImage = _makeImageCursor(images, usedImages);
  const dir = _direction(spec);

  if (spec.title) {
    children.push(new Paragraph({
      ..._docxText(TextRun, dir, spec.title),
      heading: HeadingLevel.TITLE,
      spacing: { after: 300 },
    }));
  }

  for (const section of (spec.sections || [])) {
    if (section.heading) {
      children.push(new Paragraph({
        ..._docxText(TextRun, dir, section.heading),
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 200, after: 100 },
      }));
    }
    if (section.body) {
      children.push(..._renderDocxBody(docx, section.body, dir));
    }
    if (section.table) {
      children.push(_docxTable(section.table.headers || [], section.table.rows || [], dir));
    }
    const secImg = _resolveImage(section.image, images);
    if (secImg) {
      children.push(..._docxImage(docx, secImg.buffer, secImg.caption)); usedImages.add(secImg.index);
    } else if (!explicit && _sectionRefsImage(section)) {
      const i = nextImage();
      if (i >= 0) { children.push(..._docxImage(docx, images[i].buffer, '')); usedImages.add(i); }
    }
  }

  if (spec.content && !spec.sections) {
    children.push(..._renderDocxBody(docx, spec.content, dir));
  }

  const topImg = _resolveImage(spec.image, images);
  if (topImg) { children.push(..._docxImage(docx, topImg.buffer, topImg.caption)); usedImages.add(topImg.index); }

  images.forEach((img, i) => {
    if (img && img.buffer && !usedImages.has(i)) children.push(..._docxImage(docx, img.buffer, ''));
  });

  const doc = new Document({ sections: [{ children }] });
  return Packer.toBuffer(doc);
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

function _docxRunProps(dir, text) {
  if (!dir || !_hasArabic(text)) return {};
  return { rightToLeft: true, font: { cs: _DOCX_CS_FONT }, language: { bidirectional: 'ar-SA' } };
}

const _docxParaProps = (dir, text) => (dir && _isRtl(dir, text) ? { bidirectional: true } : {});

function _docxText(TextRun, dir, text) {
  if (!dir) return { text };
  const t = String(text);
  return { ..._docxParaProps(dir, t), children: [new TextRun({ text: t, ..._docxRunProps(dir, t) })] };
}

function _docxInlineRuns(TextRun, text, forceBold = false, size = 24, dir = null) {
  return _parseInline(text).map(s => new TextRun({
    text: s.text, bold: forceBold || s.bold, italics: s.italic, size, ..._docxRunProps(dir, s.text),
  }));
}

function _renderDocxBody(docx, body, dir = null) {
  const { Paragraph, TextRun } = docx;
  const out = [];
  const lines = String(body || '').split('\n');
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (_mdIsTableRow(line) && i + 1 < lines.length && _mdIsTableSep(lines[i + 1])) {
      const headers = _mdSplitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && _mdIsTableRow(lines[i]) && !_mdIsTableSep(lines[i])) { rows.push(_mdSplitRow(lines[i])); i++; }
      out.push(_docxTable(headers, rows, dir));
      out.push(new Paragraph({ children: [new TextRun({ text: '', size: 8 })] }));
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const b = line.match(/^\s*[*\-+]\s+(.*)$/);
    const n = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (h) out.push(new Paragraph({ ..._docxParaProps(dir, h[2]), children: _docxInlineRuns(TextRun, h[2], true, 26, dir), spacing: { before: 120, after: 60 } }));
    else if (b) out.push(new Paragraph({ ..._docxParaProps(dir, b[1]), bullet: { level: 0 }, children: _docxInlineRuns(TextRun, b[1], false, 24, dir), spacing: { after: 60 } }));
    else if (n) out.push(new Paragraph({ ..._docxParaProps(dir, n[2]), children: [new TextRun({ text: `${n[1]}.  `, size: 24 }), ..._docxInlineRuns(TextRun, n[2], false, 24, dir)], spacing: { after: 60 } }));
    else out.push(new Paragraph({ ..._docxParaProps(dir, line), children: _docxInlineRuns(TextRun, line, false, 24, dir), spacing: { after: 80 } }));
    i++;
  }
  return out;
}

function _docxTable(headers, rows, dir = null) {
  const docx = require('docx');
  const { Table, TableRow, TableCell, Paragraph, TextRun, WidthType, BorderStyle } = docx;
  const border = { style: BorderStyle.SINGLE, size: 1, color: 'CCCCCC' };
  const shading = { fill: 'EEF0F4' };
  const mkCell = (text, header = false) => new TableCell({
    children: [new Paragraph({ ..._docxParaProps(dir, String(text ?? '')), children: _docxInlineRuns(TextRun, String(text ?? ''), header, 20, dir) })],
    borders: { top: border, bottom: border, left: border, right: border },
    ...(header ? { shading } : {}),
  });
  const allText = [...headers, ...rows.flat()].map((c) => String(c ?? '')).join(' ');

  return new Table({
    ...(dir && _isRtl(dir, allText) ? { visuallyRightToLeft: true } : {}),
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ children: headers.map(h => mkCell(h, true)), tableHeader: true }),
      ...rows.map(row => new TableRow({ children: row.map(c => mkCell(c)) })),
    ],
  });
}


async function generateXlsx(spec) {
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
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E1E2E' } };
      headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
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
    return spec.sections.filter((s) => s && typeof s === 'object').map((s) => ({ title: s.heading, body: s.body, bullets: s.bullets, table: s.table, chart: s.chart, image: s.image, notes: s.notes }));
  }
  if (typeof spec.content === 'string' && spec.content.trim()) return [{ title: '', body: spec.content }];
  return [];
}

function _pptBox(theme) {
  const L = require('./pptxTheme').LAYOUTS[theme.layout];
  const m = L.w > 11 ? 0.6 : 0.45;
  return { W: L.w, H: L.h, m, top: 1.45, bottom: L.h - 0.65 };
}

function _pptLogoObject(theme, box, kind) {
  const lg = theme.logo;
  if (!lg || !lg.on.includes(kind)) return [];
  const x = lg.place.endsWith('left') ? box.m : box.W - box.m - lg.w;
  const y = lg.place.startsWith('top') ? 0.3 : box.H - 0.3 - lg.h;
  return [{ image: { x, y, w: lg.w, h: lg.h, data: lg.data } }];
}

function _pptMasters(pptx, theme, box) {
  const C = theme.colors, F = theme.fonts, S = theme.sizes;
  const footer = [];
  if (theme.footer.text) footer.push({ text: { text: theme.footer.text, options: { x: box.m, y: box.H - 0.5, w: box.W * 0.6, h: 0.3, fontFace: F.body, fontSize: S.footer, color: C.muted } } });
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

function _pptContentSlide(pptx, theme, box, s) {
  const C = theme.colors, F = theme.fonts, S = theme.sizes;
  const slide = pptx.addSlide({ masterName: 'QM_CONTENT' });
  const titleW = box.W - box.m * 2 - (theme.logo && theme.logo.on.includes('content') && theme.logo.place === 'top-right' ? theme.logo.w + 0.2 : 0);
  if (s.title) slide.addText(_pptTextOf(s.dir, s.title), { x: box.m, y: 0.3, w: titleW, h: 0.85, fontFace: F.heading, fontSize: s.title.length > 55 ? Math.round(S.heading * 0.78) : S.heading, bold: true, color: C.text, valign: 'bottom', fit: 'shrink', ..._pptDir(s.dir, s.title) });
  const area = { x: box.m, y: box.top, w: box.W - box.m * 2, h: box.bottom - box.top };
  const visuals = [];
  if (s.chart) visuals.push((a) => _pptAddChart(pptx, slide, s.chart, theme, a));
  if (s.table) visuals.push((a) => _pptAddTable(slide, s.table, theme, a, s.dir));
  if (s.image) visuals.push((a) => _pptAddImage(slide, s.image, theme, a));
  const gap = 0.3;
  let vArea = area;
  if (s.paras.length && visuals.length) {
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
  const th = theme || require('./pptxTheme').loadTheme();
  const pptx = new PptxGenJS();
  pptx.layout = th.layout;
  pptx.author = 'QuickMind';
  pptx.title = _pptText(spec.title, 200) || 'Presentation';
  pptx.theme = { headFontFace: th.fonts.heading, bodyFontFace: th.fonts.body };
  const box = _pptBox(th);
  _pptMasters(pptx, th, box);
  const dir = _direction(spec);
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
    const layout = String(raw.layout || '').toLowerCase();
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
    const table = _pptTableRows(raw.table);
    const base = { title: sTitle, paras: _pptParagraphs(raw), chart: _pptChartData(raw.chart), image: img, notes: _pptText(raw.notes, 4000), dir };
    texts.push(sTitle, ...base.paras.map((p) => p.text), ...(table ? [...(table.headers || []), ...table.rows.flat()] : []));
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
  let buffer;
  switch (type) {
    case 'csv':  buffer = generateCsv(spec);               break;
    case 'pdf':  buffer = await generatePdf(spec, images); break;
    case 'docx': buffer = await generateDocx(spec, images); break;
    case 'xlsx': buffer = await generateXlsx(spec);        break;
    case 'md':   buffer = generateMarkdown(spec);          break;
    case 'pptx': buffer = await generatePptx(spec, images || [], { theme: opts.theme || require('./pptxTheme').loadTheme({ companyId: opts.companyId }) }); break;
    default:     buffer = Buffer.from(spec.content || '', 'utf8'); break;
  }
  const filename = _filenameFor(spec, type);
  return { buffer, mime: MIME[type] || 'application/octet-stream', filename };
}

module.exports = { generateFile, generateMarkdown, generatePptx, PPTX_LIMITS, arabicShare, shapeArabic };
