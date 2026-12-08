'use strict';

const MAX_EDITS = 40;
const MAX_NOTE = 300;

const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE_RE = /^[ \t]*(```|~~~)/;

function _lines(text) {
  return String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
}

function plainHeading(s) {
  return String(s == null ? '' : s)
    .replace(/^#{1,6}[ \t]+/, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _key(s) {
  return plainHeading(s).toLowerCase();
}

function headings(text) {
  const lines = _lines(text);
  const out = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (FENCE_RE.test(line)) { fence = !fence; return; }
    if (fence) return;
    const m = line.match(HEADING_RE);
    if (m) out.push({ line: i, level: m[1].length, text: plainHeading(m[2]) });
  });
  return out;
}

function sections(text) {
  const lines = _lines(text);
  const hs = headings(text);
  return hs.map((h, i) => {
    let end = lines.length;
    for (let j = i + 1; j < hs.length; j++) {
      if (hs[j].level <= h.level) { end = hs[j].line; break; }
    }
    return { heading: h.text, level: h.level, start: h.line, end };
  });
}

function _find(text, heading) {
  const want = _key(heading);
  if (!want) return { why: 'an edit names no section' };
  const hits = sections(text).filter((s) => _key(s.heading) === want);
  if (!hits.length) return { why: `there is no section called "${plainHeading(heading).slice(0, 80)}"` };
  if (hits.length > 1) return { why: `more than one section is called "${plainHeading(heading).slice(0, 80)}"` };
  return { section: hits[0] };
}

function _block(text) {
  const t = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  return t ? t.split('\n') : [];
}

function _splice(text, start, end, insert) {
  const lines = _lines(text);
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  while (before.length && !before[before.length - 1].trim()) before.pop();
  while (after.length && !after[0].trim()) after.shift();
  const parts = [before, insert, after].filter((p) => p.length);
  return parts.map((p) => p.join('\n')).join('\n\n');
}

function _applyEdit(text, edit) {
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return { why: 'an edit is not in the expected form' };
  if (typeof edit.text !== 'string') return { why: 'an edit has no text' };
  const insert = _block(edit.text);
  if (edit.end === true) {
    if (!insert.length) return { why: 'an edit adds an empty section' };
    return { text: _splice(text, _lines(text).length, _lines(text).length, insert) };
  }
  if (typeof edit.after === 'string') {
    if (!insert.length) return { why: 'an edit adds an empty section' };
    const f = _find(text, edit.after);
    if (f.why) return f;
    return { text: _splice(text, f.section.end, f.section.end, insert) };
  }
  if (typeof edit.heading === 'string') {
    const f = _find(text, edit.heading);
    if (f.why) return f;
    return { text: _splice(text, f.section.start, f.section.end, insert) };
  }
  return { why: 'an edit names no section' };
}

function cleanNote(note) {
  return typeof note === 'string' ? note.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE) : '';
}

function applyChange(current, change, { maxChars } = {}) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) return { ok: false, why: 'the change is not in the expected form' };
  const before = String(current == null ? '' : current);
  let next;
  if (typeof change.document === 'string') {
    next = _block(change.document).join('\n');
  } else if (Array.isArray(change.edits)) {
    if (!change.edits.length) return { ok: false, why: 'the change has no edits' };
    if (change.edits.length > MAX_EDITS) return { ok: false, why: `the change has more than ${MAX_EDITS} edits` };
    if (!before.trim()) return { ok: false, why: 'the document is empty, so there is no section to change' };
    next = before;
    for (const e of change.edits) {
      const r = _applyEdit(next, e);
      if (r.why) return { ok: false, why: r.why };
      next = r.text;
    }
  } else {
    return { ok: false, why: 'the change has neither edits nor a document' };
  }
  if (!next.trim()) return { ok: false, why: 'the change would leave the document empty' };
  if (maxChars && next.length > maxChars) {
    return { ok: false, why: `the changed document would have ${next.length} characters, over the limit of ${maxChars}` };
  }
  return { ok: true, content: next, note: cleanNote(change.note), same: next === before };
}

function _fileBase(title) {
  const t = String(title || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return t || 'Document';
}

function toSpec(content, type = 'docx') {
  const lines = _lines(content);
  const hs = headings(content);
  let title = '';
  let from = 0;
  const firstText = lines.findIndex((l) => l.trim());
  if (hs.length && hs[0].level === 1 && hs[0].line === firstText && hs.filter((h) => h.level === 1).length === 1) {
    title = hs[0].text;
    from = hs[0].line + 1;
  }
  const rest = hs.filter((h) => h.line >= from);
  const top = rest.length ? Math.min(...rest.map((h) => h.level)) : 0;
  const cuts = rest.filter((h) => h.level === top);
  const out = [];
  const bodyOf = (a, b) => lines.slice(a, b).join('\n').replace(/^\n+|\s+$/g, '');
  const firstCut = cuts.length ? cuts[0].line : lines.length;
  const intro = bodyOf(from, firstCut);
  if (intro) out.push({ heading: '', body: intro });
  cuts.forEach((h, i) => {
    const end = i + 1 < cuts.length ? cuts[i + 1].line : lines.length;
    out.push({ heading: h.text, body: bodyOf(h.line + 1, end) });
  });
  const kind = type === 'pdf' ? 'pdf' : 'docx';
  const spec = { type: kind, filename: `${_fileBase(title || (cuts[0] && cuts[0].text))}.${kind}`, sections: out };
  if (title) spec.title = title;
  return spec;
}

function _slidesMarkdown(spec) {
  const parts = [];
  if (spec.title) parts.push(`# ${plainHeading(spec.title)}`);
  if (spec.subtitle) parts.push(String(spec.subtitle).trim());
  for (const s of spec.slides) {
    if (!s || typeof s !== 'object') continue;
    if (s.title) parts.push(`## ${plainHeading(s.title)}`);
    const bullets = Array.isArray(s.bullets) ? s.bullets : (typeof s.bullets === 'string' ? s.bullets.split('\n') : []);
    const list = bullets.map((b) => String(b == null ? '' : b).trim()).filter(Boolean).map((b) => `- ${b.replace(/^[-*+]\s+/, '')}`);
    if (list.length) parts.push(list.join('\n'));
    if (typeof s.body === 'string' && s.body.trim()) parts.push(s.body.trim());
    if (s.table && typeof s.table === 'object') {
      const { generateMarkdown } = require('../fileGenerator');
      const t = generateMarkdown({ sections: [{ table: s.table }] }).toString('utf8').trim();
      if (t) parts.push(t);
    }
  }
  return parts.join('\n\n');
}

function fromSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return '';
  if (Array.isArray(spec.slides)) return _slidesMarkdown(spec).trim();
  const { generateMarkdown } = require('../fileGenerator');
  return generateMarkdown(spec).toString('utf8').trim();
}

module.exports = { MAX_EDITS, MAX_NOTE, plainHeading, headings, sections, applyChange, cleanNote, toSpec, fromSpec };
