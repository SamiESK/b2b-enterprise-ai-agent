'use strict';


const MARKER_RE = /\\?\[\\?(\/?)DRAFT\\?\]/g;

function normalizeDraftMarkers(text) {
  if (!text) return text;
  const t = String(text);
  return t.indexOf('DRAFT') === -1 ? t : t.replace(MARKER_RE, (m, slash) => `[${slash}DRAFT]`);
}

function splitDrafts(text) {
  const t = normalizeDraftMarkers(String(text || ''));
  const parts = [];
  let i = 0;
  while (i < t.length) {
    const open = t.indexOf('[DRAFT]', i);
    if (open === -1) { parts.push({ kind: 'text', text: t.slice(i) }); break; }
    if (open > i) parts.push({ kind: 'text', text: t.slice(i, open) });
    const from = open + '[DRAFT]'.length;
    const close = t.indexOf('[/DRAFT]', from);
    if (close === -1) { parts.push({ kind: 'draft', text: t.slice(from).trim(), closed: false }); break; }
    parts.push({ kind: 'draft', text: t.slice(from, close).trim(), closed: true });
    i = close + '[/DRAFT]'.length;
  }
  return parts
    .map((p) => (p.kind === 'text' ? { kind: 'text', text: p.text.split('[/DRAFT]').join('') } : p))
    .filter((p) => (p.kind === 'draft' ? p.text.length > 0 : p.text.trim().length > 0));
}

function hasDraft(text) {
  return !!text && normalizeDraftMarkers(String(text)).indexOf('[DRAFT]') !== -1;
}

function draftsOf(text) {
  return splitDrafts(text).filter((p) => p.kind === 'draft').map((p) => p.text);
}

function stripDraftMarkers(text) {
  if (!text) return text;
  return normalizeDraftMarkers(String(text))
    .replace(/[ \t]*\[\/?DRAFT\][ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const SUBJECT_RE = /^[ \t]*(?:\*\*|__)?subject(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*(.*?)[ \t]*(?:\*\*|__)?[ \t]*$/i;

const REPLY_SUBJECT_RE = /^re[ \t]*(?:\[\d+\])?[ \t]*:/i;

function splitSubject(text) {
  const t = String(text || '');
  const nl = t.indexOf('\n');
  const m = (nl === -1 ? t : t.slice(0, nl)).match(SUBJECT_RE);
  if (!m || !m[1]) return { subject: '', body: t };
  const body = nl === -1 ? '' : t.slice(nl + 1).replace(/^(?:[ \t]*\r?\n)+/, '');
  return { subject: REPLY_SUBJECT_RE.test(m[1]) ? '' : m[1], body };
}

function emailWithoutBlock(text) {
  const t = String(text || '').trim();
  if (!t || hasDraft(t) || !/^[^\n]*\n[ \t]*\r?\n[\s\S]*\S/.test(t)) return null;
  return splitSubject(t).subject ? t : null;
}

function pasteTextOf(text) {
  const ds = draftsOf(text);
  if (ds.length === 1) return splitSubject(ds[0]).body;
  if (ds.length > 1) return null;
  return splitSubject(stripDraftMarkers(text || '')).body;
}

module.exports = { normalizeDraftMarkers, splitDrafts, hasDraft, draftsOf, stripDraftMarkers, splitSubject, emailWithoutBlock, pasteTextOf };
