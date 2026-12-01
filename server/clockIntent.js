'use strict';

/**
 * clockIntent.js — the user's own clock is not a web question.
 *
 * routes/ai.js sends a message that looks like it wants live data down the
 * web-search path, and "current", "today's" and "right now" count as weak
 * signs of that. But "today's date", "the current time" and "what time is it
 * right now" are answered from USER LOCAL TIME, which every prompt carries.
 * On the web path the web model searches whatever it is handed and cites what
 * it found: a note update asking for the time came back with a time-zone
 * site as its source (2026-10-22).
 *
 * So the clock phrases are taken out before the weak signals are read. What
 * is left still counts: "the latest news today" searches, "the time in Tokyo
 * right now" searches. Pure, for the tests.
 */

const CLOCK_WORD = String.raw`(?:date|time|day|month|year)`;

const CLOCK_RE = new RegExp([
  // "today's date", "today's day"
  String.raw`\btoday'?s\s+(?:date|day)\b`,
  // "the current time", "current date", "current year"
  String.raw`\bcurrent\s+${CLOCK_WORD}\b`,
  // "the time right now", "the date today", "what time is it right now"
  String.raw`\b(?:date|time|day)\s+(?:is\s+it\s+|it\s+is\s+)?(?:right\s+now|now|today|currently|at\s+the\s+moment)\b`,
].join('|'), 'gi');

/** The message with its clock phrases taken out. */
function withoutClockPhrases(command) {
  return String(command || '').replace(CLOCK_RE, ' ');
}

module.exports = { withoutClockPhrases };
