'use strict';


function normText(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function textSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.9;
  const A = new Set(a.split(' ')), B = new Set(b.split(' '));
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / Math.max(A.size, B.size);
}

function coverage(micNorm, farNorm) {
  if (!micNorm || !farNorm) return 0;
  const A = new Set(micNorm.split(' ')), B = new Set(farNorm.split(' '));
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / A.size;
}

const TWIN_SIM = 0.6;
const TWIN_COVERAGE = 0.7;
const TWIN_COVERAGE_MIN_WORDS = 4;
const TWIN_MIN_WORDS = 2;
const TWIN_WINDOW_SEC = 4;
const TWIN_R_FLOOR = 0.25;

function isTwin(micText, farText) {
  const m = normText(micText), f = normText(farText);
  if (!m || !f) return false;
  const words = m.split(' ').length;
  if (words < TWIN_MIN_WORDS) return false;
  if (textSim(m, f) >= TWIN_SIM) return true;
  return words >= TWIN_COVERAGE_MIN_WORDS && coverage(m, f) >= TWIN_COVERAGE;
}

function findTwin(seg, farLines) {
  if (!seg || !Array.isArray(farLines) || !farLines.length) return null;
  const s0 = Number(seg.start) || 0;
  const s1 = Number.isFinite(seg.end) && seg.end > s0 ? seg.end : s0 + 1;
  for (let i = farLines.length - 1; i >= 0; i--) {
    const o = farLines[i];
    if (!o || !o.text) continue;
    const o0 = Number(o.start) || 0;
    const o1 = Number.isFinite(o.end) && o.end > o0 ? o.end : o0 + 1;
    if (o0 > s1 + TWIN_WINDOW_SEC || o1 < s0 - TWIN_WINDOW_SEC) continue;
    if (isTwin(seg.text, o.text)) return o;
  }
  return null;
}

module.exports = {
  normText, textSim, coverage, isTwin, findTwin,
  TWIN_SIM, TWIN_COVERAGE, TWIN_COVERAGE_MIN_WORDS, TWIN_MIN_WORDS, TWIN_WINDOW_SEC, TWIN_R_FLOOR,
};
