'use strict';

const crypto = require('crypto');

const LONG_TEXT = 80;
const LONG_LIST = 12;
const BIG_NUMBER_DIGITS = 4;
const BIG_NUMBERS = 10;
const LONG_DIGITS = 9;
const COLUMNS_MAX = 40;
const COLUMN_MAX = 60;
const PLACEHOLDER_RE = /\binput_(\d{1,2})(\.[A-Za-z0-9]{1,5})\b/g;

const DATA_REASONS = Object.freeze({
  long_text: `It has a text value longer than ${LONG_TEXT} characters.`,
  long_list: `It has a written-out list of ${LONG_LIST} or more values.`,
  many_numbers: `It has more than ${BIG_NUMBERS} numbers of ${BIG_NUMBER_DIGITS} or more digits written into it.`,
  long_number: `It has a number of ${LONG_DIGITS} or more digits (an account, phone or id number?).`,
  email: 'It has an email address in it.',
});

function scan(code) {
  const s = String(code || '');
  const strings = [];
  const comments = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '#') {
      const e = s.indexOf('\n', i);
      const end = e < 0 ? s.length : e;
      comments.push([i, end]);
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = s.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s.startsWith(q, j)) break;
        if (!triple && s[j] === '\n') break;
        j++;
      }
      const closed = s.startsWith(q, j);
      const end = Math.min(s.length, closed ? j + q.length : j);
      strings.push({ start: i, end, text: s.slice(i + q.length, Math.min(j, s.length)) });
      i = end;
      continue;
    }
    i++;
  }
  return { strings, comments };
}

function _cut(s, spans, put) {
  let out = '';
  let at = 0;
  for (const sp of spans) {
    out += s.slice(at, sp.start) + put(sp);
    at = sp.end;
  }
  return out + s.slice(at);
}

function _escape(re) {
  return re.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _extOf(name) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(String(name || ''));
  return m ? `.${m[1].toLowerCase()}` : '';
}

function placeholders(code, files = []) {
  let out = String(code || '');
  const names = (Array.isArray(files) ? files : [])
    .map((f, i) => ({ name: String((f && f.name) || ''), slot: `input_${i + 1}${_extOf(f && f.name) || '.txt'}` }))
    .filter((x) => x.name.length >= 3)
    .sort((a, b) => b.name.length - a.name.length);
  for (const x of names) out = out.replace(new RegExp(_escape(x.name), 'g'), x.slot);
  return out;
}

function stripComments(code) {
  const s = String(code || '');
  const { comments } = scan(s);
  const spans = comments.map(([start, end]) => {
    const ls = s.lastIndexOf('\n', start - 1) + 1;
    if (s.slice(ls, start).trim()) return { start, end };
    return { start: ls, end: s[end] === '\n' ? end + 1 : end };
  });
  const cut = _cut(s, spans, () => '');
  const lines = cut.split('\n').map((l) => l.replace(/\s+$/, ''));
  const out = [];
  for (const l of lines) {
    if (!l && (!out.length || !out[out.length - 1])) continue;
    out.push(l);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}

function hashOf(program) {
  const flat = String(program || '').split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean).join('\n');
  return crypto.createHash('sha256').update(flat).digest('hex');
}

function dataCheck(program) {
  const s = String(program || '');
  const { strings } = scan(s);
  const reasons = [];
  const add = (k) => { if (!reasons.includes(k)) reasons.push(k); };
  if (strings.some((x) => x.text.length > LONG_TEXT)) add('long_text');
  const masked = _cut(s, strings, () => 'S');
  for (const m of masked.matchAll(/[[({]([^[\](){}]*)[\])}]/g)) {
    const items = m[1].split(',').map((t) => t.trim()).filter(Boolean);
    if (items.length < LONG_LIST) continue;
    const lit = /^(S|[-+]?\d[\d_]*(\.\d+)?([eE][-+]?\d+)?)(\s*:\s*(S|[-+]?\d[\d_]*(\.\d+)?([eE][-+]?\d+)?))?$/;
    if (items.every((t) => lit.test(t))) add('long_list');
  }
  const nums = (masked.match(/(?<![\w.])\d[\d_]*(\.\d+)?/g) || []).filter((n) => n.replace(/[^\d]/g, '').length >= BIG_NUMBER_DIGITS);
  if (nums.length > BIG_NUMBERS) add('many_numbers');
  if (new RegExp(`\\d{${LONG_DIGITS},}`).test(s.replace(PLACEHOLDER_RE, ''))) add('long_number');
  if (strings.some((x) => /[^\s@"']+@[^\s@"']+\.[a-z]{2,}/i.test(x.text))) add('email');
  return reasons;
}

function inputKinds(program) {
  const s = String(program || '');
  const kinds = new Set();
  if (/\bread_csv\s*\(/.test(s)) kinds.add('CSV');
  if (/\bread_excel\s*\(|\bload_workbook\s*\(/.test(s)) kinds.add('Excel');
  if (/\bread_json\s*\(|\bjson\.load\s*\(/.test(s)) kinds.add('JSON');
  for (const m of s.matchAll(PLACEHOLDER_RE)) {
    const e = m[2].toLowerCase();
    if (e === '.csv') kinds.add('CSV');
    else if (e === '.xlsx' || e === '.xls') kinds.add('Excel');
    else if (e === '.json') kinds.add('JSON');
    else if (e === '.txt') kinds.add('text');
  }
  return [...kinds];
}

function outputKinds(program) {
  const s = String(program || '');
  const kinds = [];
  if (/\bsavefig\s*\(/.test(s)) kinds.push('chart (PNG)');
  if (/\.to_csv\s*\(/.test(s)) kinds.push('table (CSV)');
  if (/\.to_excel\s*\(|\bWorkbook\s*\(/.test(s)) kinds.push('Excel file');
  if (/\bDocument\s*\(/.test(s)) kinds.push('Word file');
  if (/\bPresentation\s*\(/.test(s)) kinds.push('PowerPoint file');
  if (/\bprint\s*\(/.test(s)) kinds.push('printed results');
  return kinds;
}

function _header(text) {
  const line = String(text || '').split(/\r?\n/).find((l) => l.trim()) || '';
  const cells = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; continue; }
    if (c === ',' && !q) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells.filter(Boolean);
}

function columnsUsed(program, files = []) {
  const lits = new Set(scan(program).strings.map((x) => x.text));
  const out = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || typeof f.text !== 'string') continue;
    for (const h of _header(f.text)) {
      if (h.length > COLUMN_MAX || !lits.has(h) || out.includes(h)) continue;
      out.push(h);
      if (out.length >= COLUMNS_MAX) return out;
    }
  }
  return out;
}

function prepare(code, files = []) {
  const program = stripComments(placeholders(code, files));
  return {
    program,
    hash: hashOf(program),
    inputs: inputKinds(program),
    columns: columnsUsed(program, files),
    outputs: outputKinds(program),
    dataReasons: dataCheck(program),
  };
}

function bind(program, files = []) {
  const list = Array.isArray(files) ? files : [];
  return String(program || '').replace(PLACEHOLDER_RE, (all, n) => {
    const f = list[Number(n) - 1];
    return f && f.name ? f.name : all;
  });
}

function programNote(program, files = []) {
  if (!program) return '';
  const unbound = [...new Set([...String(program).matchAll(PLACEHOLDER_RE)].map((m) => Number(m[1])))].filter((n) => !files[n - 1]);
  return '\n\nAPPROVED PROGRAM: the organization approved a program for this task, and it is run first as your first run_python call. '
    + 'When it works, answer from its results. When it fails because the files or column names differ, change only the names and run it again.'
    + (unbound.length ? ` It expects more data files than are attached (${unbound.map((n) => `input_${n}`).join(', ')}): say what is missing.` : '');
}

module.exports = {
  DATA_REASONS, LONG_TEXT, LONG_LIST, BIG_NUMBERS, BIG_NUMBER_DIGITS, LONG_DIGITS,
  scan, placeholders, stripComments, hashOf, dataCheck, inputKinds, outputKinds, columnsUsed, prepare, bind, programNote,
};
