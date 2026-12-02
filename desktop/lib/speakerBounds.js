'use strict';


const MIN_SEC = 6;
const MIN_TURNS = 2;
const MIN_SOLO_SEC = 10;
const STRONG_SEC = 30;

const { l2, cosDist } = require('./voiceMatch');
function usable(v) { return Array.isArray(v) && v.length > 0 && v.every(Number.isFinite); }

function rosterFromParticipants(participants) {
  if (!Array.isArray(participants) || !participants.length) return null;
  const far = participants.filter((p) => p && p.self !== true && typeof p.name === 'string' && p.name.trim());
  return far.length;
}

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

function boundSpeakers(regions, opts = {}) {
  const { centroids = null, maxSpeakers = null,
    minSec = MIN_SEC, minTurns = MIN_TURNS, minSoloSec = MIN_SOLO_SEC, strongSec = STRONG_SEC } = opts;
  const list = Array.isArray(regions) ? regions : [];
  const stats = speakerStats(list);
  const ids = [...stats.values()].sort((a, b) => b.sec - a.sec || a.first - b.first);
  const before = ids.length;
  if (before <= 1) return { regions: list.slice(), speakers: before, merges: [], receipt: null, capped: false, overRoster: 0 };

  let cents = null;
  if (centroids) {
    cents = new Map();
    const entries = Array.isArray(centroids) ? centroids.map((v, i) => [i, v]) : Object.entries(centroids).map(([k, v]) => [Number.isFinite(Number(k)) ? Number(k) : k, v]);
    for (const [k, v] of entries) if (usable(v)) cents.set(k, l2(v));
    if (!cents.size) cents = null;
  }

  const target = new Map();
  const merges = [];
  let survivors = ids.slice();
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

  const real = survivors.filter((s) => isReal(s, { minSec, minTurns, minSoloSec }));
  const targets = real.length ? real : [survivors[0]];
  for (const s of survivors.slice()) {
    if (targets.includes(s)) continue;
    absorb(s, 'floor', targets);
  }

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
