(function () {
  'use strict';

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

  const FILLER = new Set(['uh', 'um', 'er', 'ah', 'eh', 'hmm', 'like', 'so', 'okay', 'ok', 'well']);

  function normalize(text) {
    let s = String(text == null ? '' : text).toLowerCase();
    for (const [re, to] of CONTRACTIONS) s = s.replace(re, to);
    s = s.replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ');
    return s.trim().replace(/\s+/g, ' ');
  }

  function tokens(text) {
    const all = normalize(text).split(' ').filter(Boolean);
    const kept = all.filter((w) => !FILLER.has(w));
    return kept.length ? kept : all;
  }

  function matchPhrase(heard, target, opts) {
    const o = Object.assign({ threshold: 0.7 }, opts || {});
    const want = tokens(target);
    const got = tokens(heard);
    if (!want.length) return { ok: false, score: 0, matched: [], missing: [], heardWords: got.length };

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

  const SPEECH_LEVEL = 0.3;

  function heardSomething({ text, peak } = {}) {
    if (tokens(text).length) return 'words';
    return Number(peak) >= SPEECH_LEVEL ? 'sound' : 'nothing';
  }

  const API = { normalize, tokens, matchPhrase, heardSomething, SPEECH_LEVEL, FILLER, CONTRACTIONS };

  if (typeof window !== 'undefined') window.QMPhrase = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
