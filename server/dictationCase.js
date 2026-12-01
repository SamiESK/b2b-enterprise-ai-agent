'use strict';

/**
 * dictationCase.js — does a dictation START a sentence or CONTINUE one, and
 * what that means for its first letter.
 *
 * Decided from the text BEFORE the caret, and only from that. The two paths
 * that clean a dictation (the desktop's local fast path, ipc/pill.js, and the
 * server's, aiServices.js) each had their own copy of this rule, and they had
 * drifted: the fast path never added a capital at all, and both treated the
 * END of the whole field as "what comes before". In a Gmail reply the caret
 * sits above the signature and the quoted thread, so a field ending in "Sami"
 * or "wrote:" lowercased the first word of every reply (2026-10-24: "the first
 * letter is not capitalized"). This module is staged into the desktop
 * (scripts/stage-server.js) so both paths run the same rule.
 *
 *   'start'    nothing before the caret, a finished sentence, or a line break:
 *              the opener gets its capital (Deepgram's streaming Nova often
 *              leaves the first word lowercase).
 *   'continue' a letter, comma, semicolon or colon on the same line: the
 *              opener is lowercased, unless it is "I" or an acronym.
 *   'unknown'  anything else (a digit, a bracket, an emoji): left as said.
 */

// A sentence just ended: . ! ? … with any closing quotes or brackets after it.
const SENTENCE_END = /[.!?…]["'”’)\]]*$/u;
// The sentence goes on after a word or a pause mark.
const CONTINUES = /[\p{L},;:]$/u;

/** 'start' | 'continue' | 'unknown' for the text before the caret. Pure. */
function caretPosition(before) {
  const s = String(before == null ? '' : before);
  if (!s.trim()) return 'start';
  // Trailing spaces are nothing, but a line break is a new line or paragraph:
  // "Hi Priya,⏎⏎" starts the next sentence. Trimming it away (as both copies
  // did) made every email body after its greeting a continuation.
  const line = s.replace(/[ \t\u00a0]+$/u, '');
  if (/[\r\n]$/.test(line)) return 'start';
  if (SENTENCE_END.test(line)) return 'start';
  if (CONTINUES.test(line)) return 'continue';
  return 'unknown';
}

// Leading quotes, brackets and spaces are skipped to reach the first word.
const LEAD = '[\\s"\'“”‘’(\\[{<]*';

/** Add the first-word capital. Only ever turns a lowercase letter uppercase. */
function capitalizeFirst(text) {
  return String(text).replace(new RegExp(`^(${LEAD})(\\p{Ll})`, 'u'), (_m, pre, ch) => pre + ch.toUpperCase());
}

/**
 * Lowercase the first letter to flow on from the sentence before. "I" (and
 * I'm, I'll, I've, I'd) and acronyms ("NASA", "API") keep their capitals.
 */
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

/** The dictation's first letter, as the text before the caret calls for. Pure. */
function applyCaretCase(text, before) {
  const t = String(text || '');
  if (!t) return t;
  const pos = caretPosition(before);
  if (pos === 'start') return capitalizeFirst(t);
  if (pos === 'continue') return lowercaseFirst(t);
  return t;
}

module.exports = { caretPosition, capitalizeFirst, lowercaseFirst, applyCaretCase };
