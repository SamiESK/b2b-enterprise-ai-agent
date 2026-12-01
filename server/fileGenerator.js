'use strict';

/**
 * fileGenerator.js — converts AI-structured file descriptions into binary buffers.
 * Supports: csv, pdf, docx, xlsx, md (Markdown, 2026-11-08)
 *
 * Images: PDF and DOCX specs may embed images the user attached to the chat. The
 * model references them by index in a section's `image` field ({index, caption})
 * or a top-level `image`; the actual bytes are passed in as `images` (never in
 * the spec JSON). Any attached image the model doesn't place is appended at the
 * end, so an uploaded photo is never silently dropped.
 */

// OPTIONAL, and deliberately so. This module is STAGED INTO THE DESKTOP APP
// (desktop/scripts/stage-server.js copies apiClient/auth/fileGenerator into the
// packaged asar) and is required lazily by desktop/ipc/files.js to regenerate a
// document. `./logger` pulls in `./config` — 900+ lines of server configuration
// the client has no business shipping — and neither file is staged, so a hard
// require here throws MODULE_NOT_FOUND in the packaged app while working
// perfectly in dev (where it resolves to the real repo/server/). Falling back to
// console keeps this file's one client-facing job working without dragging the
// server's config surface into a signed client bundle.
let logger;
try { logger = require('./logger'); } catch { logger = console; }
const zlib = require('zlib');

// ── Image helpers ─────────────────────────────────────────────────────────────

// Encode RGBA pixels as a NON-INTERLACED, 8-bit RGB PNG using only Node's built-in
// zlib (no native/3rd-party dependency, so it always runs in the API container).
// We embed images as PNG rather than JPEG on purpose: pdfkit's JPEG parser reads the SOF
// component-count byte at the WRONG offset (it grabs component 1's id — always 1 —
// instead of Nf), so it declares every colour JPEG as /DeviceGray and the viewer
// renders the chroma planes as grayscale scanlines (the exact bug we kept seeing).
// pdfkit's PNG path reads the IHDR colour type correctly → /DeviceRGB → real colour.
// Alpha is flattened onto white so there's no transparency for pdfkit to mishandle.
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
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // colour type 2 = truecolour RGB
  // 10,11,12 = compression/filter/interlace = 0 (none)
  // Raw scanlines: 1 filter byte (0 = None) + RGB triplets, alpha flattened on white.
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

// Downscale RGBA to fit within maxDim on its longest side, preserving aspect ratio
// EXACTLY (integer round of the same scale on both axes). Only ever SHRINKS — an
// image already within the cap is returned untouched, so normal-sized pastes keep
// their exact pixels. Uses box-average sampling so the result stays crisp, not
// aliased. This exists only to keep the lossless PNG from ballooning on the odd
// full-resolution phone photo; it never crops, stretches, or upscales.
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

// Normalize an attached image into a form pdfkit embeds in TRUE COLOUR: an RGB PNG.
// A pasted image arrives as a JPEG (the desktop canvas re-encodes to JPEG); we
// decode it with pure-JS jpeg-js and re-emit as PNG so pdfkit's correct PNG path
// runs instead of its broken JPEG path. Returns null if we can't safely convert,
// so the caller embeds the original bytes.
async function _toEmbeddableImage(buf) {
  if (!buf || !buf.length) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8) {   // JPEG
    try {
      const jpeg = require('jpeg-js');
      const raw = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
      // A lossless PNG of a full-res phone photo is huge; cap the longest side at
      // 1600px (only shrinks oversized images, aspect ratio preserved) so docs
      // stay a few hundred KB instead of several MB.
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
  if (buf[0] === 0x89 && buf[1] === 0x50) return buf;  // PNG already — pdfkit renders it correctly
  return null;   // webp/bmp/gif/etc — leave as-is; pdfkit will note if it can't embed
}

// Read intrinsic dimensions straight from the PNG/JPEG header (no dependency).
// Returns null for unknown formats — callers fall back to a default box.
function _imageDims(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {   // PNG
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {                                         // JPEG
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

// Scale to fit within maxW×maxH preserving aspect (never upscales).
function _fitDims(buf, maxW, maxH) {
  const d = _imageDims(buf);
  if (!d || !d.width || !d.height) return { w: maxW, h: Math.round(maxW * 0.66) };
  const scale = Math.min(maxW / d.width, maxH / d.height, 1);
  return { w: Math.max(1, Math.round(d.width * scale)), h: Math.max(1, Math.round(d.height * scale)) };
}

// Resolve a section/spec `image` field to { buffer, caption } or null.
function _resolveImage(imageField, images) {
  if (imageField == null || !Array.isArray(images) || !images.length) return null;
  const idx = typeof imageField === 'number' ? imageField : (Number(imageField.index) || 0);
  const entry = images[idx];
  if (!entry || !entry.buffer) return null;
  const caption = typeof imageField === 'object' ? imageField.caption : '';
  return { buffer: entry.buffer, caption: caption || '', index: idx };
}

// Does the spec place ANY image explicitly (so we trust the model's placement)?
function _specHasExplicitImage(spec) {
  if (spec && spec.image != null) return true;
  return Array.isArray(spec && spec.sections) && spec.sections.some(s => s && s.image != null);
}

// Does a section's prose reference an image? Cheap models often write a
// "Reference Image: the image below shows…" section but forget the `image`
// field — this lets us embed the attachment right there instead of at the end.
function _sectionRefsImage(section) {
  const t = `${(section && section.heading) || ''} ${(section && section.body) || ''}`.toLowerCase();
  return /\b(image|images|photo|photos|picture|pictures|figure|illustration|visual|diagram|screenshot|graphic)\b/.test(t)
      || /\b(shown below|below shows|see below|pictured below|as shown|depicted)\b/.test(t);
}

// A cursor over the not-yet-placed attached images.
function _makeImageCursor(images, used) {
  let i = 0;
  return () => {
    while (i < images.length && (used.has(i) || !images[i] || !images[i].buffer)) i++;
    return i < images.length ? i : -1;
  };
}

// ── CSV ───────────────────────────────────────────────────────────────────────

function generateCsv(spec) {
  // spec.content = raw CSV string, OR spec.headers + spec.rows
  if (spec.content) return Buffer.from(spec.content, 'utf8');
  const headers = (spec.headers || []).join(',');
  const rows = (spec.rows || []).map(r => r.map(cell => {
    const s = String(cell ?? '');
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(','));
  return Buffer.from([headers, ...rows].join('\n'), 'utf8');
}

// ── PDF ───────────────────────────────────────────────────────────────────────

// ── Lightweight Markdown ──────────────────────────────────────────────────────
// The model writes Markdown in section bodies (**bold**, bullet lists, and pipe
// tables). Printed raw, that leaks literal '**' and ASCII '|---|' rows into the
// document, so we parse a safe subset into real styled runs and tables.

// Split one line of inline markdown into styled segments: **bold**, __bold__,
// *italic*, `code` (rendered plain). Leftover single markers stay literal.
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

// Render one paragraph line with inline bold/italic, optional bullet/number prefix.
function _pdfParagraph(doc, text, opts = {}) {
  const { indent = 0, prefix = null } = opts;
  const left = doc.page.margins.left + indent;
  const width = doc.page.width - doc.page.margins.right - left;
  // Build the run: optional bullet/number prefix + inline-styled spans, dropping
  // empties so the LAST segment is a real one.
  const segs = [];
  if (prefix) segs.push({ text: prefix, font: 'Helvetica' });
  for (const s of _parseInline(text)) {
    if (s.text) segs.push({ text: s.text, font: _pdfFontFor(s) });
  }
  if (!segs.length) { doc.moveDown(0.35); return; }
  // Close the continued run on the LAST segment (continued:false). Terminating it
  // instead with a separate empty doc.text('') left doc.y at the paragraph's FIRST
  // line — PDFKit only advances doc.y past wrapped lines when the run closes on a
  // real segment — so every paragraph rendered on top of the previous one.
  segs.forEach((seg, idx) => {
    const isLast = idx === segs.length - 1;
    doc.font(seg.font).fontSize(11).fillColor('#000');
    const o = { width, lineGap: 3, continued: !isLast };
    if (idx === 0) doc.text(seg.text, left, doc.y, o);
    else doc.text(seg.text, o);
  });
  doc.moveDown(0.35);
}

// Render a section body: paragraphs, #/##/### headings, - / * / 1. lists, and
// GitHub-style pipe tables — all with inline bold/italic.
function _renderPdfBody(doc, body) {
  const lines = String(body || '').split('\n');
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (_mdIsTableRow(line) && i + 1 < lines.length && _mdIsTableSep(lines[i + 1])) {
      const headers = _mdSplitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && _mdIsTableRow(lines[i]) && !_mdIsTableSep(lines[i])) { rows.push(_mdSplitRow(lines[i])); i++; }
      _pdfTable(doc, headers, rows);
      doc.moveDown(0.4);
      continue;
    }
    if (!line.trim()) { doc.moveDown(0.3); i++; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const b = line.match(/^\s*[*\-+]\s+(.*)$/);
    const n = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (h) { doc.font('Helvetica-Bold').fontSize(12).fillColor('#000').text(h[2], doc.page.margins.left, doc.y); doc.moveDown(0.3); }
    else if (b) _pdfParagraph(doc, b[1], { indent: 12, prefix: '•  ' });
    else if (n) _pdfParagraph(doc, n[2], { indent: 12, prefix: `${n[1]}.  ` });
    else _pdfParagraph(doc, line);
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

    // Title
    if (spec.title) {
      doc.fontSize(20).font('Helvetica-Bold').text(spec.title, { align: 'center' });
      doc.moveDown(1);
    }

    // Sections: [{heading, body, table:{headers,rows}, image:{index,caption}}]
    let _firstSection = true;
    for (const section of (spec.sections || [])) {
      if (section.heading) {
        // Clear breathing room BEFORE each new section (not the first) so sections
        // read as distinct blocks instead of one dense run.
        if (!_firstSection) doc.moveDown(1.1);
        doc.fontSize(14).font('Helvetica-Bold').text(section.heading);
        doc.moveDown(0.45);
      }
      _firstSection = false;
      if (section.body) {
        _renderPdfBody(doc, section.body);
        doc.moveDown(0.3);
      }
      if (section.table) {
        _pdfTable(doc, section.table.headers || [], section.table.rows || []);
        doc.moveDown(0.6);
      }
      const secImg = _resolveImage(section.image, images);
      if (secImg) {
        _pdfImage(doc, secImg.buffer, secImg.caption); usedImages.add(secImg.index);
      } else if (!explicit && _sectionRefsImage(section)) {
        // Model described an image here but forgot the field — embed it inline.
        const i = nextImage();
        if (i >= 0) { _pdfImage(doc, images[i].buffer, ''); usedImages.add(i); }
      }
    }

    // Also accept flat content string
    if (spec.content && !spec.sections) {
      _renderPdfBody(doc, spec.content);
    }

    // Top-level image
    const topImg = _resolveImage(spec.image, images);
    if (topImg) { _pdfImage(doc, topImg.buffer, topImg.caption); usedImages.add(topImg.index); }

    // Safety net: any attached image the model didn't place — append at the end
    // so an uploaded photo is never silently dropped (cheap models forget fields).
    images.forEach((img, i) => {
      if (img && img.buffer && !usedImages.has(i)) _pdfImage(doc, img.buffer, '');
    });

    doc.end();
  });
}

// Detect image container from magic bytes (PDFKit only renders PNG/JPEG).
function _imageFormat(buf) {
  if (!buf || buf.length < 4) return 'empty';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';               // BMP — PDFKit CANNOT render this
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46) return 'webp'; // WEBP — PDFKit CANNOT render
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'gif';               // GIF — PDFKit CANNOT render
  return 'unknown';
}

// Embed an image centered, with an optional caption; adds a page if near the bottom.
function _pdfImage(doc, buffer, caption) {
  const fmt = _imageFormat(buffer);
  const d = _imageDims(buffer);
  try {
    const contentW = doc.page.width - 100;
    // Fit the image into whatever vertical space remains on this page (capped),
    // so it stays INLINE right under the heading that references it. Only break
    // to a fresh page when there's genuinely too little room — otherwise a tall
    // image would jump to a blank page 2 and look like it wasn't embedded.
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
    // PDFKit throws on BMP/WEBP/GIF/interlaced/16-bit PNG. Draw a visible note so
    // the doc doesn't look empty, and log the format so we know what to convert.
    logger.warn('filegen', `PDF image embed FAILED (${fmt} ${d ? d.width + 'x' + d.height : 'dims?'} ${buffer && buffer.length}B): ${e.message}`);
    try {
      doc.fontSize(9).font('Helvetica-Oblique').fillColor('#b00')
         .text(`[image could not be embedded — unsupported format: ${fmt}]`, { align: 'center' })
         .fillColor('#000000');
      doc.moveDown(0.4);
    } catch {}
  }
}

// Render a bordered table with wrapped cells, a shaded header, inline bold, and
// page-break handling (header repeats on each new page).
function _pdfTable(doc, headers, rows) {
  const left = doc.page.margins.left;
  const tableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const nCols = Math.max(headers.length || 0, ...rows.map(r => r.length), 1);
  const colW = tableW / nCols;
  const pad = 4, fs = 9;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const plain = (c) => _parseInline(c).map(s => s.text).join('');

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

// ── DOCX ──────────────────────────────────────────────────────────────────────

async function generateDocx(spec, images = []) {
  const docx = require('docx');
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = docx;

  const children = [];
  const usedImages = new Set();
  const explicit = _specHasExplicitImage(spec);
  const nextImage = _makeImageCursor(images, usedImages);

  if (spec.title) {
    children.push(new Paragraph({
      text: spec.title,
      heading: HeadingLevel.TITLE,
      spacing: { after: 300 },
    }));
  }

  for (const section of (spec.sections || [])) {
    if (section.heading) {
      children.push(new Paragraph({
        text: section.heading,
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 200, after: 100 },
      }));
    }
    if (section.body) {
      children.push(..._renderDocxBody(docx, section.body));
    }
    if (section.table) {
      children.push(_docxTable(section.table.headers || [], section.table.rows || []));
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
    children.push(..._renderDocxBody(docx, spec.content));
  }

  const topImg = _resolveImage(spec.image, images);
  if (topImg) { children.push(..._docxImage(docx, topImg.buffer, topImg.caption)); usedImages.add(topImg.index); }

  // Safety net: append any attached image the model didn't place.
  images.forEach((img, i) => {
    if (img && img.buffer && !usedImages.has(i)) children.push(..._docxImage(docx, img.buffer, ''));
  });

  const doc = new Document({ sections: [{ children }] });
  return Packer.toBuffer(doc);
}

// Build a centered image paragraph (+ optional caption) for DOCX.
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

// Inline markdown → docx TextRun[] (bold/italic), for bodies and table cells.
function _docxInlineRuns(TextRun, text, forceBold = false, size = 24) {
  return _parseInline(text).map(s => new TextRun({
    text: s.text, bold: forceBold || s.bold, italics: s.italic, size,
  }));
}

// Render a section body into docx Paragraphs/Tables: paragraphs, #/##/### headings,
// - / * / 1. lists, and pipe tables — all with inline bold/italic.
function _renderDocxBody(docx, body) {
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
      out.push(_docxTable(headers, rows));
      out.push(new Paragraph({ children: [new TextRun({ text: '', size: 8 })] }));
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    const b = line.match(/^\s*[*\-+]\s+(.*)$/);
    const n = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (h) out.push(new Paragraph({ children: _docxInlineRuns(TextRun, h[2], true, 26), spacing: { before: 120, after: 60 } }));
    else if (b) out.push(new Paragraph({ bullet: { level: 0 }, children: _docxInlineRuns(TextRun, b[1]), spacing: { after: 60 } }));
    else if (n) out.push(new Paragraph({ children: [new TextRun({ text: `${n[1]}.  `, size: 24 }), ..._docxInlineRuns(TextRun, n[2])], spacing: { after: 60 } }));
    else out.push(new Paragraph({ children: _docxInlineRuns(TextRun, line), spacing: { after: 80 } }));
    i++;
  }
  return out;
}

function _docxTable(headers, rows) {
  const docx = require('docx');
  const { Table, TableRow, TableCell, Paragraph, TextRun, WidthType, BorderStyle } = docx;
  const border = { style: BorderStyle.SINGLE, size: 1, color: 'CCCCCC' };
  const shading = { fill: 'EEF0F4' };
  const mkCell = (text, header = false) => new TableCell({
    children: [new Paragraph({ children: _docxInlineRuns(TextRun, String(text ?? ''), header, 20) })],
    borders: { top: border, bottom: border, left: border, right: border },
    ...(header ? { shading } : {}),
  });

  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ children: headers.map(h => mkCell(h, true)), tableHeader: true }),
      ...rows.map(row => new TableRow({ children: row.map(c => mkCell(c)) })),
    ],
  });
}

// ── XLSX ──────────────────────────────────────────────────────────────────────

async function generateXlsx(spec) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'QuickMind';
  wb.created = new Date();

  const sheets = spec.sheets || [{ name: 'Sheet1', headers: spec.headers, rows: spec.rows }];

  for (const sh of sheets) {
    const ws = wb.addWorksheet(sh.name || 'Sheet1');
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
    // Auto-fit columns
    ws.columns.forEach(col => {
      let max = 10;
      col.eachCell({ includeEmpty: false }, cell => {
        const len = String(cell.value ?? '').length;
        if (len > max) max = len;
      });
      col.width = Math.min(max + 2, 50);
    });
  }

  return wb.xlsx.writeBuffer();
}

// ── MARKDOWN ──────────────────────────────────────────────────────────────────
// "The app should be able to generate .md files" (2026-11-08). A .md file is
// the model's own text: "content" is the whole document, kept as written (line
// endings made \n, one newline at the end). A spec in the PDF/Word shape (title,
// sections with heading, body and table) or a table's (headers and rows, or
// sheets) is written out as Markdown, so "make that a markdown file instead"
// works from the spec of a file made earlier. Images stay out: a .md file has
// nowhere to keep their bytes.

const _mdLines = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n');
const _mdCell = (c) => _mdLines(c).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim();

/** A GitHub-style table; rows are padded to the widest. '' when there is nothing. */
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

// ── Main export ───────────────────────────────────────────────────────────────

const MIME = {
  csv:  'text/csv',
  pdf:  'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  md:   'text/markdown',
};

// The extensions each type's file may carry; the first is the one it gets.
const EXTS = { csv: ['csv'], pdf: ['pdf'], docx: ['docx'], xlsx: ['xlsx'], md: ['md', 'markdown'] };
const _KNOWN_EXT = new Set(['csv', 'pdf', 'docx', 'doc', 'xlsx', 'xls', 'md', 'markdown', 'txt']);

/** What the model calls the type, as this file knows it ("Markdown", ".md" → md). */
function _typeOf(spec) {
  const t = String((spec && spec.type) || 'txt').trim().toLowerCase().replace(/^\./, '');
  return t === 'markdown' ? 'md' : t;
}

/**
 * The file's name, ending in its type's extension: "README" or "notes.txt" for
 * a Markdown file is "README.md" / "notes.md" (the bytes are Markdown, and the
 * name decides what opens it). A name already right is left alone, and so is
 * one for a type this file does not make. No name: "file.<ext>" (a company's
 * app never says QuickMind, ADR 0037).
 */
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

/**
 * Generate a file buffer from an AI-produced spec object.
 * @param {object} spec    Parsed [FILE] JSON from the AI
 * @param {Array<{buffer:Buffer,mime:string}>} [images]  Images the user attached
 *   to the chat, referenced by index in the spec (PDF/DOCX only).
 * @returns {{ buffer: Buffer, mime: string, filename: string }}
 */
async function generateFile(spec, images = []) {
  const type = _typeOf(spec);
  // Normalize EVERY image to an RGB PNG before embedding. pdfkit's JPEG parser
  // misreads the component count and declares colour JPEGs as DeviceGray (garbled
  // grayscale scanlines); its PNG path reads the colour type correctly. Converting
  // here covers all sources (pasted, picked, Redis-cached, screenshot) in one place.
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
    default:     buffer = Buffer.from(spec.content || '', 'utf8'); break;
  }
  const filename = _filenameFor(spec, type);
  return { buffer, mime: MIME[type] || 'application/octet-stream', filename };
}

module.exports = { generateFile, generateMarkdown };
