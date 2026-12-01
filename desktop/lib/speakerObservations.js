'use strict';

// speakerObservations.js — put real names on the far-end voices, from what the
// meeting app itself shows while we record.
//
// diarize.js tells the far-end voices apart but can only call them "Speaker N".
// The one naming path we had, the join-order auto-map that used to exist in
// server/routes/meetings.js, paired those labels with the Zoom participant list
// BY JOIN ORDER — a guess that the first joiner is the first to speak, wrong in
// most meetings and wrong with confidence. Zoom and Meet render the answer on screen the whole time: the
// participant list, and who is shown speaking right now. A poller reads that
// about once a second into observation SAMPLES; this module turns the samples
// into per-name speaking intervals on the recording clock, joins them against
// the diarized segments by time overlap, and names each anonymous label by
// majority vote. Observed evidence in place of the guess.
//
// Pure and dependency-free like diarize.js: samples + segments in, names out,
// no I/O, no Electron, so it runs at stop() and is trivially unit-testable.
//
// Sample (the poller stamps tMs = ms since recording start, the segment clock):
//   { tMs, participants: [{ name, self? }], speaking: string[] | null,
//     muted?: string[], source }

const LABEL_RE = /^Speaker \d+$/;
// Names the vote may never hand out. server/meetingSpeakers.js reads
// /^Speaker\s+\d+$/i as an anonymous placeholder and "Me" / "others" as the
// user and the un-split far end; the renderer pins the same shapes. A
// participant who literally shows as "Speaker 2" or "Me" in the meeting app
// (a display name, a phone dial-in) would otherwise be voted onto a label and
// corrupt those rules — "Speaker 1"→"Speaker 2" merges two real voices, and a
// far-end label called "Me" becomes the user. Such a winner keeps its label.
const RESERVED_RE = /^(?:speaker\s+\d+|me|others)$/i;
const EPS = 1e-9;
const DEFAULT_HOLD_MS = 3000;

const cleanName = (v) => (typeof v === 'string' ? v.trim() : '');
const isReservedName = (name) => RESERVED_RE.test(cleanName(name));

function cleanNames(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const v of list) {
    const n = cleanName(v);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function toNameSet(v) {
  const set = new Set();
  if (v && typeof v !== 'string' && typeof v[Symbol.iterator] === 'function') {
    for (const n of v) { const c = cleanName(n); if (c) set.add(c); }
  }
  return set;
}

// One sample, validated and normalised, or null for garbage. `speaking` null
// (or absent) means the indicator could not be read this tick — which is NOT
// "nobody speaking", so it is kept as a sample but yields no evidence.
function normalizeSample(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.tMs !== 'number' || !Number.isFinite(raw.tMs)) return null;
  const sp = raw.speaking;
  if (sp != null && !Array.isArray(sp)) return null;
  const participants = [];
  if (Array.isArray(raw.participants)) {
    for (const p of raw.participants) {
      const obj = p && typeof p === 'object' ? p : null;
      const name = cleanName(obj ? obj.name : p);
      if (!name) continue;
      const entry = { name };
      if (obj && obj.self != null) entry.self = !!obj.self;
      participants.push(entry);
    }
  }
  const out = {
    tMs: raw.tMs,
    participants,
    speaking: sp == null ? null : cleanNames(sp),
    muted: cleanNames(raw.muted),
    source: typeof raw.source === 'string' ? raw.source : '',
  };
  // The wall-clock instant the sample was taken. tMs is the poller's best
  // guess at the recording clock; a recorder that knows its own capture clock
  // (the far-end PCM cursor, the helper's process epoch) re-stamps tMs from
  // this before correlating, so a slow engine start or a capture stall does
  // not shift every observation against the audio.
  if (typeof raw.wallMs === 'number' && Number.isFinite(raw.wallMs)) out.wallMs = raw.wallMs;
  return out;
}

function cloneSample(s) {
  return {
    ...s,
    participants: s.participants.map((p) => ({ ...p })),
    speaking: s.speaking ? s.speaking.slice() : null,
    muted: s.muted.slice(),
  };
}

function sortedSamples(samples) {
  if (!Array.isArray(samples)) return [];
  const out = [];
  for (const s of samples) { const n = normalizeSample(s); if (n) out.push(n); }
  return out.sort((a, b) => a.tMs - b.tMs);
}

// Turn samples into [{ startSec, endSec, name, self }] on the recording clock.
// A name shown speaking at sample i speaks from tMs_i until the next sample's
// tMs — whatever that sample says, so an unreadable tick ends the hold — capped
// at tMs_i + maxHoldMs so a stalled poller cannot stretch one glimpse across a
// minute. Touching intervals for one name merge. `opts.selfNames` (any iterable
// of names) marks the user's own rows, which nameSpeakers then ignores.
function speakingIntervals(samples, { maxHoldMs = DEFAULT_HOLD_MS, selfNames } = {}) {
  const hold = Number.isFinite(maxHoldMs) && maxHoldMs > 0 ? maxHoldMs : DEFAULT_HOLD_MS;
  const self = toNameSet(selfNames);
  const sorted = sortedSamples(samples);
  const out = [];
  const open = new Map();   // name → the interval still being extended
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (!s.speaking) continue;
    const next = i + 1 < sorted.length ? sorted[i + 1].tMs : Infinity;
    const endMs = Math.min(next, s.tMs + hold);
    if (endMs <= s.tMs) continue;
    for (const name of s.speaking) {
      if (s.muted.includes(name)) continue;   // Zoom can show both for a beat; muted wins
      const cur = open.get(name);
      if (cur && cur.endMs >= s.tMs) { cur.endMs = Math.max(cur.endMs, endMs); continue; }
      const iv = { startMs: s.tMs, endMs, name };
      open.set(name, iv);
      out.push(iv);
    }
  }
  return out
    .map((iv) => ({ startSec: iv.startMs / 1000, endSec: iv.endMs / 1000, name: iv.name, self: self.has(iv.name) }))
    .sort((a, b) => (a.startSec - b.startSec) || a.name.localeCompare(b.name));
}

// Collects samples as the poller delivers them. Participants merge into a
// name → { name, self } registry: an explicit self flag wins over what we knew;
// a tick that could not read the "(You)" marker keeps it rather than flipping
// the user back to a stranger.
function createObservationLog({ maxHoldMs = DEFAULT_HOLD_MS } = {}) {
  const samples = [];
  const registry = new Map();
  const selfNames = () => [...registry.values()].filter((p) => p.self).map((p) => p.name);
  return {
    add(sample) {
      const s = normalizeSample(sample);
      if (!s) return false;
      for (const p of s.participants) {
        const prev = registry.get(p.name);
        registry.set(p.name, { name: p.name, self: p.self != null ? p.self : (prev ? prev.self : false) });
      }
      let i = samples.length;   // append is the common case
      while (i > 0 && samples[i - 1].tMs > s.tMs) i--;
      samples.splice(i, 0, s);
      return true;
    },
    samples() { return samples.map(cloneSample); },
    participants() { return [...registry.values()].map((p) => ({ ...p })); },
    /** Has ANY tick carried a readable speaking indicator? (No clone; the
     *  recorder asks this every discovery tick.) */
    hasSpeakingEvidence() { return samples.some((s) => Array.isArray(s.speaking)); },
    // Rewrite `speaking` on the samples already collected — the discovery of
    // the speaking indicator (speakerDiscovery.js) lands mid-meeting, and the
    // ticks before it would otherwise stay "unreadable". fn(sample) returns
    // the names now known to have been speaking at that tick, or null to keep
    // what the sample has. Returns how many samples changed.
    relabelSpeaking(fn) {
      if (typeof fn !== 'function') return 0;
      let changed = 0;
      for (const s of samples) {
        let r = null;
        try { r = fn(cloneSample(s)); } catch { r = null; }
        if (!Array.isArray(r)) continue;
        const names = cleanNames(r);
        const same = s.speaking && s.speaking.length === names.length && s.speaking.every((n, i) => n === names[i]);
        if (same) continue;
        s.speaking = names;
        changed++;
      }
      return changed;
    },
    intervals() { return speakingIntervals(samples, { maxHoldMs, selfNames: selfNames() }); },
    get size() { return samples.length; },
  };
}

// Vote each "Speaker N" label to the name whose intervals overlap its segments
// most. Interval edges get a symmetric `padSec` so the UI indicator lagging the
// audio by a few hundred ms does not lose the overlap. The winner needs
// `minSec` of overlap, `ratio` of the label's total, and `margin` × the
// runner-up; otherwise the label stays anonymous (absent from `names`). At the
// defaults the ratio rule already implies the margin rule (0.6 of the total is
// 1.5× the runner-up when two names share it) — margin is the backstop for a
// caller that loosens ratio. Rows with self === true are never counted: the far
// end cannot carry the user's own voice, that channel is "Me".
//
// Many-to-one is allowed on purpose: two labels naming the same person is the
// diarizer over-splitting one voice, and the screen is the better witness.
// One-to-many cannot happen (argmax). Ties fall to name order, so the result is
// deterministic — and a tie never names, because it fails margin.
function nameSpeakers(segments, intervals, { minSec = 2.0, ratio = 0.6, margin = 1.5, padSec = 0.3 } = {}) {
  const names = {};
  const evidence = {};
  if (!Array.isArray(segments)) return { names, evidence };
  const far = (Array.isArray(intervals) ? intervals : []).filter((iv) =>
    iv && iv.self !== true && typeof iv.name === 'string' && iv.name &&
    Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec);

  const tally = new Map();   // label → (name → overlap seconds)
  for (const s of segments) {
    if (!s || typeof s.speaker !== 'string' || !LABEL_RE.test(s.speaker)) continue;
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.end <= s.start) continue;
    let byName = tally.get(s.speaker);
    if (!byName) { byName = new Map(); tally.set(s.speaker, byName); }
    for (const iv of far) {
      const ov = Math.min(s.end, iv.endSec + padSec) - Math.max(s.start, iv.startSec - padSec);
      if (ov > 0) byName.set(iv.name, (byName.get(iv.name) || 0) + ov);
    }
  }

  for (const [label, byName] of tally) {
    const ranked = [...byName.entries()]
      .sort((a, b) => (Math.abs(b[1] - a[1]) > EPS ? b[1] - a[1] : a[0].localeCompare(b[0])));
    let total = 0;
    for (const [, sec] of ranked) total += sec;
    const [winner, runnerUp] = ranked;
    const w = winner ? winner[1] : 0;
    const r = runnerUp ? runnerUp[1] : 0;
    // A reserved winner still counts in the tally (so a real name with a
    // minority of the overlap cannot win by its absence); it just never names.
    const reserved = !!winner && isReservedName(winner[0]);
    evidence[label] = {
      total,
      byName: Object.fromEntries(ranked),
      winner: winner ? winner[0] : null,
      runnerUp: runnerUp ? runnerUp[0] : null,
      ...(reserved ? { reserved: true } : {}),
    };
    if (winner && !reserved && w >= minSec && w / total >= ratio && w >= margin * r) names[label] = winner[0];
  }
  return { names, evidence };
}

// New array; a segment whose label is in `names` comes back as a copy with the
// real name, everything else is the same object. Inputs are never mutated.
function applySpeakerNames(segments, names) {
  if (!Array.isArray(segments)) return [];
  if (!names || typeof names !== 'object') return segments.slice();
  return segments.map((s) => {
    if (!s || typeof s !== 'object' || typeof s.speaker !== 'string') return s;
    if (!Object.prototype.hasOwnProperty.call(names, s.speaker)) return s;
    const name = names[s.speaker];
    return typeof name === 'string' && name ? { ...s, speaker: name } : s;
  });
}

// The one wall-clock → recording-clock conversion the poller and the tests share.
function recordingSecFromWall(wallMs, startedAtMs) {
  if (!Number.isFinite(wallMs) || !Number.isFinite(startedAtMs)) return NaN;
  return (wallMs - startedAtMs) / 1000;
}

module.exports = { createObservationLog, speakingIntervals, nameSpeakers, applySpeakerNames, recordingSecFromWall, isReservedName };
