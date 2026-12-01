'use strict';

/**
 * sentenceRepair.js — deterministic punctuation repair for dictated text.
 *
 * Two jobs, both of which used to be done badly or not at all:
 *
 *  1. `repairSentenceBoundaries` puts back a sentence boundary the speech engine
 *     heard but did not write. Deepgram will sometimes capitalize the start of a
 *     new thought while dropping the period that belongs in front of it, leaving
 *     "…open up the link They have to follow the email…". On the LLM path that
 *     usually gets fixed as a side effect of re-punctuating; on the fast path
 *     (cleanup = Light, or any short dictation) NOTHING looked at it, so the
 *     orphan shipped exactly as transcribed.
 *
 *  2. `applyCasualPunctuation` is the casual/texting register — soften a period
 *     into a comma after a greeting or connector, and drop the trailing period.
 *     It exists here because there were two copies of it: a careful one on the
 *     fast path and a blunt `replace(/\.(\s+|$)/g, '')` on the LLM path that
 *     deleted EVERY period in the text. On a one-line text that reads as
 *     texting; on a three-sentence explanation it manufactures a run-on — the
 *     precise defect this module was written to remove. One copy now.
 *
 * Pure and dependency-free so it can be unit-tested without a DB, an LLM or an
 * embedding client (see server/__tests__/sentence-repair.test.js).
 */

// Capitalized mid-text with no terminal punctuation in front of it, these words
// are a dropped sentence boundary rather than a proper noun.
//
// Deliberately conservative: pronouns, determiners, conjunctions and discourse
// markers only. No verbs and no words that double as names (Will, Mark, May,
// Grace), because the cost of a wrong split — a period jammed into the middle of
// someone's sentence — is far worse than the cost of leaving a run-on alone.
const SENTENCE_OPENERS = new Set([
  'They', 'He', 'She', 'It', 'We', 'You',
  'This', 'That', 'These', 'Those', 'There', 'Then',
  'And', 'But', 'So', 'Or', 'Also', 'Plus', 'Still', 'Instead',
  'If', 'When', 'While', 'After', 'Before', 'Once', 'Because',
  'Now', 'Well', 'Anyway', 'However', 'Otherwise',
  'Maybe', 'Yeah', 'Yes', 'No', 'Okay', 'Ok',
  'Actually', 'Basically', 'Honestly', 'Obviously', 'Hopefully', 'Unfortunately',
]);

// prev char │ gap │ Capitalized word │ gap │ a lowercase word
//
// The trailing lowercase word is the guard that keeps titles intact: "the movie
// It Follows" and "This Week in Tech" are followed by another capital, so they
// never match. The leading class excludes '.', '!' and '?', so a boundary that
// is already punctuated is never touched twice.
const ORPHAN_CAPITAL = /([a-z0-9,;:])(\s+)([A-Z][a-z']+)(\s+)([a-z])/g;

/**
 * Insert the sentence boundary in front of an orphaned capitalized opener.
 * A comma/semicolon/colon in that position is replaced by the period rather than
 * left in front of it ("the drivers, And then" → "the drivers. And then").
 *
 * @param {string} text
 * @returns {string}
 */
function repairSentenceBoundaries(text) {
  if (!text || !text.trim()) return text;
  return text.replace(ORPHAN_CAPITAL, (match, prev, gap1, word, gap2, next) => {
    if (!SENTENCE_OPENERS.has(word)) return match;
    const head = /[,;:]/.test(prev) ? '.' : `${prev}.`;
    return `${head}${gap1}${word}${gap2}${next}`;
  });
}

// Words after which a period reads as a hard stop the speaker did not intend.
// Curated on purpose — never fires on an arbitrary short word.
const CASUAL_CONNECTORS = /^(hey|hi|yo|okay|ok|yeah|yep|nah|nope|sure|well|so|man|bro|dude|alright|right|cool|nice|great|thanks|bye|anyway|also|plus|but)$/i;

/**
 * The casual register: "Hey. How's it going?" → "Hey, how's it going?", and no
 * trailing period, the way people actually type a message.
 *
 * Note what it does NOT do: it leaves sentence boundaries in the body of the
 * text alone. Casual is a register, not an absence of punctuation — a casual
 * three-sentence explanation still reads as three sentences.
 *
 * @param {string} text
 * @returns {string}
 */
function applyCasualPunctuation(text) {
  if (!text || !text.trim()) return text;
  const soften = (t) => t.replace(/(\b[\w']+)\.\s+([A-Z]\S*)/g, (match, before, after) => {
    if (!CASUAL_CONNECTORS.test(before)) return match;
    // "I", "I'll", "I've" stay capitalized — they are not sentence-initial caps.
    const lc = /^I('ll|'ve|'m|'d)?$/.test(after) ? after : after.toLowerCase();
    return `${before}, ${lc}`;
  });
  // Chained connectors need more than one pass: a single global replace consumes
  // "Okay. Yeah" and resumes PAST "Yeah", so the ". Sounds" behind it is never
  // offered a connector to match against and "Okay. Yeah. Sounds good" stalls at
  // "Okay, yeah. Sounds good". Bounded, and settles in two passes in practice.
  let softened = text;
  for (let i = 0; i < 4; i++) {
    const next = soften(softened);
    if (next === softened) break;
    softened = next;
  }
  // A list keeps its periods. Its last item is a line of a document, not the
  // tail of a chat message, and dropping that one period left "1. … updated."
  // over "2. … updated" (2026-10-29).
  const lastLine = softened.trim().split('\n').pop();
  if (/^\s*(?:\d{1,2}[.)]|[-•*])\s/.test(lastLine)) return softened.trim();
  return softened.replace(/\.\s*$/, '').trim();
}

module.exports = { repairSentenceBoundaries, applyCasualPunctuation, SENTENCE_OPENERS, CASUAL_CONNECTORS };
