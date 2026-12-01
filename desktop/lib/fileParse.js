'use strict';

/**
 * Reading a file the user attached, for the AI: images (vision), PDFs, DOCX,
 * XLSX, CSV and plain text. (Legacy binary .xls is not supported: exceljs
 * reads .xlsx only.)
 *
 * This runs in the file reader's own process (fileParseWorker.js, started by
 * fileParseHost.js), NEVER on the main process's thread. It used to run there,
 * inside the parse-file handler: pdf.js's first load alone held that thread for
 * about 1.7 s and a small PDF another half second, and the main thread is the
 * one every window and the global input hook wait on. Picking a file in the
 * strip brought up the beachball and stalled the cursor (2026-10-22).
 *
 * The caller has already checked the path (allowed, real, under the size cap).
 */

const fs = require('fs');
const pathMod = require('path');
const { ATTACH_MAX_BYTES, ATTACH_TEXT_MAX, XLSX_STREAM_ABOVE, megabytes } = require('./attachLimits');
const { cutWithNote } = require('./contextBudget');

// Word and Excel files were capped at 5 MB as a guard against ZIP bombs
// (2026-11-08: raised to every attachment's limit, attachLimits.js). This
// process is the file reader's own: a file that expands past its memory ends
// this read with an error, never the app.
const ARCHIVE_MAX_SIZE = ATTACH_MAX_BYTES;

/** A file's text as it goes with a command: whole up to ATTACH_TEXT_MAX, else
 *  cut there with a note saying how much was left out (contextBudget.js). */
const _attachText = (text) => cutWithNote(String(text || '').trim(), ATTACH_TEXT_MAX);

// pdf-parse bundles a browser build of pdf.js that expects DOM globals. Stub
// them before the first require so the module loads cleanly in Node/Electron.
function _stubDomGlobals() {
  if (typeof global.DOMMatrix === "undefined")  global.DOMMatrix  = class DOMMatrix  { constructor() {} };
  if (typeof global.ImageData === "undefined")  global.ImageData  = class ImageData  { constructor() {} };
  if (typeof global.Path2D    === "undefined")  global.Path2D     = class Path2D     { constructor() {} };
}

// Load pdf.js ahead of the first PDF (the file picker asks for this as it
// opens), so a chosen PDF does not also wait for the load.
async function warm() {
  _stubDomGlobals();
  try {
    await import('pdfjs-dist/legacy/build/pdf.mjs');
    await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  } catch { /* not installed: the PDF path falls back to pdf-parse, and says so */ }
}

// ── Primary PDF text extractor (pdfjs-dist) ─────────────────────────────────
// Modern pdf.js reads everything pdf-parse's ancient bundle can't: pdfkit output
// (our own files), object/xref streams, CID fonts, and most real-world PDFs.
// Defensive: if the optional dependency isn't installed, returns '' so the
// caller falls back to pdf-parse / the raw extractor instead of throwing.
async function _extractPdfViaPdfjs(buf) {
  let pdfjs;
  try {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch (e) {
    console.warn('[file] pdfjs-dist NOT loaded (run `npm install` in desktop/):', e?.message);
    return '';
  }
  try {
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(buf),
      useSystemFonts: true,
      disableFontFace: true,
      isEvalSupported: false,
    }).promise;
    let out = '';
    const maxPages = Math.min(doc.numPages, 300);
    for (let i = 1; i <= maxPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let line = '', lastY = null;
      for (const it of tc.items) {
        if (typeof it.str !== 'string') continue;
        const y = Array.isArray(it.transform) ? it.transform[5] : null;
        // New line when the baseline drops (or the item declares an EOL).
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) { out += line.replace(/\s+$/, '') + '\n'; line = ''; }
        line += it.str + (it.hasEOL ? '\n' : (it.str.endsWith(' ') ? '' : ' '));
        lastY = y;
      }
      out += line.replace(/\s+$/, '') + '\n\n';
      if (out.length > 400000) break;
    }
    const result = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    console.log(`[file] pdfjs-dist: ${doc.numPages} page(s), ${result.length} chars extracted`);
    try { await doc.destroy(); } catch {}
    return result;
  } catch (e) {
    console.warn('[file] pdfjs-dist parse error:', e?.message);
    return '';
  }
}

// ── Scanned-PDF page-image extraction (for OCR-by-vision) ───────────────────
// A scanned PDF has NO text — each page is an embedded image. We pull those page
// images out (JPEG XObjects) and hand them to the vision model so it can READ the
// scan. Downscale so 15 pages stay comfortably under the request body limit.
// Re-encode ANY image to a clean baseline RGB JPEG. pdfkit (used to embed images
// into generated PDFs) only renders BASELINE JPEGs — a progressive or CMYK JPEG
// (very common straight from a phone) comes out as garbled grayscale scanlines.
// Re-encoding through canvas guarantees a baseline RGB image, flattens any alpha
// on white, and caps the largest dimension so huge photos stay a sane size.
async function _reencodeImageBaseline(buf, maxDim = 2000, quality = 0.9) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const img = await loadImage(buf);
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return c.toBuffer('image/jpeg', quality); // always baseline RGB
}

async function _downscaleJpeg(buf, maxW = 1400, quality = 0.68) {
  try {
    const { createCanvas, loadImage } = require('@napi-rs/canvas');
    const img = await loadImage(buf);
    const scale = Math.min(1, maxW / img.width);
    if (scale >= 1 && buf.length < 200000) return buf; // already small enough
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return c.toBuffer('image/jpeg', quality);
  } catch { return buf; } // canvas unavailable — send the original
}
async function _extractPdfImages(buf, maxPages = 35) {
  const s = buf.toString('latin1');
  const re = /stream\r?\n/g;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(s)) !== null && out.length < maxPages) {
    const dictStart = s.lastIndexOf('<<', m.index);
    if (dictStart === -1) continue;
    const dict = s.slice(dictStart, m.index);
    if (!/\/Subtype\s*\/Image/.test(dict) || !/\/DCTDecode/.test(dict)) continue; // JPEG page images only
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end === -1) continue;
    let e = end;
    while (e > start && (s[e - 1] === '\n' || s[e - 1] === '\r')) e--;
    const jpg = buf.slice(start, e);
    if (jpg.length < 4000) continue;                  // skip tiny images (icons/logos)
    if (jpg[0] !== 0xff || jpg[1] !== 0xd8) continue; // not a JPEG
    const key = `${jpg.length}:${jpg[Math.min(100, jpg.length - 1)]}`;
    if (seen.has(key)) continue;                      // cheap dedup (same image reused)
    seen.add(key);
    const small = await _downscaleJpeg(jpg);
    out.push({ base64: small.toString('base64'), mimeType: 'image/jpeg' });
  }
  return out;
}

// ── Fallback PDF text extractor ─────────────────────────────────────────────
// pdf-parse bundles an ancient pdf.js (v1.10.100) that throws "bad XRef entry"
// on PDFs generated by pdfkit — i.e. QuickMind's OWN output can't be re-read.
// This decodes content streams directly (Flate via zlib) and pulls text from
// Tj/TJ operators (hex + literal strings), which covers pdfkit's standard-font
// output. Used only when pdf-parse fails, so normal PDFs keep their better path.
function _pdfDecodeHex(h) {
  h = h.replace(/\s+/g, '');
  if (h.length % 2) h += '0';
  let s = '';
  for (let i = 0; i < h.length; i += 2) s += String.fromCharCode(parseInt(h.substr(i, 2), 16));
  return s;
}
function _pdfUnescapeLit(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (m, g) =>
    ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[g]
      ?? String.fromCharCode(parseInt(g, 8))));
}
function _pdfTextFromContent(content) {
  let out = '';
  // Each pdfkit text fragment is its own BT…Tm…TJ…ET block, so treat Tm/Td/TD/
  // T*/ET as line/fragment breaks — otherwise heading and body run together.
  const re = /\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:\\.|[^\\()])*)\)\s*Tj|<([0-9A-Fa-f\s]*)>\s*Tj|(T\*|Td|TD|Tm|ET)/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    if (m[1] !== undefined) {                    // [ ... ] TJ  (array of runs + kerning)
      const sre = /<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\()])*)\)|(-?\d+\.?\d*)/g;
      let t;
      while ((t = sre.exec(m[1])) !== null) {
        if (t[1] !== undefined) out += _pdfDecodeHex(t[1]);
        else if (t[2] !== undefined) out += _pdfUnescapeLit(t[2]);
        else if (t[3] !== undefined && parseFloat(t[3]) < -120) out += ' '; // big kern → space
      }
    } else if (m[2] !== undefined) out += _pdfUnescapeLit(m[2]); // (str) Tj
    else if (m[3] !== undefined) out += _pdfDecodeHex(m[3]);     // <hex> Tj
    else if (m[4]) out += '\n';                                  // line move
  }
  return out;
}
function _extractPdfTextRaw(buf) {
  const zlib = require('zlib');
  const str = buf.toString('latin1');
  let out = '';
  const re = /stream/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    let p = m.index + 6;
    if (str[p] === '\r') p++;
    if (str[p] === '\n') p++;
    const end = str.indexOf('endstream', p);
    if (end === -1) continue;
    const chunk = buf.slice(p, end);
    let c;
    try { c = zlib.inflateSync(chunk).toString('latin1'); }
    catch { try { c = zlib.inflateRawSync(chunk).toString('latin1'); } catch { c = chunk.toString('latin1'); } }
    if (c.indexOf('BT') === -1) continue;        // not a text content stream (image/font) — skip
    out += _pdfTextFromContent(c) + '\n';
    if (out.length > 200000) break;              // safety cap
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Parse one file into what an attachment carries: { type: 'image', name,
 * mimeType, base64, … } or { type: 'text', name, content, preview }. Throws an
 * Error whose message is shown to the user.
 */
async function parseFileAt(filePath, resolved = filePath) {
  const ext = pathMod.extname(filePath).toLowerCase();
  const name = pathMod.basename(filePath);
  const stat = fs.statSync(filePath);

  const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"];

  if (IMAGE_EXTS.includes(ext)) {
    let buf = fs.readFileSync(filePath);
    const mimeMap = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
                      ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };
    let mimeType = mimeMap[ext] || "image/png";
    // Normalize to a baseline RGB JPEG so it (a) renders correctly when embedded
    // into a generated PDF and (b) is a sane size for vision. A raw progressive/
    // CMYK phone JPEG embeds as garbled grayscale scanlines otherwise.
    try {
      buf = await _reencodeImageBaseline(buf);
      mimeType = "image/jpeg";
    } catch (e) {
      console.warn('[file] image normalize failed, using original:', e?.message);
    }
    const base64 = buf.toString("base64");
    return { type: "image", name, mimeType, base64, preview: null };
  }

  if (ext === ".pdf") {
    _stubDomGlobals();
    const buf = fs.readFileSync(filePath);
    // 1. pdfjs-dist — robust modern parser (handles pdfkit output, object
    //    streams, CID fonts). 2. pdf-parse — fast for classic PDFs. 3. raw
    //    content-stream extractor. Each returns '' on failure so we chain down.
    let text = await _extractPdfViaPdfjs(buf);
    if (text) console.log('[file] PDF read via pdfjs-dist');
    if (!text) {
      try {
        const pdfParse = require("pdf-parse");
        const data = await pdfParse(buf);
        text = (data.text || '').trim();
        if (text) console.log('[file] PDF read via pdf-parse');
      } catch (e) {
        console.warn('[file] pdf-parse failed:', e?.message);
      }
    }
    if (!text) {
      const rawLen = (text = _extractPdfTextRaw(buf)).length;
      console.log(`[file] raw extractor: ${rawLen} chars`);
      if (text) console.log('[file] PDF read via raw fallback extractor');
    }
    if (text) {
      const content = _attachText(text);
      return { type: "text", name, content, preview: content.slice(0, 300) };
    }
    // No text anywhere → scanned PDF. Pull the page images out and hand them to
    // the vision model to READ (OCR-by-vision). Each page becomes an image the
    // model can see, so a scanned contract behaves like an attached document.
    const pageImgs = await _extractPdfImages(buf);
    if (pageImgs.length) {
      console.log(`[file] scanned PDF → ${pageImgs.length} page image(s) for vision (${name})`);
      const named = pageImgs.map((im, i) => ({ ...im, name: `${name} — page ${i + 1}`, type: 'image' }));
      return {
        type: 'image',
        name,
        mimeType: named[0].mimeType,
        base64: named[0].base64,
        _allImages: named,
        _scanned: true,
        preview: null,
      };
    }
    console.warn(`[file] PDF has no text AND no extractable page images (${name}, ${stat.size} bytes)`);
    throw new Error("Couldn't read this PDF — it appears to be a scan in a format we can't read yet (only JPEG-based scans are supported). Try a text-based PDF.");
  }

  if (ext === ".docx") {
    if (stat.size > ARCHIVE_MAX_SIZE) throw new Error(`File too large (max ${megabytes(ARCHIVE_MAX_SIZE)}): ${name}`);
    const mammoth = require("mammoth");
    const result = await mammoth.extractRawText({ path: resolved });
    const content = _attachText(result.value);
    return { type: "text", name, content, preview: content.slice(0, 300) };
  }

  if (ext === ".xls") {
    // Legacy binary .xls (BIFF) is not supported by exceljs. We dropped the
    // `xlsx` package due to an unpatched prototype-pollution / ReDoS advisory,
    // so ask the user to re-save in the modern format.
    throw new Error(`Legacy .xls files aren't supported — please re-save "${name}" as .xlsx and try again.`);
  }

  if (ext === ".xlsx") {
    if (stat.size > ARCHIVE_MAX_SIZE) throw new Error(`File too large (max ${megabytes(ARCHIVE_MAX_SIZE)}): ${name}`);
    const ExcelJS = require("exceljs");
    // A big workbook is read as a stream and stops once its text is in hand:
    // loaded whole, exceljs takes many times the file's size in memory.
    if (stat.size > XLSX_STREAM_ABOVE) {
      const content = await _xlsxTextStreaming(ExcelJS, resolved);
      return { type: "text", name, content, preview: content.slice(0, 300) };
    }
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(resolved);

    const MAX_ROWS_PER_SHEET = 5000;

    // Stringify any exceljs cell value (string/number/bool/Date/formula/rich
    // text/hyperlink/error) and CSV-escape it.
    const csvCell = (v) => {
      let s;
      if (v === null || v === undefined) s = '';
      else if (v instanceof Date) s = v.toISOString();
      else if (typeof v === 'object') {
        if (Array.isArray(v.richText)) s = v.richText.map(t => t.text).join('');
        else if (v.result !== undefined && v.result !== null) s = String(v.result); // formula → cached result
        else if (v.text !== undefined && v.text !== null) s = String(v.text);        // hyperlink
        else if (v.error !== undefined && v.error !== null) s = String(v.error);      // error cell
        else s = '';
      } else s = String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    let content = "";
    wb.eachSheet((ws) => {
      if (content.length > ATTACH_TEXT_MAX) return; // the rest would be cut anyway
      const colCount = ws.columnCount;
      const lines = [];
      let rowCount = 0;
      ws.eachRow({ includeEmpty: false }, (row) => {
        if (rowCount >= MAX_ROWS_PER_SHEET) return;
        // Read by explicit column index (1-based) so empty middle cells stay
        // aligned — row.values is sparse and would collapse holes under map().
        const cells = [];
        for (let c = 1; c <= colCount; c++) cells.push(csvCell(row.getCell(c).value));
        while (cells.length && cells[cells.length - 1] === '') cells.pop(); // trim trailing empties
        lines.push(cells.join(','));
        rowCount++;
      });
      content += `--- Sheet: ${ws.name} ---\n${lines.join('\n')}\n\n`;
    });
    content = _attachText(content);
    return { type: "text", name, content, preview: content.slice(0, 300) };
  }

  if ([".csv", ".txt", ".md", ".json", ".log", ".yaml", ".yml", ".xml", ".html", ".htm"].includes(ext)) {
    const content = _textFileHead(filePath, stat.size);
    return { type: "text", name, content, preview: content.slice(0, 300) };
  }

  throw new Error(`Unsupported file type: ${ext}`);
}

/**
 * A text file's text as it goes with a command, reading no more of it than
 * that: a 100 MB log is not read whole to send its first 200,000 characters.
 * UTF-8 takes at most 4 bytes a character, so that many bytes always hold the
 * budget; a cut says how much of the file was left.
 */
function _textFileHead(filePath, size) {
  const want = Math.min(size, ATTACH_TEXT_MAX * 4 + 4);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(filePath, 'r');
  let got = 0;
  try { got = fs.readSync(fd, buf, 0, want, 0); } finally { fs.closeSync(fd); }
  let text = buf.subarray(0, got).toString('utf8');
  if (got < size) text = text.replace(/\uFFFD+$/, '');   // a character cut by the read
  text = text.trim();
  if (text.length > ATTACH_TEXT_MAX) {
    // Read only in part: how much more there was is not known in characters.
    if (got < size) return `${text.slice(0, ATTACH_TEXT_MAX)}\n\n[… context truncated: the rest of the file was not included]`;
    return _attachText(text);
  }
  if (got < size) {
    const left = String(size - got).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${text}\n\n[… context truncated: the last ${left} bytes of the file were not included]`;
  }
  return text;
}

/**
 * A big workbook's text, read as a stream (exceljs WorkbookReader): every
 * sheet as CSV, as the in-memory path writes it, stopping once the text
 * reaches ATTACH_TEXT_MAX. The note says it stopped there.
 */
async function _xlsxTextStreaming(ExcelJS, filePath) {
  const cell = (v) => {
    let s;
    if (v === null || v === undefined) s = '';
    else if (v instanceof Date) s = v.toISOString();
    else if (typeof v === 'object') {
      if (Array.isArray(v.richText)) s = v.richText.map((t) => t.text).join('');
      else if (v.result !== undefined && v.result !== null) s = String(v.result);
      else if (v.text !== undefined && v.text !== null) s = String(v.text);
      else if (v.error !== undefined && v.error !== null) s = String(v.error);
      else s = '';
    } else s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(filePath, { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit' });
  let content = '';
  let stopped = false;
  outer: for await (const ws of reader) {
    content += `--- Sheet: ${ws.name || ws.id || ''} ---\n`;
    for await (const row of ws) {
      const values = Array.isArray(row.values) ? row.values.slice(1) : [];
      const cells = values.map(cell);
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      content += `${cells.join(',')}\n`;
      if (content.length > ATTACH_TEXT_MAX) { stopped = true; break outer; }
    }
    content += '\n';
  }
  const text = content.trim();
  if (stopped) return `${text.slice(0, ATTACH_TEXT_MAX)}\n\n[… context truncated: the rest of the workbook was not included]`;
  return text;
}

module.exports = { parseFileAt, warm, ARCHIVE_MAX_SIZE, _extractPdfTextRaw, _textFileHead, _xlsxTextStreaming };
