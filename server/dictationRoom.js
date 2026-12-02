'use strict';


const { TOKENS } = require('./config');

const TOKENS_PER_WORD = 2.5;
const HEADROOM = 512;

const DEFAULT_WAIT_MS = 30_000;
const MARGIN_MS = 5_000;
const MAX_WAIT_MS = 180_000;
const MIN_DEADLINE_MS = 3_000;

function wordsIn(text) {
  const s = String(text || '').trim();
  return s ? s.split(/\s+/).length : 0;
}

function cleanupMaxTokens(text) {
  const floor = TOKENS.dictationCleanup;
  const cap = Math.max(floor, TOKENS.dictationCleanupMax);
  return Math.min(cap, Math.max(floor, Math.ceil(wordsIn(text) * TOKENS_PER_WORD) + HEADROOM));
}

function cleanupDeadlineMs({ waitMs, startedAt, now = Date.now() } = {}) {
  const asked = Number(waitMs);
  const wait = Number.isFinite(asked) && asked >= 5_000 ? Math.min(asked, MAX_WAIT_MS) : DEFAULT_WAIT_MS;
  const spent = Number.isFinite(startedAt) ? Math.max(0, now - startedAt) : 0;
  return Math.max(MIN_DEADLINE_MS, wait - MARGIN_MS - spent);
}

module.exports = {
  TOKENS_PER_WORD, HEADROOM, DEFAULT_WAIT_MS, MARGIN_MS, MAX_WAIT_MS, MIN_DEADLINE_MS,
  wordsIn, cleanupMaxTokens, cleanupDeadlineMs,
};
