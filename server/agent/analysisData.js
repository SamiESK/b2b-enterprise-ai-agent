'use strict';


const { repairModelJson } = require('../jsonRepair');

const MAX_FILES = 12;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_NAME = 80;
const EARLIER_SPECS_MAX = 6;
const SHEET_LINE = /^--- Sheet: (.*) ---\s*$/;
const KEEP_EXT = new Set(['.csv', '.tsv', '.json', '.txt']);

function _ext(name) {
  const m = /\.[A-Za-z0-9]{1,5}$/.exec(String(name || ''));
  return m ? m[0].toLowerCase() : '';
}

function cleanStem(raw, max = MAX_NAME) {
  return String(raw || '')
    .replace(/\.{2,}/g, '.')
    .replace(/[^\p{L}\p{N}._ -]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[\s._-]+$/, '')
    .slice(0, max)
    .replace(/[\s._-]+$/, '');
}

const _stemOf = (name) => String(name || '').split(/[\\/]/).pop().replace(/\.[A-Za-z0-9]{1,5}$/, '');

function safeName(raw, ext) {
  return `${cleanStem(_stemOf(raw), MAX_NAME - ext.length) || 'data'}${ext}`;
}

function sheetName(file, sheet) {
  const stem = cleanStem(_stemOf(file), 40) || 'data';
  return `${cleanStem(`${stem} - ${sheet}`, MAX_NAME - 4) || stem}.csv`;
}

function splitSheets(text) {
  const lines = String(text || '').split(/\r?\n/);
  if (!lines.some((l) => SHEET_LINE.test(l))) return null;
  const sheets = [];
  let cur = null;
  for (const line of lines) {
    const m = SHEET_LINE.exec(line);
    if (m) { cur = { sheet: m[1].trim() || `Sheet${sheets.length + 1}`, lines: [] }; sheets.push(cur); continue; }
    if (cur) cur.lines.push(line);
  }
  return sheets.map((s) => {
    while (s.lines.length && !s.lines[s.lines.length - 1].trim()) s.lines.pop();
    return { sheet: s.sheet, csv: s.lines.join('\n') + (s.lines.length ? '\n' : '') };
  }).filter((s) => s.csv.trim());
}

function filesFromAttachment(name, content) {
  const text = String(content || '');
  if (!text.trim()) return [];
  const sheets = splitSheets(text);
  if (sheets) {
    return sheets.map((s) => ({ name: sheetName(name, s.sheet), text: s.csv }));
  }
  const ext = _ext(name);
  return [{ name: safeName(name, KEEP_EXT.has(ext) ? ext : '.txt'), text }];
}

const ATTACHED_LINE = /^\[Attached file: (.+)\]\s*$/;

function splitJoined(text, fallbackName) {
  const lines = String(text || '').split(/\r?\n/);
  if (!ATTACHED_LINE.test(lines[0] || '')) return [{ name: fallbackName, content: text }];
  const out = [];
  for (const line of lines) {
    const m = ATTACHED_LINE.exec(line);
    if (m) { out.push({ name: m[1].trim(), lines: [] }); continue; }
    out[out.length - 1].lines.push(line);
  }
  return out.map((f) => ({ name: f.name, content: f.lines.join('\n') }));
}

function fromAttachments({ files, fileText, fileName } = {}) {
  const list = Array.isArray(files) && files.length
    ? files.filter((f) => f && typeof f.content === 'string')
    : (typeof fileText === 'string' && fileText.trim() ? splitJoined(fileText, fileName || 'attachment') : []);
  return list.flatMap((f) => filesFromAttachment(f.name, f.content));
}

function _cell(v) {
  const s = v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers, rows) {
  const out = [];
  if (Array.isArray(headers) && headers.length) out.push(headers.map(_cell).join(','));
  for (const r of Array.isArray(rows) ? rows : []) out.push((Array.isArray(r) ? r : [r]).map(_cell).join(','));
  return out.length ? `${out.join('\n')}\n` : '';
}

function _blocks(text) {
  const out = [];
  const re = /\[FILE\]([\s\S]*?)\[\/FILE\]/g;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[1]);
  return out;
}

function _specFiles(spec) {
  if (!spec || typeof spec !== 'object') return [];
  const type = String(spec.type || '').toLowerCase();
  if (type === 'csv') {
    const text = toCsv(spec.headers, spec.rows);
    return text ? [{ name: safeName(spec.filename || 'table', '.csv'), text }] : [];
  }
  if (type === 'xlsx' && Array.isArray(spec.sheets)) {
    return spec.sheets.filter((s) => s && typeof s === 'object').map((s, i) => ({
      name: sheetName(spec.filename || 'workbook', s.name || `Sheet${i + 1}`),
      text: toCsv(s.headers, s.rows),
    })).filter((f) => f.text);
  }
  return [];
}

function fromEarlierFiles(history) {
  const specs = [];
  for (const m of Array.isArray(history) ? history : []) {
    if (!m || m.role !== 'assistant' || typeof m.content !== 'string' || !m.content.includes('[FILE]')) continue;
    for (const raw of _blocks(m.content)) {
      try { specs.push(repairModelJson(raw)); } catch { }
    }
  }
  const byName = new Map();
  for (const spec of specs.slice(-EARLIER_SPECS_MAX)) {
    for (const f of _specFiles(spec)) byName.set(f.name.toLowerCase(), f);
  }
  return [...byName.values()];
}

const SOURCES = Object.freeze({
  attachments: (ctx) => fromAttachments(ctx.attachments || {}),
  earlierFiles: (ctx) => fromEarlierFiles(ctx.history),
});

function _unique(files) {
  const seen = new Set();
  return files.map((f) => {
    let name = f.name;
    const ext = _ext(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 2; seen.has(name.toLowerCase()); n++) name = `${stem.slice(0, MAX_NAME - ext.length - 5)}_${n}${ext}`;
    seen.add(name.toLowerCase());
    return { ...f, name };
  });
}

async function gather(ctx = {}, { sources = SOURCES, order = Object.keys(sources) } = {}) {
  const all = [];
  const failed = [];
  for (const key of order) {
    const load = sources[key];
    if (typeof load !== 'function') continue;
    try {
      const got = await load(ctx);
      for (const f of Array.isArray(got) ? got : []) {
        if (f && typeof f.name === 'string' && (typeof f.text === 'string' || Buffer.isBuffer(f.data))) all.push({ ...f, source: key });
      }
    } catch { failed.push(key); }
  }
  const files = [];
  let total = 0;
  let dropped = 0;
  for (const f of _unique(all)) {
    const size = Buffer.isBuffer(f.data) ? f.data.length : Buffer.byteLength(f.text, 'utf8');
    if (files.length >= MAX_FILES || total + size > MAX_TOTAL_BYTES) { dropped++; continue; }
    total += size;
    files.push(f);
  }
  return { files, dropped, failed, bytes: total };
}

module.exports = {
  SOURCES, gather, splitSheets, filesFromAttachment, fromAttachments, fromEarlierFiles, toCsv, safeName, sheetName,
  LIMITS: { MAX_FILES, MAX_TOTAL_BYTES, MAX_NAME, EARLIER_SPECS_MAX },
};
