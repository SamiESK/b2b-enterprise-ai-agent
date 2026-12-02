'use strict';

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
