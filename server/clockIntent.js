'use strict';


const CLOCK_WORD = String.raw`(?:date|time|day|month|year)`;

const CLOCK_RE = new RegExp([
  String.raw`\btoday'?s\s+(?:date|day)\b`,
  String.raw`\bcurrent\s+${CLOCK_WORD}\b`,
  String.raw`\b(?:date|time|day)\s+(?:is\s+it\s+|it\s+is\s+)?(?:right\s+now|now|today|currently|at\s+the\s+moment)\b`,
].join('|'), 'gi');

function withoutClockPhrases(command) {
  return String(command || '').replace(CLOCK_RE, ' ');
}

module.exports = { withoutClockPhrases };
