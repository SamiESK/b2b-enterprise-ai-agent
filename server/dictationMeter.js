'use strict';

/**
 * dictationMeter.js — server-authoritative billing floor for streamed dictation.
 *
 * Live dictation streams client→Deepgram directly, so the server never sees the
 * audio and the client self-reports the duration. A crafted client could report
 * ~0s to dodge the daily dictation cap while still costing us Deepgram minutes.
 *
 * The transcript is proof of a lower bound: N words cannot have been spoken in
 * less than N / maxWordsPerSecond seconds. We bill max(clientReported, floor),
 * capped per report. maxWordsPerSecond is the FAST end of human speech, so the
 * floor is a true lower bound and honest users are never over-billed. The word
 * count is always recomputed here from the transcript text — a client-sent count
 * is never trusted.
 */

/**
 * @param {string} rawText              the transcript actually produced
 * @param {number} clientDurationSeconds the client's self-reported seconds (untrusted)
 * @param {{maxWordsPerSecond:number, capSeconds:number}} opts
 * @returns {number} seconds to bill (>= 0)
 */
function billedDictationSeconds(rawText, clientDurationSeconds, { maxWordsPerSecond, capSeconds }) {
  const dur = Number(clientDurationSeconds);
  const clientSeconds = Number.isFinite(dur) && dur > 0 ? dur : 0;
  const words = String(rawText || '').trim().split(/\s+/).filter(Boolean).length;
  const floorSeconds = maxWordsPerSecond > 0 ? words / maxWordsPerSecond : 0;
  return Math.min(Math.max(clientSeconds, floorSeconds), capSeconds);
}

module.exports = { billedDictationSeconds };
