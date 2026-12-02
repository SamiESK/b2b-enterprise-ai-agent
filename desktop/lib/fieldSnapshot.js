'use strict';


const PUNCT = /^[.,!?;:'"()[\]{}]+|[.,!?;:'"()[\]{}]+$/g;

function stripPunct(w) {
  return String(w).replace(PUNCT, '');
}

function isSpeakableTerm(w) {
  const word = String(w || '');
  if (!word) return false;
  return /^[\p{L}][\p{L}'\u2019-]*$/u.test(word);
}

function splitWords(s) {
  return String(s || '').split(/\s+/).map(stripPunct).filter((w) => w.length > 0);
}

function isMidEdit(candidate, originalText) {
  const cand = splitWords(candidate);
  if (cand.length === 0) return false;
  const tail = cand[cand.length - 1].toLowerCase();
  if (!tail) return false;
  const present = new Set(cand.map((w) => w.toLowerCase()));
  for (const w of splitWords(originalText)) {
    const o = w.toLowerCase();
    if (o.length > tail.length && o.startsWith(tail) && !present.has(o)) return true;
  }
  return false;
}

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
