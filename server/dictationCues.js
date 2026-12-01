'use strict';

// dictationCues.js — does this transcript contain a spoken self-correction?
//
// The dictation cleanup skips the language model for short, confident
// dictations (aiServices.cleanDictation, the "fast path") UNLESS the text
// carries a cue that only the model can resolve safely. That gate used to be
// one regex looking for literal phrases like "actually no" — so
//
//     "I had a turkey sandwich for dinner. Actually, no. A peanut butter
//      sandwich for dinner."
//
// slipped through on the comma Deepgram put after "Actually", shipped with
// both sandwiches, while "…Tuesday, actually no, scratch that, Wednesday"
// was caught on "scratch that". Same intent, different luck.
//
// This module decides from the RAW transcript (before filler removal, which
// can eat the very words that are the cue), punctuation-insensitive, and it
// also treats a repeated slot value with no cue at all — "at 10, at 11",
// "on Tuesday, Wednesday" — as a correction. A false positive costs one
// short model call; a false negative ships the wrong words. Err toward the
// model.

// Cue phrases. Matched on a normalised copy: lower-case, punctuation → space.
const CUE_PHRASES = [
  'no wait', 'wait no', 'wait', 'hold on',
  'i mean', 'i meant', 'i said',
  'scratch that', 'scratch all that', 'delete that', 'strike that', 'make that', 'change that',
  'or rather', 'rather', 'or actually', 'actually no', 'no actually', 'actually',
  'sorry', 'my bad', 'correction', 'let me rephrase', 'let me try that again',
  'never mind', 'nevermind', 'forget that', 'forget it', 'forget what i said',
  'not that', 'no no', 'nope', 'instead',
  // An abandoned start: "i was thinking we could, you know what, just merge it".
  'you know what',
];
const _cueRe = new RegExp(`\\b(?:${CUE_PHRASES.map(p => p.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');

// A standalone "no" set off by punctuation is a correction cue ("to Bob, no,
// to Alice") — "no" inside a phrase ("no matter what") is not. Checked on the
// ORIGINAL text, because the punctuation is the signal.
const _standaloneNoRe = /(?:^|[,.;:!?—–-])\s*no\s*(?:[,.;:!?—–-]|$)/i;

// Two values in the same slot close together, no cue: keep-the-last territory.
const DAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thurs|fri|sat|sun)';
const TIME = "(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.|o'clock)?|noon|midnight)";
// The gap between the two values must not be a list or a range: "Tuesday and
// Wednesday", "10 to 11", "Monday through Friday" keep both values.
const GAP = (max) => `(?:(?!\\b(?:and|or|to|through|thru|till|until|between|nor|then)\\b)[^.!?]){0,${max}}?`;
const _twoDaysRe = new RegExp(`\\b${DAY}\\b${GAP(40)}\\b${DAY}\\b`, 'i');
const _twoTimesRe = new RegExp(`\\b(?:at|around|by)\\s+${TIME}\\b${GAP(30)}\\b(?:at|around|by)?\\s*${TIME}\\b`, 'i');

function normalise(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9'\s]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} rawText the transcript as Deepgram returned it
 * @returns {boolean} true → route to the model; the fast path must not ship it
 */
function hasSelfCorrectionCue(rawText) {
  if (!rawText) return false;
  const norm = normalise(rawText);
  if (_cueRe.test(norm)) return true;
  if (_standaloneNoRe.test(rawText)) return true;
  if (_twoDaysRe.test(norm)) return true;
  if (_twoTimesRe.test(norm)) return true;
  return false;
}

// ── Spoken lists ──────────────────────────────────────────────────────────────
//
// The other thing only the model does: turn a spoken enumeration into a list.
// Both fast paths (the desktop's local one in ipc/pill.js, and the server's)
// skip the model unless the transcript says it is a list, and they listened for
// WORDS ("first", "number", "a few things") while Deepgram writes a spoken
// "one" and "two" as digits. So
//
//     "…but I don't see anything updated. 1 is not showing me the card that it
//      got updated. And 2, when I go to the notes, there's nothing updated."
//
// (2026-10-29) carried no cue, stayed on the fast path, and was pasted as one
// paragraph. A count says nothing ("1 ticket and 2 passes"); a list is markers
// that open clauses and count up from one: "1 … and 2, …", "one, … two, …",
// "number 1 … number 2", "1st … 2nd". And the phrases that announce one.
const LIST_PHRASES = /\b(?:firstly|secondly|thirdly|lastly|bullet(?: points?)?|the following|a list of|(?:a )?(?:couple|few|number) of (?:things|items|points|issues|steps|reasons|questions)|things (?:i|we|you|they) (?:still )?(?:need|have|want|should)|here(?:'?s| is| are) (?:what|the)|(?:step|point|item|number) (?:one|1))\b/i;
const NUM_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const _listMarkerRe = new RegExp(
  `(?:^|[.!?;:,\\n]\\s*|\\b(?:and|then|also|plus|or|number|step|point|item)\\s+)(\\d{1,2}(?:st|nd|rd|th)?|${NUM_WORDS.join('|')})(?=[\\s,.:;)]|$)(?!\\s+of\\b)`,
  'gi'
);

/** Markers that open clauses and count up from one: 1, then 2. */
function _countsOff(text) {
  let next = 1;
  for (const m of String(text).matchAll(_listMarkerRe)) {
    const tok = m[1].toLowerCase();
    const n = /^\d/.test(tok) ? parseInt(tok, 10) : NUM_WORDS.indexOf(tok) + 1;
    if (n === next && ++next > 2) return true;
  }
  return false;
}

/**
 * @param {string} text the transcript (raw or filler-cleaned)
 * @returns {boolean} true → the speaker is listing things; only the model can
 *   lay that out, so the fast path must not ship it
 */
function hasListCue(text) {
  if (!text) return false;
  return LIST_PHRASES.test(String(text)) || _countsOff(text);
}

module.exports = { hasSelfCorrectionCue, hasListCue, CUE_PHRASES, normalise };
