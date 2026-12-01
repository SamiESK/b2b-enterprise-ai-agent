/* ══ PHRASE MATCH ══
 * "Did the user actually say the thing we asked them to say?"
 *
 * The setup tour's practice screens are a mic test since 2026-11-05: they
 * pass on anything said (heardSomething, at the end). matchPhrase stays for
 * telling whether a transcript is a given line ("Write a thank-you note to my
 * team"). Exact string equality is useless here: speech-to-text returns no
 * punctuation, varies on contractions ("what's" vs "what is"), and people add
 * filler ("uh, what is on my screen") or trail off. So this scores COVERAGE of
 * the target's words instead, order-insensitively, and leaves the threshold to
 * the caller.
 *
 * Deliberately not a Levenshtein/fuzzy-string match: the failure mode we care
 * about is dropped or extra WORDS, not misspelled characters — the transcript
 * is already real words, just possibly the wrong ones.
 *
 * Pure: strings in, verdict out. Tested directly in
 * src/overlay/__tests__/phrase-match.test.js.
 */
(function () {
  'use strict';

  // Contractions the target lines can plausibly come back as. Speech-to-text
  // picks whichever the speaker used, so both spellings must reduce to one.
  const CONTRACTIONS = [
    [/\bwhat's\b/g, 'what is'],
    [/\bwhats\b/g, 'what is'],
    [/\bit's\b/g, 'it is'],
    [/\bthat's\b/g, 'that is'],
    [/\bhere's\b/g, 'here is'],
    [/\bthere's\b/g, 'there is'],
    [/\bi'm\b/g, 'i am'],
    [/\bdon't\b/g, 'do not'],
    [/\bcan't\b/g, 'can not'],
    [/\bwon't\b/g, 'will not'],
    [/\blet's\b/g, 'let us'],
  ];

  // Words too common to count as evidence. If the target is mostly these the
  // scorer keeps them anyway (see tokens()) — dropping every word from a short
  // phrase would leave nothing to match on.
  const FILLER = new Set(['uh', 'um', 'er', 'ah', 'eh', 'hmm', 'like', 'so', 'okay', 'ok', 'well']);

  /** Lowercase, expand contractions, strip punctuation, collapse whitespace. */
  function normalize(text) {
    let s = String(text == null ? '' : text).toLowerCase();
    for (const [re, to] of CONTRACTIONS) s = s.replace(re, to);
    // Keep apostrophes out but do not glue words together across punctuation.
    s = s.replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ');
    return s.trim().replace(/\s+/g, ' ');
  }

  /** Normalized words, with speech filler removed (unless that empties it). */
  function tokens(text) {
    const all = normalize(text).split(' ').filter(Boolean);
    const kept = all.filter((w) => !FILLER.has(w));
    return kept.length ? kept : all;
  }

  /**
   * Score how much of `target` is present in `heard`.
   *
   * Counts each target word at most as often as it actually occurs in the
   * heard text, so repeating one word cannot fake a full match ("screen
   * screen screen" scores 1/4, not 4/4).
   *
   * @returns {{ok:boolean, score:number, matched:string[], missing:string[], heardWords:number}}
   */
  function matchPhrase(heard, target, opts) {
    const o = Object.assign({ threshold: 0.7 }, opts || {});
    const want = tokens(target);
    const got = tokens(heard);
    if (!want.length) return { ok: false, score: 0, matched: [], missing: [], heardWords: got.length };

    // Multiset membership: consume each heard word once.
    const pool = new Map();
    for (const w of got) pool.set(w, (pool.get(w) || 0) + 1);

    const matched = [];
    const missing = [];
    for (const w of want) {
      const n = pool.get(w) || 0;
      if (n > 0) { pool.set(w, n - 1); matched.push(w); }
      else missing.push(w);
    }

    const score = matched.length / want.length;
    return { ok: score >= o.threshold, score, matched, missing, heardWords: got.length };
  }

  // A voice on the setup window's meter (RMS × 6, clipped to 1: createListener
  // in onboarding.js). Talking reads 0.6 and up; a quiet room reads under 0.15
  // with the mic's own noise suppression on.
  const SPEECH_LEVEL = 0.3;

  /**
   * Did a practice take pick the person up? A MIC TEST, not a reading test
   * (2026-11-05: "remove the need to speak the words for command mode and
   * dictation. Just make it a test that I can pick up audio, so it could be,
   * like, say anything"). Any words count; when the transcript comes back
   * empty (nothing recognisable, or the transcription failed), a voice-loud
   * peak on the meter still shows the microphone works.
   * @param {{text?: string, peak?: number}} take
   * @returns {'words'|'sound'|'nothing'}
   */
  function heardSomething({ text, peak } = {}) {
    if (tokens(text).length) return 'words';
    return Number(peak) >= SPEECH_LEVEL ? 'sound' : 'nothing';
  }

  const API = { normalize, tokens, matchPhrase, heardSomething, SPEECH_LEVEL, FILLER, CONTRACTIONS };

  // Dual life, same as lib/waveform.js: a classic script in the onboarding
  // window and a plain module under vitest.
  if (typeof window !== 'undefined') window.QMPhrase = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
