'use strict';

/**
 * speakerBounds — bounds on the far-end speaker COUNT, applied to diarization
 * regions after the clusterer has decided, before words are attached to voices.
 *
 * Why: a two-person call was saved as twelve attendees. The count is decided
 * by the audio alone (ADR 0009), and while the clusterer calibrates its own
 * similarity scale, nothing anywhere asked whether the answer made sense. Two
 * things do here, and both are evidence rules, not similarity values:
 *
 *   1. THE EVIDENCE FLOOR. A voice is a person only with enough speech behind
 *      it: at least MIN_SEC seconds over at least MIN_TURNS separate turns —
 *      or MIN_SOLO_SEC in total, for someone who spoke once and at length.
 *      Anything under that is a phantom (a cough, a chime, a region the
 *      boundary pass cut too fine, a second of someone's voice through a bad
 *      connection) and is absorbed into the nearest real voice.
 *
 *   2. THE ROSTER CAP. The screen poller (ADR 0012) reads the meeting app's
 *      participant list. Everyone in the list who is not the user is the most
 *      people the far end can hold. Voices past that cap are merged, weakest
 *      first. The list can be incomplete (a phone dial-in shown differently, a
 *      tile grid that only shows some), so the cap never merges a STRONG voice
 *      — one with STRONG_SEC of speech — it only removes phantoms; when strong
 *      voices alone exceed the roster the receipt says so and they stay.
 *
 * "Nearest" is the voice with the closest centroid (cosine, when the diarizer
 * supplied centroids), else the voice whose turns sit closest in time — a
 * fragment almost always belongs to whoever was talking around it.
 *
 * Pure: regions in, regions out (ids compacted by first appearance in time),
 * plus a receipt for the log and the meeting's diagnostic bundle. Shared by
 * the live tick, the stop pass, and the cloud engine's Speaker-N labels.
 */

const MIN_SEC = 6;        // a person has at least this much speech…
const MIN_TURNS = 2;      // …over at least this many turns…
const MIN_SOLO_SEC = 10;  // …or this much in one go (someone who asked one question)
const STRONG_SEC = 30;    // a voice with this much is never merged by the roster cap

const { l2, cosDist } = require('./voiceMatch');   // one copy of the vector maths
function usable(v) { return Array.isArray(v) && v.length > 0 && v.every(Number.isFinite); }

/** Far-end headcount from the poller's participant registry: everyone not the
 *  user. null when nothing was observed (no cap can be drawn from nothing). */
function rosterFromParticipants(participants) {
  if (!Array.isArray(participants) || !participants.length) return null;
  const far = participants.filter((p) => p && p.self !== true && typeof p.name === 'string' && p.name.trim());
  return far.length;
}

/** Seconds and turns per speaker id, plus first appearance, in one pass. */
function speakerStats(regions) {
  const stats = new Map();
  for (const r of regions) {
    if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start || r.speaker == null) continue;
    const s = stats.get(r.speaker) || { id: r.speaker, sec: 0, turns: 0, first: Infinity, spans: [] };
    s.sec += r.end - r.start; s.turns++; s.first = Math.min(s.first, r.start); s.spans.push([r.start, r.end]);
    stats.set(r.speaker, s);
  }
  for (const s of stats.values()) s.sec = Math.round(s.sec * 100) / 100;
  return stats;
}

function isReal(s, { minSec, minTurns, minSoloSec }) {
  return (s.sec >= minSec && s.turns >= minTurns) || s.sec >= minSoloSec;
}

/** How close in time two voices' turns are: the sum over `from`'s turns of
 *  1/(1+gap) to the nearest turn of `to`. Adjacent fragments score highest. */
function adjacency(from, to) {
  let score = 0;
  for (const [a0, a1] of from.spans) {
    let best = Infinity;
    for (const [b0, b1] of to.spans) {
      const gap = b0 >= a1 ? b0 - a1 : (a0 >= b1 ? a0 - b1 : 0);
      if (gap < best) best = gap;
    }
    score += 1 / (1 + best);
  }
  return score;
}

function nearest(from, survivors, cents) {
  const c0 = cents && cents.get(from.id);
  if (c0) {
    let best = null, bd = Infinity;
    for (const s of survivors) { const c = cents.get(s.id); if (!c) continue; const d = cosDist(c0, c); if (d < bd) { bd = d; best = s; } }
    if (best) return { to: best, how: `d${bd.toFixed(2)}` };
  }
  let best = null, bs = -Infinity;
  for (const s of survivors) { const sc = adjacency(from, s); if (sc > bs) { bs = sc; best = s; } }
  return { to: best, how: 'by time' };
}

/**
 * @param {Array<{start:number,end:number,speaker:number|string}>} regions
 * @param {object} [opts]
 * @param {Object<string,number[]>|number[][]} [opts.centroids]  per speaker id
 * @param {number|null} [opts.maxSpeakers]  the roster cap; null/0 = no cap
 * @returns {{regions, speakers:number, merges:Array, receipt:string|null, capped:boolean, overRoster:number}}
 */
function boundSpeakers(regions, opts = {}) {
  const { centroids = null, maxSpeakers = null,
    minSec = MIN_SEC, minTurns = MIN_TURNS, minSoloSec = MIN_SOLO_SEC, strongSec = STRONG_SEC } = opts;
  const list = Array.isArray(regions) ? regions : [];
  const stats = speakerStats(list);
  const ids = [...stats.values()].sort((a, b) => b.sec - a.sec || a.first - b.first);
  const before = ids.length;
  if (before <= 1) return { regions: list.slice(), speakers: before, merges: [], receipt: null, capped: false, overRoster: 0 };

  // Centroids keyed by id, normalised, only when usable.
  let cents = null;
  if (centroids) {
    cents = new Map();
    const entries = Array.isArray(centroids) ? centroids.map((v, i) => [i, v]) : Object.entries(centroids).map(([k, v]) => [Number.isFinite(Number(k)) ? Number(k) : k, v]);
    for (const [k, v] of entries) if (usable(v)) cents.set(k, l2(v));
    if (!cents.size) cents = null;
  }

  const target = new Map();   // merged id → surviving id
  const merges = [];
  let survivors = ids.slice();
  // `candidates` are the voices `from` may join. During the floor step that is
  // the REAL voices only: a phantom must never join another phantom, or a
  // chain of nine fragments grows into a tenth "person" (which is what
  // happened on the first run of this module).
  const absorb = (from, reason, candidates) => {
    const rest = candidates.filter((s) => s !== from && survivors.includes(s));
    const { to, how } = nearest(from, rest, cents);
    if (!to) return false;
    target.set(from.id, to.id);
    to.sec = Math.round((to.sec + from.sec) * 100) / 100; to.turns += from.turns; to.spans.push(...from.spans); to.first = Math.min(to.first, from.first);
    merges.push({ from: from.id, to: to.id, reason, sec: from.sec, turns: from.turns, how });
    survivors = survivors.filter((s) => s !== from);
    return true;
  };

  // 1. Evidence floor: phantoms join a real voice. If no voice is real, the
  //    strongest stands for the far end and the rest join it.
  const real = survivors.filter((s) => isReal(s, { minSec, minTurns, minSoloSec }));
  const targets = real.length ? real : [survivors[0]];   // decided ONCE, before any merge grows a voice
  for (const s of survivors.slice()) {
    if (targets.includes(s)) continue;
    absorb(s, 'floor', targets);
  }

  // 2. Roster cap: weakest first, never a strong voice.
  const cap = Number.isFinite(Number(maxSpeakers)) && Number(maxSpeakers) >= 1 ? Math.floor(Number(maxSpeakers)) : null;
  let capped = false, overRoster = 0;
  if (cap != null) {
    while (survivors.length > cap) {
      const weak = survivors.slice().sort((a, b) => a.sec - b.sec).find((s) => s.sec < strongSec);
      if (!weak) break;
      absorb(weak, 'roster', survivors); capped = true;
    }
    overRoster = Math.max(0, survivors.length - cap);
  }

  // 3. Relabel (follow chains) and compact by first appearance in time.
  const resolve = (id) => { let x = id, n = 0; while (target.has(x) && n++ < 64) x = target.get(x); return x; };
  const rank = new Map();
  const sorted = list.filter((r) => r && Number.isFinite(r.start)).slice().sort((a, b) => a.start - b.start);
  for (const r of sorted) { const id = resolve(r.speaker); if (id != null && !rank.has(id)) rank.set(id, rank.size); }
  const out = list.map((r) => (r && r.speaker != null && rank.has(resolve(r.speaker))) ? { ...r, speaker: rank.get(resolve(r.speaker)) } : r);
  const speakers = rank.size;

  const receipt = merges.length || overRoster
    ? `speaker bounds: ${before} → ${speakers} voice(s)${cap != null ? ` (roster ${cap})` : ''}: `
      + merges.map((m) => `#${m.from} (${m.sec}s/${m.turns} turn${m.turns === 1 ? '' : 's'}) → #${m.to} ${m.reason} ${m.how}`).join(', ')
      + (overRoster ? `${merges.length ? '; ' : ''}${overRoster} strong voice(s) over the roster kept — the participant list may be incomplete` : '')
    : null;
  return { regions: out, speakers, merges, receipt, capped, overRoster };
}

module.exports = { boundSpeakers, rosterFromParticipants, speakerStats, MIN_SEC, MIN_TURNS, MIN_SOLO_SEC, STRONG_SEC };
