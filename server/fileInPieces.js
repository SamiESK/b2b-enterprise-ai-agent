'use strict';


const MAX_ROUNDS = 12;
const MATERIAL_MAX = require('./promptTooLong').MOST_A_MODEL_READS;
function materialFor(material) {
  const m = String(material);
  if (m.length <= MATERIAL_MAX) return m;
  return `${m.slice(0, MATERIAL_MAX)}\n… (cut: the first ${MATERIAL_MAX.toLocaleString('en-US')} of ${m.length.toLocaleString('en-US')} characters)`;
}

function isCut(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('{')) return false;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
  }
  return inStr || depth > 0;
}

const _type = (spec) => {
  const t = String((spec && spec.type) || '').trim().toLowerCase().replace(/^\./, '');
  return t === 'markdown' ? 'md' : t;
};

function kindOf(spec) {
  if (!spec || typeof spec !== 'object') return null;
  if (Array.isArray(spec.sections) && spec.sections.length) return 'sections';
  if (Array.isArray(spec.sheets) && spec.sheets.length) return 'sheetRows';
  if (Array.isArray(spec.rows)) return 'rows';
  if (typeof spec.content === 'string') return 'content';
  if (_type(spec) === 'pdf' || _type(spec) === 'docx') return 'sections';
  return null;
}

const KEEP_PARTIAL_CHARS = 1500;

const _hasContent = (x) => !!(x && typeof x === 'object' && (x.heading || x.body || x.table || x.content));

function tidyTail(spec, kind) {
  if (kind === 'sections') {
    while (spec.sections.length && !_hasContent(spec.sections[spec.sections.length - 1])) spec.sections.pop();
    const last = spec.sections[spec.sections.length - 1];
    if (last && String(last.body || '').length >= KEEP_PARTIAL_CHARS) return true;
    if (last) spec.sections.pop();
    return false;
  }
  if (kind === 'sheetRows') {
    const sh = spec.sheets[spec.sheets.length - 1];
    if (sh && Array.isArray(sh.rows) && sh.rows.length) sh.rows.pop();
    return false;
  }
  if (kind === 'rows') {
    if (spec.rows.length) spec.rows.pop();
    return false;
  }
  if (kind === 'content') {
    const at = spec.content.lastIndexOf('\n\n');
    if (at > 0 && spec.content.length - at < KEEP_PARTIAL_CHARS) { spec.content = spec.content.slice(0, at + 2); return false; }
    return true;
  }
  return false;
}

function soFar(spec, kind, partial) {
  const head = { type: spec.type, filename: spec.filename, title: spec.title };
  if (kind === 'sections') {
    const s = spec.sections || [];
    const last = s[s.length - 1];
    return JSON.stringify({
      ...head, sectionsSoFar: s.length, headingsSoFar: s.map((x) => x && x.heading).filter(Boolean),
      lastSections: partial && last ? [...s.slice(-2, -1), { ...last, body: String(last.body || '').slice(-4000), note: 'this section stops in the middle; its body ends with the text above' }] : s.slice(-2),
    });
  }
  if (kind === 'sheetRows') {
    const sh = spec.sheets[spec.sheets.length - 1] || {};
    return JSON.stringify({ ...head, sheetsSoFar: spec.sheets.map((x) => x && x.name), sheet: sh.name, headers: sh.headers, rowsSoFar: (sh.rows || []).length, lastRows: (sh.rows || []).slice(-15) });
  }
  if (kind === 'rows') {
    return JSON.stringify({ ...head, headers: spec.headers, rowsSoFar: spec.rows.length, lastRows: spec.rows.slice(-15) });
  }
  return JSON.stringify({ ...head, charactersSoFar: spec.content.length, endsWith: spec.content.slice(-4000) });
}

const SHAPES = {
  sections: '{"sections":[{"heading":"…","body":"…"}],"done":false}',
  sectionsPartial: '{"continueLast":"…the rest of the last section\'s text, from exactly where it stops…","sections":[{"heading":"…","body":"…"}],"done":false}',
  sheetRows: '{"rows":[["…","…"]],"sheets":[{"name":"…","headers":["…"],"rows":[["…"]]}],"done":false}',
  rows: '{"rows":[["…","…"]],"done":false}',
  content: '{"content":"…the next part, in Markdown, from exactly where it stops…","done":false}',
};

function roundSystem(kind, partial) {
  const shape = kind === 'sections' && partial ? SHAPES.sectionsPartial : SHAPES[kind];
  return `You are finishing a file you were writing for the user. Your last answer ran out of room in the middle of it; what was written is kept.
Output ONLY one JSON object and nothing else (no prose, no [FILE] markers): ${shape}
- Continue from exactly where the file stops: never repeat anything already in it, keep the same style, structure and columns.
${kind === 'sections' && partial ? '- The last section stops in the middle of its text: "continueLast" is the rest of that text, starting exactly where it stops (mid-sentence if it stopped there); then any next sections.\n' : ''}${kind === 'sheetRows' ? '- "rows" are the next rows of the sheet it stopped in; "sheets" only for whole sheets that come after that one.\n' : ''}- Write as much as fits. Set "done" to true only when the file is complete, false when more is still to come.
- Valid JSON: escape quotes as \\" and write line breaks as \\n.`;
}

function merge(spec, kind, piece) {
  if (!piece || typeof piece !== 'object') return 0;
  let n = 0;
  if (kind === 'sections') {
    const last = spec.sections[spec.sections.length - 1];
    if (last && typeof piece.continueLast === 'string' && piece.continueLast) { last.body = `${String(last.body || '')}${piece.continueLast}`; n++; }
    if (Array.isArray(piece.sections)) { const add = piece.sections.filter(_hasContent); spec.sections.push(...add); n += add.length; }
    return n;
  }
  if (kind === 'sheetRows') {
    const sh = spec.sheets[spec.sheets.length - 1];
    if (sh && Array.isArray(piece.rows)) { sh.rows = sh.rows || []; const add = piece.rows.filter(Array.isArray); sh.rows.push(...add); n += add.length; }
    if (Array.isArray(piece.sheets)) { const add = piece.sheets.filter((x) => x && typeof x === 'object'); spec.sheets.push(...add); n += add.length; }
    return n;
  }
  if (kind === 'rows' && Array.isArray(piece.rows)) {
    const add = piece.rows.filter(Array.isArray);
    spec.rows.push(...add);
    return add.length;
  }
  if (kind === 'content' && typeof piece.content === 'string' && piece.content.trim()) {
    const a = spec.content;
    const b = piece.content;
    const sep = /\s$/.test(a) || /^\s/.test(b) ? '' : (/[.!?:;)\]"'”’`]$/.test(a) ? '\n\n' : '');
    spec.content = `${a}${sep}${b}`;
    return 1;
  }
  return 0;
}

function firstObject(text) {
  const s = String(text || '');
  const at = s.indexOf('{');
  if (at < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = at; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') { depth--; if (depth === 0) return s.slice(at, i + 1); }
  }
  return s.slice(at);
}

async function finish({ raw, repair, ask, request = '', material = '', maxRounds = MAX_ROUNDS, onRound = () => {} }) {
  let spec;
  try { spec = repair(raw); } catch { return null; }
  const kind = kindOf(spec);
  if (!kind) return null;
  if (kind === 'sections' && !Array.isArray(spec.sections)) spec.sections = [];
  let partial = tidyTail(spec, kind);
  let rounds = 0;
  let complete = false;
  while (rounds < maxRounds) {
    rounds++;
    onRound(rounds);
    const user = [
      `The user asked: "${String(request).slice(0, 2000)}"`,
      material ? `\nWhat the file is written from:\n${materialFor(material)}` : '',
      `\nThe file so far (its end):\n${soFar(spec, kind, partial)}`,
      '\nWrite what comes next.',
    ].filter(Boolean).join('\n');
    let out = '';
    try { out = String(await ask(roundSystem(kind, partial), user) || ''); } catch { break; }
    const obj = firstObject(out);
    if (!obj) break;
    const cut = isCut(obj);
    let piece = null;
    try { piece = repair(obj); } catch { piece = null; }
    if (!piece || typeof piece !== 'object') break;
    const added = merge(spec, kind, piece);
    if (!added) break;
    if (cut) { partial = tidyTail(spec, kind); continue; }
    partial = false;
    if (piece.done === true) { complete = true; break; }
  }
  return { spec, rounds, complete };
}

module.exports = { MAX_ROUNDS, MATERIAL_MAX, KEEP_PARTIAL_CHARS, isCut, kindOf, tidyTail, soFar, roundSystem, merge, firstObject, materialFor, finish };
