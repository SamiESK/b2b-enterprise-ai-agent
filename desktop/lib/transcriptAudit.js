'use strict';

/**
 * transcriptAudit — the post-processing check on who-said-what, line by line.
 *
 * Everything before this decides a speaker per line and moves on. Nothing asked,
 * line by line, whether the evidence agreed. This does, with three witnesses:
 *
 *   SCREEN      whose tile was lit while the line played (ADR 0012). A line
 *               lit ≥ 60 % under a DIFFERENT name for ≥ 2 s is reassigned to
 *               that name — the screen saw this tile light now, which beats
 *               a voiceprint's average. Weaker disagreement only lowers the
 *               line's confidence.
 *   SHAPE       a question answered by the same speaker within 3 s reads
 *               wrong; conversations have two sides. Lowered, never moved
 *               (rhetorical questions exist).
 *   PROFILE     a voice the screen named "John" whose voiceprint sits far from
 *               John's saved profile (ADR 0016). Lowered for every line of that
 *               voice; the profile learns nothing from it (the recorder's rule).
 *
 * Every line gets a CONFIDENCE in [0.05, 0.99] — a base by how it was named
 * (screen-confirmed name, name, anonymous label, "others"), minus each flag —
 * and the flags that lowered it. The UI shows the low ones and offers a
 * one-click fix. Pure: segments in, segments out (new array, new objects), plus
 * a summary and one receipt line.
 *
 *   segments   [{ speaker, text, start, end, … }] on ONE clock
 *   intervals  [{ startSec, endSec, name, self }] on the SAME clock
 */

const PAD_SEC = 0.3;
const REASSIGN_SHARE = 0.6;   // a line lit this share under another name…
const REASSIGN_MIN_SEC = 2;   // …for at least this long, is that person's
const DISAGREE_SHARE = 0.3;   // lit this share under another name: doubt
const AGREE_SHARE = 0.6;      // lit this share under its own name: confirmed
const SELF_ANSWER_GAP = 3;    // a question then the same voice within this: doubt
const SHORT_SEC = 0.8;
const PROFILE_FAR = 0.5;      // voiceprint this far from the named profile: doubt
const PROFILE_MIN_N = 3;      // …once the profile has this many meetings behind it
const LOW = 0.5;

const { isReservedName } = require('./speakerObservations');   // the ONE reserved-label rule
const isName = (s) => typeof s === 'string' && s.trim() && !isReservedName(s);
const isAnon = (s) => /^speaker\s+\d+$/i.test(String(s || '').trim());
const clamp = (x) => Math.min(0.99, Math.max(0.05, Math.round(x * 100) / 100));

function litUnder(seg, far, padSec) {
  const by = new Map();
  for (const iv of far) {
    const ov = Math.min(seg.end, iv.endSec + padSec) - Math.max(seg.start, iv.startSec - padSec);
    if (ov > 0) by.set(iv.name, (by.get(iv.name) || 0) + ov);
  }
  return by;
}

/**
 * @param {Array} segments
 * @param {object} [opts]
 * @param {Array}  [opts.intervals]     observed speaking, same clock
 * @param {Object} [opts.profileCheck]  { [name]: { distance, n } } — the voice under that name vs its profile
 * @returns {{ segments, summary, receipt }}
 */
function auditTranscript(segments, { intervals = [], profileCheck = {}, padSec = PAD_SEC } = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const far = (Array.isArray(intervals) ? intervals : []).filter((iv) =>
    iv && iv.self !== true && typeof iv.name === 'string' && iv.name && !isReservedName(iv.name) &&
    Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec);
  const out = [];
  const counts = {};
  let reassigned = 0, low = 0, farLines = 0;
  const bump = (k) => { counts[k] = (counts[k] || 0) + 1; };
  let prevFar = null;   // the previous far-end line (after any reassignment)

  for (const s of list) {
    if (!s || typeof s !== 'object') { out.push(s); continue; }
    const seg = { ...s };
    const flags = [];
    const timed = Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start;
    const dur = timed ? seg.end - seg.start : 0;

    if (seg.speaker === 'Me') {
      seg.confidence = clamp(0.95);
      out.push(seg);
      continue;
    }
    farLines++;

    // 1. The screen. An un-split "others" (no diarization ran) is not doubtful
    //    in itself — nothing disagreed with it — so it sits AT the low bar, not
    //    under it; a flag still takes it below.
    let base = isName(seg.speaker) ? 0.85 : isAnon(seg.speaker) ? 0.6 : 0.5;
    if (timed && far.length) {
      const by = litUnder(seg, far, padSec);
      const own = isName(seg.speaker) ? (by.get(seg.speaker) || 0) : 0;
      let otherName = null, other = 0;
      for (const [n, sec] of by) if (n !== seg.speaker && sec > other) { other = sec; otherName = n; }
      if (otherName && other >= REASSIGN_SHARE * dur && other >= REASSIGN_MIN_SEC) {
        flags.push(`screen-reassigned:${seg.speaker}→${otherName}`);
        seg.speaker = otherName;
        reassigned++;
        base = 0.85;
      } else if (isName(seg.speaker) && own >= AGREE_SHARE * dur) {
        base = 0.95;
      } else if (otherName && other >= DISAGREE_SHARE * dur && own < AGREE_SHARE * dur) {
        flags.push(`screen-disagrees:${otherName}`);
        base -= 0.25;
      }
    }

    // 2. The shape of the conversation.
    if (prevFar && timed && Number.isFinite(prevFar.end) && /\?\s*$/.test(String(prevFar.text || ''))
        && prevFar.speaker === seg.speaker && seg.start - prevFar.end <= SELF_ANSWER_GAP && seg.start >= prevFar.end - 0.5) {
      flags.push('answers-own-question');
      base -= 0.2;
    }

    // 3. The profile.
    const pc = isName(seg.speaker) && profileCheck ? profileCheck[seg.speaker] : null;
    if (pc && Number.isFinite(pc.distance) && pc.distance > PROFILE_FAR && (pc.n || 0) >= PROFILE_MIN_N) {
      flags.push(`voice-differs-from-profile:${pc.distance}`);
      base -= 0.25;
    }

    if (timed && dur < SHORT_SEC) { flags.push('short'); base -= 0.1; }

    seg.confidence = clamp(base);
    if (flags.length) seg.flags = flags;
    for (const f of flags) bump(f.split(':')[0]);
    if (seg.confidence < LOW) low++;
    out.push(seg);
    prevFar = seg;
  }

  const summary = { lines: list.length, far: farLines, low, reassigned, flags: counts };
  const notable = low || reassigned || Object.keys(counts).some((k) => k !== 'short');
  const receipt = notable
    ? `transcript audit: ${farLines} far-end line(s), ${low} low-confidence, ${reassigned} reassigned by the screen`
      + (Object.keys(counts).length ? ` — ${Object.entries(counts).map(([k, v]) => `${k} ×${v}`).join(', ')}` : '')
    : null;
  return { segments: out, summary, receipt };
}

module.exports = { auditTranscript, LOW, REASSIGN_SHARE, REASSIGN_MIN_SEC, DISAGREE_SHARE, AGREE_SHARE, SELF_ANSWER_GAP, PROFILE_FAR, PROFILE_MIN_N, SHORT_SEC };
