'use strict';

/**
 * fieldSnapshot.js — the pure core of "is this reading of the focused field the
 * user's FINAL text, or a frame from the middle of their edit?"
 *
 * `dictionaryCorrection.js` learns words by diffing the text it pasted against
 * what the field says when Enter is pressed. That reading comes from one of two
 * races, and both can land mid-keystroke:
 *
 *   - the typing-debounced cache, written 300ms after a pause — and a pause
 *     happens in the MIDDLE of typing a word as readily as at the end of it;
 *   - the live read fired on Enter, which on macOS is an osascript round trip.
 *
 * A mid-edit reading is not merely useless, it is dangerous. Half of "Alaiza"
 * is "Alai": four characters, within the 60% edit-distance guard, and not an
 * English word — so it clears every filter the learner has and gets added to
 * the dictionary as if the user had typed it deliberately. The user's own log
 * shows the harmless end of the same bug ("a" against "Alaiza", dropped only
 * because it is two characters), reported as "No valid corrections after
 * filtering" — indistinguishable from "you didn't correct anything".
 *
 * The signature of a mid-edit reading is specific enough to detect: the word at
 * the CARET (the end of the text) is a strict, shorter prefix of a word from the
 * original that the field no longer contains. A real correction does not look
 * like that — respelling "Alaiza" as "Aleiza" leaves a caret word that is not a
 * prefix of anything, because the letters diverge.
 */

const PUNCT = /^[.,!?;:'"()[\]{}]+|[.,!?;:'"()[\]{}]+$/g;

/** Strip leading/trailing punctuation from one token. */
function stripPunct(w) {
  return String(w).replace(PUNCT, '');
}

/**
 * Could a person have SAID this word?
 *
 * The dictionary maps speech to spelling: every entry exists so that when you
 * say a thing, it is written the way you want. A token nobody can pronounce as
 * one word therefore cannot be a correction, whatever the diff thinks.
 *
 * "enabled.Screenshot" is the case that produced this. stripPunct only removes
 * punctuation at the EDGES of a token, so an internal dot survives tokenizing;
 * a code identifier is then not a common English word, sits inside the 60%
 * edit-distance guard against whatever it was paired with, and clears every
 * other filter on the way to being learned. A tester who had dictated a normal
 * sentence was told QuickMind had added "enabled.Screenshot" to their
 * dictionary.
 *
 * Letters, apostrophes and hyphens only — which keeps every kind of word the
 * dictionary is FOR (O'Brien, Jean-Luc, Waseem, pgvector) and rejects the kinds
 * it is not (user_id, v2.1, foo@bar, enabled.Screenshot, C:/Users).
 */
function isSpeakableTerm(w) {
  const word = String(w || '');
  if (!word) return false;
  // Unicode letters, so names outside ASCII are not quietly excluded.
  return /^[\p{L}][\p{L}'\u2019-]*$/u.test(word);
}

/** Split text into punctuation-stripped, non-empty tokens. */
function splitWords(s) {
  return String(s || '').split(/\s+/).map(stripPunct).filter((w) => w.length > 0);
}

/**
 * True when `candidate` reads as a half-finished edit of `originalText`.
 * Cheap prefilter used for ranking; `midEditPair` is the precise version, run
 * against the diff's own unmatched sets.
 */
function isMidEdit(candidate, originalText) {
  const cand = splitWords(candidate);
  if (cand.length === 0) return false;
  const tail = cand[cand.length - 1].toLowerCase();
  if (!tail) return false;
  const present = new Set(cand.map((w) => w.toLowerCase()));
  for (const w of splitWords(originalText)) {
    const o = w.toLowerCase();
    // Strictly longer, starts with what has been typed so far, and is no longer
    // anywhere in the field — i.e. the user is part-way through retyping it.
    if (o.length > tail.length && o.startsWith(tail) && !present.has(o)) return true;
  }
  return false;
}

/**
 * Choose the reading that best represents the corrected text.
 *
 * Overlap with the original words dominates, because a field that shares no
 * words with what we pasted is a different field. Within the same overlap a
 * settled reading beats a mid-edit one, and length breaks the remaining ties.
 * Empty and near-empty readings (a send-on-Enter app that already cleared the
 * box) score out entirely.
 */
function pickBestFieldText(candidates, originalText) {
  const origWords = new Set(
    splitWords(originalText).map((w) => w.toLowerCase()).filter((w) => w.length > 2)
  );
  let best = '';
  let bestScore = -1;
  for (const c of candidates || []) {
    if (!c || c.length < 3) continue;
    const overlap = splitWords(c).filter((w) => origWords.has(w.toLowerCase())).length;
    const score =
      overlap * 1_000_000 +
      (isMidEdit(c, originalText) ? 0 : 100_000) +
      Math.min(c.length, 99_999);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

/**
 * The precise mid-edit test, run inside the diff where the unmatched words are
 * already known. Returns `{ typed, target }` when the caret word is a strict
 * prefix of an original word the diff could not match, else null.
 *
 * Scoped to the caret word specifically: "a" earlier in a sentence is just the
 * article, and prefixes another word by coincidence constantly.
 */
function midEditPair({ originalWords, origUnmatched, fieldWords, currUnmatched }) {
  if (!fieldWords || fieldWords.length === 0) return null;
  const tailIdx = fieldWords.length - 1;
  if (!currUnmatched || !currUnmatched.includes(tailIdx)) return null;

  const typed = fieldWords[tailIdx];
  if (!typed) return null;
  const t = typed.toLowerCase();

  for (const oi of origUnmatched || []) {
    const target = originalWords[oi];
    if (!target) continue;
    const o = target.toLowerCase();
    if (o.length > t.length && o.startsWith(t)) return { typed, target };
  }
  return null;
}

/** Levenshtein distance between two strings. */
function editDistance(a, b) {
  const s = String(a || ''), t = String(b || '');
  const m = s.length, n = t.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = s[i - 1] === t[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j], cur[j - 1], prev[j - 1]);
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * THE FIELD'S WORDS THAT SPELL A SHORT DICTATION (2026-11-05).
 *
 * The diff finds the pasted text in the field by its words, and a short
 * dictation shares no words with its own correction: "Mods." fixed to "MODHS"
 * is 0% the same, so every dictated name was skipped as "too different" (the
 * user's "MODHS" and "Gofsco", each said alone, each fixed by hand). For a
 * dictation of up to SHORT_DICTATION_WORDS words, find instead the run of field
 * words that spells it most nearly, letter by letter: from one word fewer to
 * one word more (a name heard as two words, or two heard as one), the one
 * nearest the caret on a tie. Here the letters are all that tie the field's
 * words to the dictation, so the guard is tighter than the 60% a paired word
 * gets: at most half the letters may differ ("Mods" finds "MODHS", not "for").
 * Null when no run is that close.
 * @returns {{ start: number, len: number, dist: number } | null}
 */
const SHORT_DICTATION_WORDS = 3;
function closestSpan(originalWords, fieldWords) {
  const n = (originalWords || []).length;
  if (!n || n > SHORT_DICTATION_WORDS || !fieldWords || !fieldWords.length) return null;
  const target = originalWords.join('').toLowerCase();
  let best = null;
  for (let len = Math.max(1, n - 1); len <= n + 1; len++) {
    for (let start = 0; start + len <= fieldWords.length; start++) {
      const cand = fieldWords.slice(start, start + len).join('').toLowerCase();
      const longer = Math.max(target.length, cand.length);
      const allowed = Math.ceil(longer * 0.5);
      // The lengths alone already rule most runs out.
      if (Math.abs(target.length - cand.length) > allowed) continue;
      const dist = editDistance(target, cand);
      if (dist > allowed || dist >= longer) continue;
      if (!best || dist < best.dist || (dist === best.dist && start + len >= best.start + best.len)) {
        best = { start, len, dist };
      }
    }
  }
  return best;
}

/**
 * A NAME HEARD AS TWO OR THREE WORDS ("Go FSCO", "Mod HS"), fixed into one
 * ("GOFSCO", "MODHS"). The diff pairs words one to one by position: one half is
 * two letters (too short to pair) and the other sits half a dictation away from
 * the fixed word, so the fix went unseen. Pairs each run of 2–3 adjacent
 * unmatched dictated words whose letters spell an unmatched field word, within
 * one edit, with that field word.
 * @returns {{ orig: number[], cj: number }[]}
 */
function mergedRuns({ originalWords, origUnmatched, fieldWords, currUnmatched }) {
  const unmatched = new Set(origUnmatched || []);
  const usedOrig = new Set();
  const out = [];
  for (const cj of currUnmatched || []) {
    const target = String(fieldWords[cj] || '').toLowerCase();
    if (target.length < 3) continue;
    let best = null;
    for (const start of origUnmatched || []) {
      for (let len = 2; len <= 3; len++) {
        const run = Array.from({ length: len }, (_, k) => start + k);
        if (!run.every((x) => unmatched.has(x) && !usedOrig.has(x))) break;
        const dist = editDistance(run.map((x) => originalWords[x]).join('').toLowerCase(), target);
        if (dist <= 1 && (!best || dist < best.dist)) best = { orig: run, cj, dist };
      }
    }
    if (best) {
      best.orig.forEach((x) => usedOrig.add(x));
      out.push({ orig: best.orig, cj: best.cj });
    }
  }
  return out;
}

/**
 * A CAPITALIZATION FIXED BY HAND ("Gofsco" → "GOFSCO", "iphone" → "iPhone").
 * The diff aligns words in lowercase, so such a fix read as the same word and
 * was never offered. Of the pairs the alignment matched, returns those whose
 * case changed. A change to the FIRST letter alone of the dictation's first
 * word is left out: that is starting a sentence, not spelling a name; anywhere
 * else a capital given by hand makes a name. Common words are filtered by the
 * caller, as for every correction.
 * @param {[number, number][]} aligned  [dictated index, field index] pairs
 * @returns {{ i: number, j: number }[]}
 */
function caseFixes({ originalWords, fieldWords, aligned }) {
  const out = [];
  for (const [i, j] of aligned || []) {
    const was = String(originalWords[i] || ''), now = String(fieldWords[j] || '');
    if (was === now || was.toLowerCase() !== now.toLowerCase()) continue;
    if (i === 0 && was.slice(1) === now.slice(1)) continue;
    out.push({ i, j });
  }
  return out;
}

module.exports = {
  stripPunct, splitWords, isMidEdit, pickBestFieldText, midEditPair, isSpeakableTerm,
  editDistance, SHORT_DICTATION_WORDS, closestSpan, mergedRuns, caseFixes,
};
