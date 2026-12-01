'use strict';

/**
 * dictationWait — how long the desktop waits for a dictation's cleanup
 * (2026-11-09).
 *
 * The cleanup model writes the dictation back about as long as it was said, so
 * a long take's cleanup takes longer: about 17 ms a word at 100 tokens a second
 * on Haiku 5.5 (~1.75 tokens a word), plus the first token. The desktop waited
 * 30 s whatever the length (ipc/pill.js TRANSCRIBE_TIMEOUT_MS) and then showed
 * "Transcription failed", losing every word. Now the wait grows with the words:
 * 30 s up to 600 words, then 25 ms a word, at most 3 minutes. It is sent with
 * the request (cleanupWaitMs), and the server answers with the uncleaned text
 * before it runs out (server/dictationRoom.js); a failure that still happens is
 * pasted as heard (floating-btn.js _cleanRawDictation), never dropped.
 */

const MIN_WAIT_MS = 30_000;
const MAX_WAIT_MS = 180_000;
const BASE_MS = 15_000;
const PER_WORD_MS = 25;

function wordsIn(text) {
  const s = String(text || '').trim();
  return s ? s.split(/\s+/).length : 0;
}

/** The wait for a cleanup of this text, in ms. */
function cleanupWaitMs(text) {
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, BASE_MS + wordsIn(text) * PER_WORD_MS));
}

module.exports = { MIN_WAIT_MS, MAX_WAIT_MS, BASE_MS, PER_WORD_MS, wordsIn, cleanupWaitMs };
