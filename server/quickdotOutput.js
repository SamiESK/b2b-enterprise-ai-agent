'use strict';

const { REFERENCE_RE, referenceChar } = require('./htmlEntities');

const MARKUP_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|```/;
const QUOTE_ESCAPE_RE = /\\(['"])/g;

function _isJson(text) {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

function undoAddedEscapes(answer, sent) {
  const text = String(answer == null ? '' : answer);
  const given = String(sent == null ? '' : sent);
  if (!text || MARKUP_RE.test(text) || _isJson(text)) return { text, undone: 0 };
  let undone = 0;
  let out = text.replace(REFERENCE_RE, (ref, body) => {
    if (given.includes(ref)) return ref;
    const ch = referenceChar(body);
    if (ch == null) return ref;
    undone++;
    return ch;
  });
  if (!given.includes('\\') && !/\\[^'"]/.test(out)) {
    out = out.replace(QUOTE_ESCAPE_RE, (_, q) => { undone++; return q; });
  }
  return { text: out, undone };
}

module.exports = { undoAddedEscapes };
