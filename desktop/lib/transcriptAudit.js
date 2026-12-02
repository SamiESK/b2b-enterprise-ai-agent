'use strict';


const PAD_SEC = 0.3;
const REASSIGN_SHARE = 0.6;
const REASSIGN_MIN_SEC = 2;
const DISAGREE_SHARE = 0.3;
const AGREE_SHARE = 0.6;
const SELF_ANSWER_GAP = 3;
const SHORT_SEC = 0.8;
const PROFILE_FAR = 0.5;
const PROFILE_MIN_N = 3;
const LOW = 0.5;

const { isReservedName } = require('./speakerObservations');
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

function auditTranscript(segments, { intervals = [], profileCheck = {}, padSec = PAD_SEC } = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const far = (Array.isArray(intervals) ? intervals : []).filter((iv) =>
    iv && iv.self !== true && typeof iv.name === 'string' && iv.name && !isReservedName(iv.name) &&
    Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec);
  const out = [];
  const counts = {};
  let reassigned = 0, low = 0, farLines = 0;
  const bump = (k) => { counts[k] = (counts[k] || 0) + 1; };
  let prevFar = null;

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

    if (prevFar && timed && Number.isFinite(prevFar.end) && /\?\s*$/.test(String(prevFar.text || ''))
        && prevFar.speaker === seg.speaker && seg.start - prevFar.end <= SELF_ANSWER_GAP && seg.start >= prevFar.end - 0.5) {
      flags.push('answers-own-question');
      base -= 0.2;
    }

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
