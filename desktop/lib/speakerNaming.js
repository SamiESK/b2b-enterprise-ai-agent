'use strict';

// speakerNaming.js — the one place a recorder turns UI observations into real
// names on its transcript (ADR 0012). Both recorders call nameFromObservations
// at stop — LocalMeetingStream and the cloud MeetingRecorder — and the local
// live tick uses observationIntervals; the vote itself is speakerObservations.js.
// One implementation, two callers, so the saved transcript can never disagree
// with the live view about how a label earned its name.
//
// THE CLOCK PROBLEM this module absorbs. The poller stamps every sample twice:
// tMs = ms since the recorder said "started" (its guess at the recording clock,
// what the NDJSON artifact records) and wallMs = Date.now(). A recorder's
// SEGMENTS are not on the wall clock: whisper stamps seconds of audio consumed
// (for the far end, the PCM tee's byte position), mac-native stamps its
// helper's process clock, and only the cloud recorder is wall-anchored. Engine
// start latency and any capture stall put tMs off by enough to slide every
// observation onto the neighbouring turn. So a recorder that knows its own
// capture clock hands in `segSecFromWall` (wall ms → segment seconds) and
// restampSamples() moves each sample onto the segment clock before the vote;
// a recorder without an anchor keeps tMs, which is what it had before.

const { speakingIntervals, nameSpeakers, applySpeakerNames } = require('./speakerObservations');

// The vote's thresholds (nameSpeakers' defaults), named here so the receipt can
// say WHY a label stayed anonymous with the same numbers the vote used. A test
// pins these to the signature in speakerObservations.js; the vote itself is
// always called with its defaults, so there is one policy, not two.
const THRESHOLDS = { minSec: 2.0, ratio: 0.6, margin: 1.5 };

// New array. A sample carrying a finite wallMs is re-stamped tMs = segSec × 1000
// when segSecFromWall answers with a finite number; everything else comes back
// as the same object. Never mutates its input.
function restampSamples(samples, segSecFromWall) {
  if (!Array.isArray(samples)) return [];
  const fn = typeof segSecFromWall === 'function' ? segSecFromWall : null;
  return samples.map((s) => {
    if (!fn || !s || typeof s !== 'object' || !Number.isFinite(s.wallMs)) return s;
    let sec = null;
    try { sec = fn(s.wallMs); } catch { sec = null; }
    if (!Number.isFinite(sec)) return s;
    return { ...s, tMs: sec * 1000 };
  });
}

// The observed speaking intervals of an observation log, on the caller's
// segment clock when it has an anchor (see restampSamples), with the user's
// own rows flagged from the log's registry so the vote can skip them.
function observationIntervals(observations, segSecFromWall) {
  if (!observations || typeof observations.samples !== 'function') return [];
  const participants = typeof observations.participants === 'function' ? observations.participants() : [];
  const selfNames = participants.filter((p) => p && p.self === true).map((p) => p.name);
  return speakingIntervals(restampSamples(observations.samples(), segSecFromWall), { selfNames });
}

// ── ONE OTHER PERSON ON THE CALL ─────────────────────────────────────────────
// The vote needs the meeting UI's "is speaking" marker, and on Google Meet that
// marker has to be discovered on the user's machine first. Until it is, a 1:1
// call — the most common meeting — ended with its far end as "Speaker 1" even
// though the participant list said exactly who it was. So: when the whole
// meeting's roster names exactly ONE person besides the user, and the
// transcript has exactly ONE anonymous voice, that voice is that person. The
// user's own lines are "Me" and never anonymous, so they cannot be renamed.
// More than one other person, or more than one voice: no guess, the vote alone.

// The one person besides the user the meeting UI ever listed, or null.
function soleRemoteName(observations) {
  if (!observations || typeof observations.participants !== 'function') return null;
  let list = [];
  try { list = observations.participants() || []; } catch { return null; }
  const others = new Set();
  for (const p of list) {
    if (!p || p.self === true || typeof p.name !== 'string') continue;
    const n = p.name.trim();
    if (!n || /^(?:speaker\s+\d+|me|others|you)$/i.test(n)) continue;
    others.add(n.toLowerCase());
    if (others.size > 1) return null;
  }
  if (others.size !== 1) return null;
  const key = [...others][0];
  return list.find((p) => p && p.self !== true && typeof p.name === 'string' && p.name.trim().toLowerCase() === key).name.trim();
}

// `names` plus the 1:1 name, when it applies. Returns { names, label } where
// label is the voice it named (null when it did not apply). Never mutates.
function withSoleRemoteName(segments, names, observations) {
  const out = { ...(names || {}) };
  if (Object.keys(out).length) return { names: out, label: null };   // the vote already spoke
  const labels = new Set();
  for (const s of Array.isArray(segments) ? segments : []) {
    if (s && typeof s.speaker === 'string' && /^Speaker \d+$/.test(s.speaker)) labels.add(s.speaker);
  }
  if (labels.size !== 1) return { names: out, label: null };
  const name = soleRemoteName(observations);
  if (!name) return { names: out, label: null };
  const label = [...labels][0];
  out[label] = name;
  return { names: out, label };
}

// …AND THE LINES NO VOICE WAS FOUND FOR. When the speaker step could not run,
// or its fallback covered only part of the meeting, the far end is left as
// "others", and in a 1:1 call the participant list already says who that is.
// Those lines get the one other person's name too, but only when nothing on the
// far end says otherwise: every far-end line that is not "others" already
// carries that name, or there is none. An unnamed voice beside it ("Speaker 2")
// means the far end held more than the one listed person (a dial-in, a played
// video), and then there is no guess. Returns the name, or null.
function othersFromSoleRemote(segments, names, observations) {
  const segs = Array.isArray(segments) ? segments : [];
  if (!segs.some((s) => s && s.speaker === 'others')) return null;
  const sole = soleRemoteName(observations);
  if (!sole) return null;
  const key = sole.toLowerCase();
  const own = (label) => (names && Object.prototype.hasOwnProperty.call(names, label) ? names[label] : label);
  for (const s of segs) {
    if (!s || typeof s.speaker !== 'string' || s.speaker === 'Me' || s.speaker === 'others') continue;
    if (String(own(s.speaker) || '').trim().toLowerCase() !== key) return null;
  }
  return sole;
}

function labelNum(label) {
  const m = /^Speaker (\d+)$/.exec(label);
  return m ? Number(m[1]) : Infinity;
}

// One clause per voted label, in label order: the name and the overlap that
// earned it, or the first threshold the winner failed.
function describeEvidence(names, evidence) {
  const s = (n) => `${Number(n).toFixed(1)}s`;
  return Object.keys(evidence)
    .sort((a, b) => (labelNum(a) - labelNum(b)) || a.localeCompare(b))
    .map((label) => {
      const e = evidence[label] || {};
      const by = e.byName || {};
      const w = e.winner ? by[e.winner] || 0 : 0;
      const r = e.runnerUp ? by[e.runnerUp] || 0 : 0;
      if (names[label]) return `${label}→"${names[label]}" (${s(w)}/${s(e.total)})`;
      if (!e.winner || !(w > 0)) return `${label}→unnamed (no overlap)`;
      if (e.reserved) return `${label}→unnamed ("${e.winner}" is a reserved label)`;
      if (w < THRESHOLDS.minSec) return `${label}→unnamed (${s(w)} under ${s(THRESHOLDS.minSec)})`;
      if (w / e.total < THRESHOLDS.ratio) return `${label}→unnamed ("${e.winner}" ${s(w)} of ${s(e.total)}, under ${Math.round(THRESHOLDS.ratio * 100)}%)`;
      return `${label}→unnamed ("${e.winner}" ${s(w)} vs "${e.runnerUp}" ${s(r)}, under ${THRESHOLDS.margin}×)`;
    })
    .join(', ');
}

// Name the "Speaker N" labels of a finished transcript from an observation log.
//   segments     — the recorder's final segments (any shape with `speaker`,
//                  `start`, `end` in seconds on the recorder's segment clock)
//   observations — the log from createObservationLog(), or null for "no poller
//                  ran" (a no-op: same segments, no receipt)
//   opts.intervals     — pre-computed intervals (a recorder that keeps its own
//                        anchor passes observationIntervals(log, fn) here)
//   opts.segSecFromWall — else the anchor to compute them with; absent → tMs as-is
//   opts.anchor        — a short name for the receipt (far-pcm, helper-epoch, …)
// Returns { segments, names, evidence, receipt }: `segments` is a new array
// with the names applied (applySpeakerNames), `receipt` the one log line the
// caller prints under its own prefix, plus `othersName` when the 1:1 rule
// named the "others" lines too (othersFromSoleRemote).
function nameFromObservations(segments, observations, { intervals, segSecFromWall, anchor } = {}) {
  const segs = Array.isArray(segments) ? segments : [];
  if (!observations || typeof observations.samples !== 'function') {
    return { segments: segs, names: {}, evidence: {}, receipt: null };
  }
  const samples = Number.isFinite(observations.size) ? observations.size : observations.samples().length;
  // An empty log is a poller that never produced a sample (no driver for this
  // app, no helper, no permission) — the same as no poller: no receipt.
  if (!samples) return { segments: segs, names: {}, evidence: {}, receipt: null };
  const ivs = Array.isArray(intervals) ? intervals : observationIntervals(observations, segSecFromWall);
  const voted = nameSpeakers(segs, ivs);
  const evidence = voted.evidence;
  const { names, label: sole } = withSoleRemoteName(segs, voted.names, observations);
  const othersName = othersFromSoleRemote(segs, names, observations);
  const ctx = `${samples} sample(s)${anchor ? `, anchor=${anchor}` : ''}`;
  const seen = Object.values(evidence).some((e) => e && e.total > 0);
  const parts = [];
  if (sole) parts.push(`${sole}→"${names[sole]}" (the only other participant listed)`);
  else if (Object.keys(names).length || seen) parts.push(describeEvidence(names, evidence));
  if (othersName) {
    const n = segs.filter((s) => s && s.speaker === 'others').length;
    parts.push(`"others" (${n} line${n === 1 ? '' : 's'})→"${othersName}" (the only other participant listed)`);
  }
  const receipt = parts.length
    ? `speaker names from the meeting UI (${ctx}): ${parts.join('; ')}`
    : `no UI speaker evidence (${ctx}) — labels stay anonymous`;
  // `names` stays label → name; the "others" lines are renamed in `segments` only.
  const applied = applySpeakerNames(segs, othersName ? { ...names, others: othersName } : names);
  return { segments: applied, names, evidence, receipt, ...(othersName ? { othersName } : {}) };
}

module.exports = { restampSamples, observationIntervals, nameFromObservations, describeEvidence, soleRemoteName, withSoleRemoteName, othersFromSoleRemote, THRESHOLDS };
