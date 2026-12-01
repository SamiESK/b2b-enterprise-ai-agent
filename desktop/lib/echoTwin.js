'use strict';

// echoTwin.js — is this mic line a copy of something the far end just said?
//
// The echo gate (echoGate.js) decides mic bleed on the AUDIO: the correlation
// of the two channels' loudness curves over the line's span. Calibrated on
// synthetic rooms, real bleed scored ≥ 0.80 and the user talking over the
// far end ≤ 0.60, so the threshold sat at 0.65. A MacBook is not that room.
// Recording a YouTube video through its speakers, with the clocks aligned and
// the lock strong (z=8.8), pure bleed scored 0.32–0.60 line after line —
// tiny speakers, a mic with its own processing, and a correlation that only
// sees the syllable rhythm. Every one of those lines had a near-verbatim
// twin on the far-end channel within a few seconds. The words are a second
// witness, and on the engine where this matters both channels transcribe
// well enough for them to testify.
//
// So a mic line is bleed when EITHER the audio alone says so (r ≥ ECHO_R) OR
// the gate has locked (the mic demonstrably hears the speakers), the audio
// does not rule it out (r ≥ TWIN_R_FLOOR — the user's own voice over the far
// end pulls r toward zero), and a far-end line seconds away says the same
// words. Neither text nor audio alone: text alone is what this gate replaced
// (a line with no far-end twin is exactly the case it missed), and audio
// alone is what let these through.
//
// Pure functions, no I/O: the shapes here are tested against the lines from
// that recording.

/** Lower-case, letters/digits only, single spaces. */
function normText(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Symmetric set similarity of two normalised texts: 1 for equal, 0.9 when one
 *  contains the other, else shared words over the larger vocabulary. */
function textSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.9;
  const A = new Set(a.split(' ')), B = new Set(b.split(' '));
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / Math.max(A.size, B.size);
}

/** How much of the MIC line's vocabulary the far line accounts for. Echo is
 *  directional — the mic copy is the far end plus garble, minus dropped words
 *  — so a mic line whose words nearly all appear in a longer far-end line is
 *  a copy even when the symmetric score is dragged down by the far line's
 *  extra words ("Of course, that's a joke, please." vs "Of course, that's a
 *  joke, Lazy, this is why people don't."). */
function coverage(micNorm, farNorm) {
  if (!micNorm || !farNorm) return 0;
  const A = new Set(micNorm.split(' ')), B = new Set(farNorm.split(' '));
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / A.size;
}

const TWIN_SIM = 0.6;           // symmetric similarity that makes two lines the same line
const TWIN_COVERAGE = 0.7;      // …or this much of the mic line found in the far line
const TWIN_COVERAGE_MIN_WORDS = 4;   // coverage needs a line long enough that chance is unlikely
const TWIN_MIN_WORDS = 2;       // a one-word mic line ("Okay.") is never a twin by text — audio only
const TWIN_WINDOW_SEC = 4;      // the far twin's span must come within this of the mic line's
const TWIN_R_FLOOR = 0.25;      // audio below this is the user's own voice, whatever the words say

/** Are these two lines the same line? */
function isTwin(micText, farText) {
  const m = normText(micText), f = normText(farText);
  if (!m || !f) return false;
  const words = m.split(' ').length;
  if (words < TWIN_MIN_WORDS) return false;
  if (textSim(m, f) >= TWIN_SIM) return true;
  return words >= TWIN_COVERAGE_MIN_WORDS && coverage(m, f) >= TWIN_COVERAGE;
}

/**
 * The far-end line the mic line is a copy of, or null.
 * @param {{start:number,end:number,text:string}} seg  the mic line
 * @param {Array<{start:number,end?:number,text:string}>} farLines  far-end lines (finals and partials), any order
 */
function findTwin(seg, farLines) {
  if (!seg || !Array.isArray(farLines) || !farLines.length) return null;
  const s0 = Number(seg.start) || 0;
  const s1 = Number.isFinite(seg.end) && seg.end > s0 ? seg.end : s0 + 1;
  for (let i = farLines.length - 1; i >= 0; i--) {
    const o = farLines[i];
    if (!o || !o.text) continue;
    const o0 = Number(o.start) || 0;
    const o1 = Number.isFinite(o.end) && o.end > o0 ? o.end : o0 + 1;
    // Close in time: the spans overlap or sit within the window of each other.
    if (o0 > s1 + TWIN_WINDOW_SEC || o1 < s0 - TWIN_WINDOW_SEC) continue;
    if (isTwin(seg.text, o.text)) return o;
  }
  return null;
}

module.exports = {
  normText, textSim, coverage, isTwin, findTwin,
  TWIN_SIM, TWIN_COVERAGE, TWIN_COVERAGE_MIN_WORDS, TWIN_MIN_WORDS, TWIN_WINDOW_SEC, TWIN_R_FLOOR,
};
