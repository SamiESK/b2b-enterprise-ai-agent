'use strict';

const LOOKUP = /\blook(?:ed)?[- ]?ups?\b|\blooked\s+(?:it\s+|this\s+|that\s+|them\s+)?up\b|\bdata[- ]?sources?\b|\bqueried\b|\bretrieved\b|\bfetched\b/i;
const SOURCE_SAID = /\b(?:source|database|records?|query|search|check)\b[^.!?]{0,40}?\b(?:held|holds|showed|shows|returned|returns|listed|lists|found|reported|reports|put|puts|contained|contains|had|has)\b/i;
const FIGURE = /\d|\b(?:no|none|zero|nothing|empty)\b/i;

const STAMP = /^\([^)]{1,40}\)\s+/;

const DATA_LOOKUP_ANSWER = '[The answer was read from the company\'s data sources just now. Its figures and records are live data and are left out here: do not record them, or that the sources held nothing.]';

const NO_EARLIER_LOOKUPS = 'Figures and records from the company\'s data sources are never kept here: for a question about them, look them up again, and never answer from an earlier lookup or an earlier chat.';

function isLookupFigure(sentence) {
  const s = String(sentence || '');
  return (LOOKUP.test(s) || SOURCE_SAID.test(s)) && FIGURE.test(s);
}

function withoutLookupFigures(text) {
  if (typeof text !== 'string' || !text) return text;
  const stamp = (text.match(STAMP) || [''])[0];
  const body = text.slice(stamp.length);
  const sentences = body.split(/(?<=[.!?]["”']?)\s+(?=["“'(]?[A-Z])/);
  const kept = sentences.filter((s) => !isLookupFigure(s));
  if (kept.length === sentences.length) return text;
  const rest = kept.join(' ').trim();
  return rest ? stamp + rest : '';
}

function memoriesWithoutLookupFigures(list) {
  return (list || []).map((m) => (typeof m === 'string' ? withoutLookupFigures(m) : m)).filter((m) => m !== '');
}

module.exports = { DATA_LOOKUP_ANSWER, NO_EARLIER_LOOKUPS, isLookupFigure, withoutLookupFigures, memoriesWithoutLookupFigures };
