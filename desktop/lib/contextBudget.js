'use strict';

/**
 * contextBudget.js — how much screen text QuickMind reads, and sends with a
 * command. One set of numbers for every reader (macCapture, winCapture,
 * urlFetch, pdfExtract) and every sender (ipc/strip.js, ipc/pill.js,
 * ipc/conversations.js), which each carried their own.
 *
 * WHOLE TEXT FIRST (ADR 0032, addendum 2026-10-28). What the user points
 * QuickMind at is read whole and sent whole, up to SCREEN_TEXT_MAX characters
 * a command: about 50,000 tokens, which every model QuickMind routes to takes
 * with room to spare. A picture is the fallback for what has no text, never a
 * stand-in for text that is there. Before, a read was cut at 12,000–24,000
 * characters, Windows sent only the part of a longer page that was on screen,
 * and the command cut it again to 16,000 (10,000 or 6,000 for a long command).
 *
 * Text cut anyway says so, and how much was left out (cutWithNote).
 */

/** The most screen text one command sends, whatever the command's length. */
const SCREEN_TEXT_MAX = 200_000;

/** Sources read for one command (pinned tabs and apps) share the budget evenly,
 *  but none is cut below this: a short page beside a long one still goes whole. */
const PER_SOURCE_MIN = 20_000;

/** How much of ONE source to read when `count` are read for the same command. */
function perSourceLimit(count) {
  const n = Math.max(1, Math.floor(Number(count)) || 1);
  return Math.max(PER_SOURCE_MIN, Math.floor(SCREEN_TEXT_MAX / n));
}

/**
 * `text` cut to `limit` characters, followed by a note saying how much was left
 * out. The note keeps the words "context truncated": the server reads them as
 * "not the whole document" (server/assistantCapabilities.js) and never offers an
 * edit in place built from part of one. Anything else passes through.
 */
function cutWithNote(text, limit) {
  if (typeof text !== 'string' || !(limit > 0) || text.length <= limit) return text;
  const left = String(text.length - limit).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${text.slice(0, limit)}\n\n[… context truncated: ${left} more characters were not included]`;
}

/** The most screen text to send with a command. */
function screenContextBudget() {
  return SCREEN_TEXT_MAX;
}

/** Screen text for a command, cut to the budget with a note when it is longer.
 *  Anything that is not a string (no capture, a picture) passes through. */
function trimScreenContext(ctx) {
  return cutWithNote(ctx, SCREEN_TEXT_MAX);
}

module.exports = { SCREEN_TEXT_MAX, PER_SOURCE_MIN, perSourceLimit, cutWithNote, screenContextBudget, trimScreenContext };
