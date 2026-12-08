'use strict';


const FILE_CHECKS = require('../fileChecks');
const sandbox = require('../sandboxClient');
const DATA = require('./analysisData');

const MAX_FILES = 12;
const FILE_BYTES = 10_000_000;
const TOTAL_BYTES = 20_000_000;
const MAX_NAME = DATA.LIMITS.MAX_NAME;
const TYPES = Object.freeze({
  png: { ext: '.png', label: 'PNG picture' },
  jpeg: { ext: '.jpg', label: 'JPEG picture' },
  gif: { ext: '.gif', label: 'GIF picture' },
  webp: { ext: '.webp', label: 'WebP picture' },
  pdf: { ext: '.pdf', label: 'PDF' },
  docx: { ext: '.docx', label: 'Word document' },
  xlsx: { ext: '.xlsx', label: 'Excel workbook' },
  pptx: { ext: '.pptx', label: 'PowerPoint deck' },
  csv: { ext: '.csv', label: 'CSV table' },
  tsv: { ext: '.tsv', label: 'TSV table' },
  json: { ext: '.json', label: 'JSON file' },
  txt: { ext: '.txt', label: 'text file' },
});
const PICTURES = new Set(['png', 'jpeg', 'gif', 'webp']);
const ORIGINAL_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.pptx']);
const APP_TOO_LARGE = 'it is larger than the app sends as a file, so only its text arrived';

function _int(env, name, dflt) {
  const n = parseInt(env && env[name], 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function limits(env = process.env) {
  return {
    maxFiles: _int(env, 'CODE_TASK_MAX_INPUTS', MAX_FILES),
    fileBytes: _int(env, 'CODE_TASK_INPUT_FILE_BYTES', FILE_BYTES),
    totalBytes: _int(env, 'CODE_TASK_INPUT_TOTAL_BYTES', TOTAL_BYTES),
  };
}

const _starts = (b, bytes, at = 0) => b.length >= at + bytes.length && bytes.every((v, i) => b[at + i] === v);

const officeType = (b) => FILE_CHECKS.officeType(b, { deep: false });

function contentType(b) {
  if (!Buffer.isBuffer(b) || !b.length) return { reason: 'empty' };
  if (_starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { type: 'png' };
  if (_starts(b, [0xff, 0xd8, 0xff])) return { type: 'jpeg' };
  if (_starts(b, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || _starts(b, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return { type: 'gif' };
  if (_starts(b, [0x52, 0x49, 0x46, 0x46]) && _starts(b, [0x57, 0x45, 0x42, 0x50], 8)) return { type: 'webp' };
  if (_starts(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { type: 'pdf' };
  if (_starts(b, [0x50, 0x4b, 0x03, 0x04])) return officeType(b);
  return { reason: 'type' };
}

const _ext = (name) => {
  const m = /\.[A-Za-z0-9]{1,5}$/.exec(String(name || ''));
  return m ? m[0].toLowerCase() : '';
};
const _shown = (name) => String(name == null ? '' : name).split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]+/gu, '_').slice(0, MAX_NAME) || 'file';
const _why = (reason) => sandbox.INPUT_REASONS[reason] || sandbox.INPUT_REASONS.unreadable;
const _fromBase64 = (s) => (typeof s === 'string' && s && /^[A-Za-z0-9+/]*={0,2}$/.test(s) ? Buffer.from(s, 'base64') : null);
const _textType = (name) => {
  const e = _ext(name).slice(1);
  return e === 'csv' || e === 'tsv' || e === 'json' ? e : 'txt';
};

function _free(name, taken) {
  if (!taken.has(name.toLowerCase())) return name;
  const ext = _ext(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 2; ; n++) {
    const tail = `_${n}${ext}`;
    const other = `${stem.slice(0, MAX_NAME - tail.length)}${tail}`;
    if (!taken.has(other.toLowerCase())) return other;
  }
}

function _pictures(list, stem, source, into, leftOut, L) {
  (Array.isArray(list) ? list : []).forEach((img, i) => {
    const name = `${stem}-${i + 1}`;
    const b64 = img && typeof img.data === 'string' ? img.data : '';
    if (b64.length > Math.ceil(L.fileBytes / 3) * 4) { leftOut.push({ name, why: _why('too_large') }); return; }
    const data = _fromBase64(b64);
    const got = data ? contentType(data) : { reason: 'unreadable' };
    if (!got.type || !PICTURES.has(got.type)) { leftOut.push({ name, why: _why(got.reason || 'type') }); return; }
    into.push({ name: `${name}${TYPES[got.type].ext}`, type: got.type, data, source });
  });
}

function build({ attachments = {}, history = [], images = [], earlierImages = [], realFiles = true } = {}, { env = process.env } = {}) {
  const L = limits(env);
  const all = [];
  const leftOut = [];
  const whole = new Set();
  const noted = new Set();
  for (const o of Array.isArray(attachments.originals) ? attachments.originals : []) {
    if (!o || typeof o !== 'object') continue;
    const shown = _shown(o.name);
    if (o.leftOut === 'too_large') { leftOut.push({ name: shown, why: APP_TOO_LARGE }); noted.add(shown.toLowerCase()); continue; }
    if (typeof o.data !== 'string' || !o.data) continue;
    noted.add(shown.toLowerCase());
    if (o.data.length > Math.ceil(L.fileBytes / 3) * 4) { leftOut.push({ name: shown, why: _why('too_large') }); continue; }
    const data = _fromBase64(o.data);
    const got = data ? contentType(data) : { reason: 'unreadable' };
    if (!got.type) { leftOut.push({ name: shown, why: _why(got.reason) }); continue; }
    whole.add(shown.toLowerCase());
    all.push({ name: DATA.safeName(o.name, TYPES[got.type].ext), type: got.type, data, source: 'attachments' });
  }
  _pictures(images, 'image', 'attachments', all, leftOut, L);
  const docs = Array.isArray(attachments.files) && attachments.files.length
    ? attachments.files.filter((f) => f && typeof f.content === 'string' && f.content.trim()).map((f) => String(f.name || ''))
    : (typeof attachments.fileText === 'string' && attachments.fileText.trim() ? [String(attachments.fileName || '')] : []);
  const textOnly = [];
  for (const name of docs) {
    const shown = _shown(name);
    if (ORIGINAL_EXTS.has(_ext(name)) && !noted.has(shown.toLowerCase()) && !textOnly.includes(shown)) textOnly.push(shown);
  }
  for (const f of DATA.fromAttachments(attachments)) all.push({ name: f.name, type: _textType(f.name), text: f.text, source: 'attachments' });
  for (const f of DATA.fromEarlierFiles(history)) all.push({ name: f.name, type: _textType(f.name), text: f.text, source: 'earlierFiles' });
  _pictures(earlierImages, 'earlier-image', 'earlierImages', all, leftOut, L);
  const oldSandbox = realFiles ? [] : all.filter((f) => Buffer.isBuffer(f.data)).map((f) => f.name);
  const usable = realFiles ? all : all.filter((f) => !Buffer.isBuffer(f.data));

  const files = [];
  const taken = new Set();
  let total = 0;
  for (const f of usable) {
    const bytes = Buffer.isBuffer(f.data) ? f.data.length : Buffer.byteLength(f.text, 'utf8');
    if (!bytes) continue;
    if (files.length >= L.maxFiles) { leftOut.push({ name: f.name, why: _why('too_many') }); continue; }
    if (bytes > L.fileBytes) { leftOut.push({ name: f.name, why: _why('too_large') }); continue; }
    if (total + bytes > L.totalBytes) { leftOut.push({ name: f.name, why: _why('job_too_large') }); continue; }
    const name = _free(f.name, taken);
    taken.add(name.toLowerCase());
    total += bytes;
    files.push({ ...f, name, bytes });
  }
  return { files, leftOut, textOnly, whole: realFiles ? [...whole] : [], oldSandbox, bytes: total };
}

function notes(inputs, result = null) {
  const out = [];
  const i = inputs || {};
  const left = [...(i.leftOut || [])];
  for (const r of (result && result.inputsRefused) || []) left.push({ name: r.name, why: _why(r.reason) });
  if (left.length || (result && result.inputsRefusedMore)) {
    const named = left.map((x) => `${x.name} (${x.why})`).join('; ');
    const more = result && result.inputsRefusedMore ? `${named ? '; ' : ''}and ${result.inputsRefusedMore} more that are not listed` : '';
    out.push(`Attached files that were NOT given to the program: ${named}${more}. Tell the user plainly which were left out and why.`);
  }
  if ((i.textOnly || []).length) {
    out.push(`Only the text of these attached files arrived, not the files themselves: ${i.textOnly.join(', ')}. `
      + 'A program can read that text, but it cannot merge, split, convert, stamp or edit the original file, because the original is not here. '
      + 'When the request needs the original file, say plainly that this cannot be done with this file yet and why, '
      + 'and never present a file rebuilt from the text as if it were the original.');
  }
  if ((i.oldSandbox || []).length) {
    out.push(`The sandbox on this server is an older version that cannot take files, so these attached files were NOT given to the program: ${i.oldSandbox.join(', ')}. `
      + 'Their text was given where the app sent it. A program can read that text, but it cannot open, merge, split, convert, stamp or edit the files themselves. '
      + 'Tell the user plainly that the server\'s sandbox needs an update before a program can work on the files themselves, '
      + 'and never present a file rebuilt from the text as if it were the original.');
  }
  return out;
}

module.exports = {
  TYPES, PICTURES, ORIGINAL_EXTS, limits, contentType, officeType, build, notes, why: _why,
  LIMITS: { MAX_FILES, FILE_BYTES, TOTAL_BYTES },
};
