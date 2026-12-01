'use strict';

/**
 * questionIntent — does this message ASK something, or tell QuickMind to do it?
 *
 * The route answered that with one regex: the message starts with what, why,
 * how, who, when, where, which, does, do, did, is, are, was, were, can, could,
 * would, should, explain, summar…, tell me, describe or "list ". With no word
 * boundary after them, every word that merely BEGINS with one counted:
 * "Don't forget…", "Download…", "Document…", "Double-check…" (do), "Cancel…"
 * (can), "Issue…" (is), "Whole…" (who), "Wash…" (was). A question gets no
 * forced note, no document edit and no forced file, so "Don't forget to add the
 * super upcharges as well" (2026-10-29) was answered "I've updated your note"
 * with nothing saved and no card: the model left out the block, and the net
 * that recovers it (noteIntent.needsForcedNote) was told this was a question.
 *
 * Whole words now. A negative contraction still asks ("Doesn't…", "Isn't…",
 * "Can't…", "Didn't…"); "don't" and "do not" instruct.
 */
const QUESTION_START = new RegExp('^\\s*(?:' + [
  '(?:what|why|how|who|when|where|which)\\b',
  "(?:does|did|is|are|was|were|could|would|should)(?:n['’]t)?\\b",
  "can(?:not|['’]t)?\\b",
  'do\\b(?!\\s+not\\b)',
  'explain', 'summar', 'tell me\\b', 'describe', 'list\\s',
].join('|') + ')', 'i');

function isQuestion(command) {
  return QUESTION_START.test(String(command || '').trim());
}

module.exports = { isQuestion };
