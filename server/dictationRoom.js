'use strict';

/**
 * dictationRoom — how much room a dictation's cleanup gets, and how long it
 * may take (2026-11-09).
 *
 * The cleanup model writes the dictation back about as long as it was said,
 * and its answer was capped at 2,048 tokens: about 1,100 to 1,200 words on
 * Haiku 5.5's tokenizer (config.js TOKENS.dictationCleanup). A longer take ran
 * out of room, and the safety check, which counts a word as kept if it appears
 * anywhere in the answer, let the cut text through: the paste was missing its
 * end, with no word about it. Measured on the real check: an answer cut after
 * 40% of a 1,500-word dictation passed as "80% kept".
 *
 * Now the room grows with the words said (never under the 2,048 floor, at most
 * TOKENS.dictationCleanupMax, 8,192), and a cleanup that still runs out of room
 * pastes the uncleaned transcript instead (aiServices.cleanDictation).
 *
 * A long cleanup also takes longer, and the client is waiting on one JSON
 * answer. Installed desktop apps give up on a connection that says nothing for
 * 10 s and on the whole request at 30 s. The route keeps the connection alive
 * while the model writes (slowJson.js) and answers with the uncleaned text
 * before the client's wait runs out: the wait the client names
 * (`cleanupWaitMs`, desktop builds from this change on), else 30 s.
 */

const { TOKENS } = require('./config');

/** Tokens a dictated word takes on Haiku 5.5's tokenizer, with room to spare:
 *  512 tokens cut a ~380-word dictation on Haiku 4.5 (~1.35 a word), and 5.5's
 *  tokenizer counts ~30% more (~1.75). */
const TOKENS_PER_WORD = 2.5;
/** For the tone prefix and a list's line breaks. */
const HEADROOM = 512;

/** What an installed app waits for its cleanup when it names no wait. */
const DEFAULT_WAIT_MS = 30_000;
/** The network both ways and the answer's own trip, inside the client's wait. */
const MARGIN_MS = 5_000;
/** The longest wait a client may ask for. */
const MAX_WAIT_MS = 180_000;
/** Never less than this, however late the cleanup starts. */
const MIN_DEADLINE_MS = 3_000;

function wordsIn(text) {
  const s = String(text || '').trim();
  return s ? s.split(/\s+/).length : 0;
}

/** The cleanup's answer limit for this text, in tokens. */
function cleanupMaxTokens(text) {
  const floor = TOKENS.dictationCleanup;
  const cap = Math.max(floor, TOKENS.dictationCleanupMax);
  return Math.min(cap, Math.max(floor, Math.ceil(wordsIn(text) * TOKENS_PER_WORD) + HEADROOM));
}

/**
 * How long the cleanup may run from `now`: the client's wait (or 30 s), less
 * the time the request has already taken (`startedAt`) and a margin.
 */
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
