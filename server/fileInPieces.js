'use strict';

/**
 * fileInPieces — a file the model ran out of room for, finished in rounds
 * (2026-11-08).
 *
 * The AI writes a file's whole content inside one answer, and an answer was
 * at most 8,192 tokens (TOKENS.sonnetStream): about 30,000 characters. Since
 * 2026-11-09 it has its model's own room (answerRoom.js, 16K to 128K tokens),
 * so a file rarely needs a round; a round itself still writes 8,192. A long
 * report or a big spreadsheet stopped there, mid-section or mid-row; the JSON
 * repair closed what was open, and the file came out short with no word
 * about it ("make long generated files build in pieces, so they're never cut
 * short").
 *
 * Now a [FILE] block that ends before its JSON does is finished: what was
 * written is kept, less its last item (probably half-written), and the model
 * is asked, round by round, for what comes next (the next sections, rows, or
 * Markdown) as a small JSON object, until it says the file is done. Each round
 * gets the request, the material it was written from, and the end of the file
 * so far; nothing written is asked for twice. At most MAX_ROUNDS rounds.
 */

/** Rounds after the first answer: twelve answers of 8,192 tokens, about
 *  400,000 characters more. */
const MAX_ROUNDS = 12;
/** What a round is given of what the file is written from: all of it. It was
 *  60,000 characters until 2026-11-09, when a list of 183 facilities from an
 *  organization's system was the material ("remove those limits"). The one
 *  bound is what a model reads at all (promptTooLong MOST_A_MODEL_READS; a
 *  round too long for its own model goes on the long-context one), and a cut
 *  there says how much. */
const MATERIAL_MAX = require('./promptTooLong').MOST_A_MODEL_READS;
function materialFor(material) {
  const m = String(material);
  if (m.length <= MATERIAL_MAX) return m;
  return `${m.slice(0, MATERIAL_MAX)}\n… (cut: the first ${MATERIAL_MAX.toLocaleString('en-US')} of ${m.length.toLocaleString('en-US')} characters)`;
}

/** Does this [FILE] JSON stop before it ends (an open string, object or list)? */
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

/**
 * What the file is made of, and so what comes next: 'sections' (PDF, Word),
 * 'content' (Markdown, or a document written as one body), 'sheetRows' (the
 * last sheet of a workbook), 'rows' (CSV). null: nothing that continues.
 */
function kindOf(spec) {
  if (!spec || typeof spec !== 'object') return null;
  if (Array.isArray(spec.sections) && spec.sections.length) return 'sections';
  if (Array.isArray(spec.sheets) && spec.sheets.length) return 'sheetRows';
  if (Array.isArray(spec.rows)) return 'rows';
  if (typeof spec.content === 'string') return 'content';
  if (_type(spec) === 'pdf' || _type(spec) === 'docx') return 'sections';
  return null;
}

/** A half-written item this long is kept and continued; a shorter one is
 *  written again (a round rewriting a long one would stop in the same place). */
const KEEP_PARTIAL_CHARS = 1500;

const _hasContent = (x) => !!(x && typeof x === 'object' && (x.heading || x.body || x.table || x.content));

/**
 * The file's last item was being written when an answer stopped. Tidy that
 * tail: junk a cut left (a section with nothing in it) goes; a short
 * half-written item goes and is written again; a long one stays, and the next
 * round continues it (`partial`).
 * @returns {boolean} partial — the last item is continued, not rewritten
 */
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
    // Cut back to the paragraph break, which stays: the next part starts a paragraph.
    if (at > 0 && spec.content.length - at < KEEP_PARTIAL_CHARS) { spec.content = spec.content.slice(0, at + 2); return false; }
    return true;   // one long paragraph: go on from where it stops
  }
  return false;
}

/** The end of the file so far, for the next round: enough to go on from, not the whole. */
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

/** The instructions for one round. */
function roundSystem(kind, partial) {
  const shape = kind === 'sections' && partial ? SHAPES.sectionsPartial : SHAPES[kind];
  return `You are finishing a file you were writing for the user. Your last answer ran out of room in the middle of it; what was written is kept.
Output ONLY one JSON object and nothing else (no prose, no [FILE] markers): ${shape}
- Continue from exactly where the file stops: never repeat anything already in it, keep the same style, structure and columns.
${kind === 'sections' && partial ? '- The last section stops in the middle of its text: "continueLast" is the rest of that text, starting exactly where it stops (mid-sentence if it stopped there); then any next sections.\n' : ''}${kind === 'sheetRows' ? '- "rows" are the next rows of the sheet it stopped in; "sheets" only for whole sheets that come after that one.\n' : ''}- Write as much as fits. Set "done" to true only when the file is complete, false when more is still to come.
- Valid JSON: escape quotes as \\" and write line breaks as \\n.`;
}

/** Add one round's answer to the spec. Returns how much it added. */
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
    // Mid-word or mid-sentence, it goes straight on; after a finished
    // sentence that ended a round, the next part starts a paragraph.
    const a = spec.content;
    const b = piece.content;
    const sep = /\s$/.test(a) || /^\s/.test(b) ? '' : (/[.!?:;)\]"'”’`]$/.test(a) ? '\n\n' : '');
    spec.content = `${a}${sep}${b}`;
    return 1;
  }
  return 0;
}

/** The first JSON object in a model's answer: to its balanced end, or to the
 *  end of the answer when it stops before closing. */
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

/**
 * Finish a cut [FILE] block. `ask(system, user)` answers one round (the
 * route's model call); `repair(text)` parses model JSON (jsonRepair.js);
 * `onRound(n)` says a round is starting. `request` and `material` are what
 * the file was written for and from.
 * @returns {Promise<{ spec: object, rounds: number, complete: boolean } | null>} null: not a file that continues.
 */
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
    if (cut) { partial = tidyTail(spec, kind); continue; }   // this round ran out of room too
    partial = false;
    if (piece.done === true) { complete = true; break; }
  }
  return { spec, rounds, complete };
}

module.exports = { MAX_ROUNDS, MATERIAL_MAX, KEEP_PARTIAL_CHARS, isCut, kindOf, tidyTail, soFar, roundSystem, merge, firstObject, materialFor, finish };
