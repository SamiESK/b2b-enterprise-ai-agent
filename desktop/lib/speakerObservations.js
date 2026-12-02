'use strict';


const LABEL_RE = /^Speaker \d+$/;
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

function speakingIntervals(samples, { maxHoldMs = DEFAULT_HOLD_MS, selfNames } = {}) {
  const hold = Number.isFinite(maxHoldMs) && maxHoldMs > 0 ? maxHoldMs : DEFAULT_HOLD_MS;
  const self = toNameSet(selfNames);
  const sorted = sortedSamples(samples);
  const out = [];
  const open = new Map();
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (!s.speaking) continue;
    const next = i + 1 < sorted.length ? sorted[i + 1].tMs : Infinity;
    const endMs = Math.min(next, s.tMs + hold);
    if (endMs <= s.tMs) continue;
    for (const name of s.speaking) {
      if (s.muted.includes(name)) continue;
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
      let i = samples.length;
      while (i > 0 && samples[i - 1].tMs > s.tMs) i--;
      samples.splice(i, 0, s);
      return true;
    },
    samples() { return samples.map(cloneSample); },
    participants() { return [...registry.values()].map((p) => ({ ...p })); },
    hasSpeakingEvidence() { return samples.some((s) => Array.isArray(s.speaking)); },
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

function nameSpeakers(segments, intervals, { minSec = 2.0, ratio = 0.6, margin = 1.5, padSec = 0.3 } = {}) {
  const names = {};
  const evidence = {};
  if (!Array.isArray(segments)) return { names, evidence };
  const far = (Array.isArray(intervals) ? intervals : []).filter((iv) =>
    iv && iv.self !== true && typeof iv.name === 'string' && iv.name &&
    Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec);

  const tally = new Map();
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

function recordingSecFromWall(wallMs, startedAtMs) {
  if (!Number.isFinite(wallMs) || !Number.isFinite(startedAtMs)) return NaN;
  return (wallMs - startedAtMs) / 1000;
}

module.exports = { createObservationLog, speakingIntervals, nameSpeakers, applySpeakerNames, recordingSecFromWall, isReservedName };
