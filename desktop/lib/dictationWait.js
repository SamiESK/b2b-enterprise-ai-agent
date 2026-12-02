'use strict';


const MIN_WAIT_MS = 30_000;
const MAX_WAIT_MS = 180_000;
const BASE_MS = 15_000;
const PER_WORD_MS = 25;

function wordsIn(text) {
  const s = String(text || '').trim();
  return s ? s.split(/\s+/).length : 0;
}

function cleanupWaitMs(text) {
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, BASE_MS + wordsIn(text) * PER_WORD_MS));
}

module.exports = { MIN_WAIT_MS, MAX_WAIT_MS, BASE_MS, PER_WORD_MS, wordsIn, cleanupWaitMs };
