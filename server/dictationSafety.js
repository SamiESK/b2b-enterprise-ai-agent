'use strict';

// dictationSafety.js — should the cleanup model's output replace the transcript?
//
// cleanDictation asks a model to tidy the transcript and then checks the answer
// before shipping it, so a model that summarised, answered, or invented text
// never reaches the user's field. Two numbers decide it:
//
//   retention — how many of the speaker's meaningful words survived
//   injection — how many words the output has that the speaker never said
//
// Retention alone treated EVERY self-correction as a model gone wrong. A
// correction's whole point is that words go away:
//
//   "i had like two or three 3 eggs today or actually no i have 1 egg today"
//   → "I had 1 egg today."
//
// keeps about 38% of the meaningful words, under the 60% floor, so the correct
// answer was thrown out and the user got the raw transcript with BOTH egg
// counts in it. The model had done exactly what it was told.
//
// With a correction cue in the transcript, the question changes from "did most
// of it survive?" to "did what the speaker ENDED UP saying survive?". The words
// after the last cue are the correction; they must be kept. The words before it
// may have been retracted, so they only have to clear a low floor that still
// catches a model that replied with three words of its own. Injection is never
// relaxed: a correction removes words, it never adds them.

const { CUE_PHRASES, normalise } = require('./dictationCues');

// Words that carry no content of their own; ignored when counting retention.
const FILLERS = new Set(['um', 'uh', 'erm', 'er', 'hmm', 'hm', 'like', 'you', 'know', 'i', 'mean', 'actually', 'basically', 'literally', 'right', 'okay', 'ok', 'so', 'well', 'just', 'anyway']);

// Cue words themselves, so "…or actually no, I have 1 egg" measures the tail
// from "I have", not from the "no" that is part of the cue.
const CUE_WORDS = new Set(['no', 'nope', 'wait', 'sorry', 'actually', 'rather', 'or', 'i', 'mean', 'meant', 'said', 'scratch', 'that', 'delete', 'strike', 'make', 'change', 'instead', 'correction', 'my', 'bad', 'never', 'mind', 'nevermind', 'forget', 'it', 'what', 'hold', 'on', 'let', 'me', 'rephrase', 'not', 'you', 'know']);

const _cueGlobal = new RegExp(`\\b(?:${CUE_PHRASES.map(p => p.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'gi');
// A standalone "no" between punctuation: "send it to Bob, no, to Alice".
const _standaloneNoGlobal = /(?:^|[,.;:!?—–-])\s*no\s*(?=[,.;:!?—–-]|$)/gi;

// Apostrophes go too: the transcript says "lets" and "ill" and the cleanup
// writes "Let's" and "I'll". Counted as different words, the contraction was
// an invented word, and in a six-word sentence one of those is 17% injection,
// over the limit — a correct answer to a short dictation, thrown out.
const norm = w => w.replace(/^[^\w'’]+|[^\w'’]+$/g, '').replace(/['’]/g, '');
const words = s => String(s || '').toLowerCase().split(/\s+/).map(norm).filter(Boolean);

// Spoken numbers come back as digits ("four thirty" → "4:30"). When the
// speaker said a number word, a digit token in the output is that number, not
// an invention.
const NUMBER_WORDS = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|half|quarter|percent)\b/i;
const isNumeric = w => /^\d[\d:.,%]*(?:am|pm|st|nd|rd|th|s)?$/.test(w);

/**
 * The words the speaker ended up with: everything after the LAST correction
 * cue, with the cue's own words trimmed off the front. Empty when there is no
 * cue phrase (a repeated slot with no cue, or no correction at all).
 */
function correctionTail(text) {
  const src = String(text || '');
  const split = s => normalise(s).split(' ').filter(Boolean);
  let tailWords = null;
  let end = -1;
  const n = normalise(src);
  for (const m of n.matchAll(_cueGlobal)) end = Math.max(end, m.index + m[0].length);
  if (end >= 0) tailWords = split(n.slice(end));
  // A standalone "no" is found on the original (its punctuation is the signal);
  // whichever cue comes last leaves the shorter tail.
  for (const m of src.matchAll(_standaloneNoGlobal)) {
    const after = split(src.slice(m.index + m[0].length));
    if (!tailWords || after.length < tailWords.length) tailWords = after;
  }
  tailWords = tailWords || [];
  let i = 0;
  while (i < tailWords.length && CUE_WORDS.has(tailWords[i])) i++;
  return tailWords.slice(i);
}

/**
 * @param {string} input   the transcript the model was given (filler-stripped)
 * @param {string} output  the model's cleaned text, tone prefix already removed
 * @param {object} opts
 * @param {number} opts.retentionMin   the normal floor (AI.dictationRetentionMin)
 * @param {number} opts.injectionMax   AI.dictationInjectionMax
 * @param {boolean} [opts.correction]  the transcript carries a self-correction cue
 * @param {number} [opts.correctionFloor=0.25] overall floor when correcting
 * @param {number} [opts.tailMin=0.5]  share of the correction that must survive
 * @returns {{ok: boolean, retention: number, injection: number, tail: number|null, reason: string|null}}
 */
function checkCleanup(input, output, opts = {}) {
  const { retentionMin, injectionMax, correction = false, correctionFloor = 0.25, tailMin = 0.5 } = opts;
  const inWords = words(input);
  const outWords = words(output);
  const outSet = new Set(outWords);
  const inSet = new Set(inWords);

  const meaningfulIn = inWords.filter(w => !FILLERS.has(w));
  const retention = meaningfulIn.filter(w => outSet.has(w)).length / Math.max(meaningfulIn.length, 1);
  const saidNumbers = NUMBER_WORDS.test(String(input || ''));
  const injection = outWords.filter(w => w.length > 3 && !inSet.has(w) && !(saidNumbers && isNumeric(w))).length / Math.max(outWords.length, 1);

  if (!outWords.length) return { ok: false, retention, injection, tail: null, reason: 'empty' };
  if (injection > injectionMax) return { ok: false, retention, injection, tail: null, reason: 'injection' };
  if (!correction) {
    return retention >= retentionMin
      ? { ok: true, retention, injection, tail: null, reason: null }
      : { ok: false, retention, injection, tail: null, reason: 'retention' };
  }

  // A correction: the retracted words may go, the corrected ones may not. The
  // tail is checked even when retention is high — an answer that kept the
  // WRONG version and dropped the correction keeps most of the words too.
  if (retention < Math.min(correctionFloor, retentionMin)) {
    return { ok: false, retention, injection, tail: null, reason: 'retention' };
  }
  const tailMeaningful = correctionTail(input).filter(w => !FILLERS.has(w));
  if (!tailMeaningful.length) {
    // A repeated slot with no cue phrase ("at 10, at 11"): only one word goes,
    // so the ordinary floor still fits.
    return retention >= retentionMin
      ? { ok: true, retention, injection, tail: null, reason: null }
      : { ok: false, retention, injection, tail: null, reason: 'retention' };
  }
  // Same normalisation on both sides ("4:30" is "4 30" in the tail).
  const outNorm = new Set(normalise(output).split(' ').filter(Boolean));
  const tail = tailMeaningful.filter(w => outNorm.has(w)).length / tailMeaningful.length;
  if (tail < tailMin) return { ok: false, retention, injection, tail, reason: 'correction_lost' };
  return { ok: true, retention, injection, tail, reason: null };
}

module.exports = { checkCleanup, correctionTail, FILLERS };
