'use strict';
// ── A REWRITE IS PASTED AS WRITTEN ────────────────────────────────────────────
//
// QuickDot's answer, and a Notes transform's, replaces the person's text as it
// is (/api/ai/quickdot). A model with HTML or JSON habits writes an apostrophe
// as &#39; or \', and that is what lands in the document: "it&#39;s been a
// while". 2026-11-05: "character like ";" or "'" get pasted weirdly its all
// broken".
//
// So an escape the MODEL added is undone, and nothing else. Added means the
// same escape is nowhere in what the model was sent: if it is there (an HTML
// snippet, a line of code), the person's text has it and keeps it. An answer
// that is itself markup or code is left exactly as written, since there the
// escapes are the point: a tag or a code fence, valid JSON, or other backslash
// sequences (\n, \\) beside the quotes.

const { REFERENCE_RE, referenceChar } = require('./htmlEntities');

const MARKUP_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|```/;
const QUOTE_ESCAPE_RE = /\\(['"])/g;

function _isJson(text) {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

/**
 * The answer with the escapes the model added undone.
 * @param {string} answer  the whole answer
 * @param {string} sent    everything the model was sent for it (the request)
 * @returns {{ text: string, undone: number }}  `undone` counts what changed
 */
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
  // A backslash before a quote, in prose: only when nothing else in the
  // answer, or in the person's text, uses backslashes.
  if (!given.includes('\\') && !/\\[^'"]/.test(out)) {
    out = out.replace(QUOTE_ESCAPE_RE, (_, q) => { undone++; return q; });
  }
  return { text: out, undone };
}

module.exports = { undoAddedEscapes };
