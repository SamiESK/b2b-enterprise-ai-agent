'use strict';


const SENTENCE_END = /[.!?…]["'”’)\]]*$/u;
const CONTINUES = /[\p{L},;:]$/u;

function caretPosition(before) {
  const s = String(before == null ? '' : before);
  if (!s.trim()) return 'start';
  const line = s.replace(/[ \t\u00a0]+$/u, '');
  if (/[\r\n]$/.test(line)) return 'start';
  if (SENTENCE_END.test(line)) return 'start';
  if (CONTINUES.test(line)) return 'continue';
  return 'unknown';
}

const LEAD = '[\\s"\'“”‘’(\\[{<]*';

function capitalizeFirst(text) {
  return String(text).replace(new RegExp(`^(${LEAD})(\\p{Ll})`, 'u'), (_m, pre, ch) => pre + ch.toUpperCase());
}

function lowercaseFirst(text) {
  const t = String(text);
  const m = t.match(new RegExp(`^(${LEAD})(\\S+)`, 'u'));
  if (!m) return t;
  const word = m[2].replace(/[.,!?;:"'”’)\]]+$/u, '');
  if (/^I(?:['’](?:m|ll|ve|d|s))?$/u.test(word)) return t;
  if (/^\p{Lu}{2,}/u.test(word)) return t;
  const i = m[1].length;
  return t.slice(0, i) + t.charAt(i).toLowerCase() + t.slice(i + 1);
}

function applyCaretCase(text, before) {
  const t = String(text || '');
  if (!t) return t;
  const pos = caretPosition(before);
  if (pos === 'start') return capitalizeFirst(t);
  if (pos === 'continue') return lowercaseFirst(t);
  return t;
}

module.exports = { caretPosition, capitalizeFirst, lowercaseFirst, applyCaretCase };
